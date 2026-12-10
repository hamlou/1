import path from "node:path";
import { loadEnv, log, ROOT, readJson, writeJson } from "./util.mjs";

loadEnv();

const TOKEN = process.env.TELEGRAM_TOKEN;
const API = TOKEN ? `https://api.telegram.org/bot${TOKEN}` : null;
const OFFSET_PATH = path.join(ROOT, "out", "tg-offset.json");
const MAX_LEN = 3800; // Telegram hard limit is 4096; leave room for entities

/** Split a long message on newlines so nothing is dropped. */
function split(text, limit = MAX_LEN) {
  const s = String(text ?? "");
  if (s.length <= limit) return [s];
  const parts = [];
  let rest = s;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit * 0.5) cut = limit;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest) parts.push(rest);
  return parts;
}

const stripTags = (t) => t.replace(/<[^>]+>/g, "");

async function sendOne(text, id) {
  const post = async (body) => {
    const res = await fetch(`${API}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: id, text: body, parse_mode: "HTML", disable_web_page_preview: true }),
      signal: AbortSignal.timeout(20000),
    });
    return res.json();
  };
  try {
    let json = await post(text);
    // A chunk boundary can split an <b>…</b> pair; resend that chunk as plain text
    // instead of losing the whole message.
    if (!json.ok && /entit|parse/i.test(String(json.description || ""))) {
      json = await post(stripTags(text));
    }
    if (!json.ok) log("[tg] send failed:", JSON.stringify(json).slice(0, 200));
    return json;
  } catch (e) {
    log("[tg] send error:", e.message);
    return { ok: false, error: e.message };
  }
}

export async function send(text, chatId) {
  const id = chatId || process.env.TELEGRAM_CHAT_ID;
  if (!API) {
    log("[tg] TELEGRAM_TOKEN missing - not sending");
    return { ok: false, error: "no token" };
  }
  if (!id) {
    log("[tg] TELEGRAM_CHAT_ID unknown. Send /start to the bot once, then /status here.");
    return { ok: false, error: "no chat id" };
  }
  let last = { ok: true };
  for (const part of split(text)) {
    last = await sendOne(part, id);
    if (!last.ok) break;
  }
  return last;
}

export async function me() {
  if (!API) return { ok: false, error: "no token" };
  try {
    const res = await fetch(`${API}/getMe`, { signal: AbortSignal.timeout(20000) });
    return res.json();
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * getUpdates is a pull queue, not a broadcast: only ONE poller may run per token,
 * otherwise Telegram answers 409 Conflict and commands vanish. The runner deletes
 * any webhook first and owns the queue for its whole lifetime.
 */
export async function deleteWebhook() {
  if (!API) return;
  try {
    const del = await (await fetch(`${API}/deleteWebhook`, { signal: AbortSignal.timeout(15000) })).json();
    if (!del.ok) log("[tg] deleteWebhook failed:", JSON.stringify(del).slice(0, 200));
    const info = await (await fetch(`${API}/getWebhookInfo`, { signal: AbortSignal.timeout(15000) })).json();
    if (info?.result?.url) log("[tg] WARNING: webhook still set →", info.result.url);
  } catch (e) {
    log("[tg] deleteWebhook error:", e.message);
  }
}

function loadOffset() {
  const v = readJson(OFFSET_PATH, null);
  const n = Number(v && v.offset);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

let offset = loadOffset();

/** Long-poll bot commands. Returns [{text, chatId, chatType, from}]. */
export async function poll(timeoutSec = 10) {
  if (!API) return [];
  try {
    const res = await fetch(`${API}/getUpdates?timeout=${timeoutSec}&limit=20&offset=${offset}`, {
      signal: AbortSignal.timeout((timeoutSec + 15) * 1000),
    });
    const json = await res.json();
    if (!json.ok) {
      // 409 = another process is polling this token; 400/401 = bad token.
      log("[tg] getUpdates failed:", json.error_code, json.description);
      return [];
    }
    const rows = json.result || [];
    const out = [];
    for (const u of rows) {
      offset = u.update_id + 1;
      const msg = u.message || u.edited_message;
      if (!msg || !msg.text) continue;
      out.push({
        text: String(msg.text).trim(),
        chatId: String(msg.chat.id),
        chatType: msg.chat && msg.chat.type,
        from: (msg.from && (msg.from.username || msg.from.first_name)) || "",
        updateId: u.update_id,
      });
    }
    // Persist only after the ids have been read, so a restart can still see anything newer.
    if (rows.length) writeJson(OFFSET_PATH, { offset });
    return out;
  } catch (e) {
    log("[tg] getUpdates error:", e.message);
    return [];
  }
}

/** Capture the chat id from any message the user already sent the bot, and persist it. */
export async function bindChat() {
  if (!API) return null;
  const updates = await poll(30);
  const hit = updates[updates.length - 1];
  if (!hit) return null;
  process.env.TELEGRAM_CHAT_ID = hit.chatId;
  try {
    const p = path.join(ROOT, ".env");
    const fs = await import("node:fs");
    let body = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
    if (/^TELEGRAM_CHAT_ID=/m.test(body)) {
      body = body.replace(/^TELEGRAM_CHAT_ID=.*$/m, "TELEGRAM_CHAT_ID=" + hit.chatId);
    } else {
      body += (body.endsWith("\n") || !body ? "" : "\n") + "TELEGRAM_CHAT_ID=" + hit.chatId + "\n";
    }
    fs.writeFileSync(p, body);
    log(`[tg] bound chat ${hit.chatId}`);
  } catch (e) {
    log("[tg] could not persist chat id:", e.message);
  }
  return hit.chatId;
}
