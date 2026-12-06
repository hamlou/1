#!/usr/bin/env node
/**
 * One health pass, then exit. Meant to run every 5 minutes from pm2 cron so nobody has to sit
 * and tail multi-megabyte logs:
 *   pm2 start scripts/watchdog.mjs --name solana-watchdog --interpreter node \
 *     --cron "*\/5 * * * *" --no-autorestart
 *
 * Writes health-status.json (one small file to read instead of the logs) and pushes a Telegram
 * message only when the state changes, so it cannot spam.
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

const ROOT = process.cwd();
const OUT_LOG = "/root/.pm2/logs/solana-liquidator-out.log";
const ERR_LOG = "/root/.pm2/logs/solana-liquidator-error.log";
const STATE_FILE = path.join(ROOT, "watchdog-state.json");
const STATUS_FILE = path.join(ROOT, "health-status.json");
const NO_LOG_MINUTES = 5;
const ALERT_COOLDOWN_MS = 15 * 60_000;

function readEnvValue(key) {
  try {
    const raw = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || !trimmed.startsWith(`${key}=`)) continue;
      return trimmed.slice(key.length + 1).trim().replace(/^["']|["']$/g, "");
    }
  } catch {
    /* no .env */
  }
  return "";
}

function tail(file, bytes) {
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - bytes);
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return { text: buf.toString("utf8"), mtimeMs: fs.statSync(file).mtimeMs };
  } catch {
    return { text: "", mtimeMs: 0 };
  }
}

function lastMatch(text, re) {
  // exec() only advances lastIndex for global regexes, so always work on a global copy.
  const g = re.global ? re : new RegExp(re.source, re.flags + "g");
  g.lastIndex = 0;
  let m;
  let last;
  while ((m = g.exec(text)) !== null) {
    last = m;
    if (m[0] === "") g.lastIndex += 1;
  }
  return last;
}

function processStatus() {
  try {
    const list = JSON.parse(
      execSync("pm2 jlist", {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 8_000,
        killSignal: "SIGKILL",
      })
    );
    const proc = list.find((p) => p.name === "solana-liquidator");
    if (!proc) return { online: false, restarts: 0, reason: "process missing from pm2" };
    const status = proc.pm2_env?.status ?? "unknown";
    return {
      online: status === "online",
      restarts: proc.pm2_env?.restart_time ?? 0,
      reason: `status=${status}`,
    };
  } catch (err) {
    return { online: null, restarts: 0, reason: `pm2 query failed: ${err.message}` };
  }
}

async function notify(text) {
  const token = readEnvValue("TELEGRAM_BOT_TOKEN");
  const chatId = readEnvValue("TELEGRAM_CHAT_ID");
  if (!token || !chatId) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

// Never let a hung child process keep the cron slot alive.
const hardStop = setTimeout(() => {
  console.log(JSON.stringify({ healthy: null, problems: ["watchdog hard timeout"] }));
  process.exit(0);
}, 25_000);

const now = Date.now();
const out = tail(OUT_LOG, 2_000_000);
const err = tail(ERR_LOG, 200_000);
const proc = processStatus();
const prev = loadJson(STATE_FILE, {});

const logAgeMin = out.mtimeMs ? (now - out.mtimeMs) / 60_000 : Infinity;
const scans = (out.text.match(/\[Scan #/g) ?? []).length;
const scanLine = lastMatch(out.text, /\[Scan #\d+\][^\n]*/)?.[0] ?? null;
const jupVaults = Number(lastMatch(scanLine ?? "", /JupVaults=(\d+)/)?.[1] ?? NaN);
const kaminoWatch = Number(lastMatch(scanLine ?? "", /KaminoWatch=(\d+)/)?.[1] ?? NaN);
const readyNow = Number(lastMatch(scanLine ?? "", /Ready\(<\d+\)=(\d+)/)?.[1] ?? NaN);
const restored = /Restored \d+ watchlist target/.test(out.text);
const incremental = /Incremental (indexing|refresh)/.test(out.text);
const recent429 = (err.text.match(/429 rate-limit/g) ?? []).length;
const quarantined = /Quarantining .* for \d+m/.test(err.text);

const problems = [];
if (proc.online === false) problems.push(`bot ${proc.reason}`);
if (!Number.isFinite(logAgeMin) || logAgeMin > NO_LOG_MINUTES) {
  problems.push(
    `no log output for ${Number.isFinite(logAgeMin) ? `${logAgeMin.toFixed(1)}m` : "unknown time"}`
  );
}
if (prev.scans !== undefined && scans <= prev.scans && logAgeMin > 3) {
  problems.push(`scan counter not advancing (${prev.scans} -> ${scans})`);
}
if (jupVaults === 0) problems.push("JupVaults=0 (Jupiter Lend blind)");
if (Number.isFinite(kaminoWatch) && kaminoWatch === 0 && logAgeMin < NO_LOG_MINUTES) {
  problems.push("KaminoWatch=0 (watchlist empty: indexing in progress or lost)");
}
if (recent429 > 200) problems.push(`429 storm in recent error log (${recent429})`);

const healthy = problems.length === 0;
const status = {
  checkedAt: new Date(now).toISOString(),
  healthy,
  problems,
  bot: { online: proc.online, restarts: proc.restarts },
  scan: {
    countInLog: scans,
    lastLine: scanLine,
    minutesSinceOutput: Number.isFinite(logAgeMin) ? Number(logAgeMin.toFixed(1)) : null,
  },
  jupiter: { vaults: Number.isFinite(jupVaults) ? jupVaults : null },
  kamino: {
    watchlist: Number.isFinite(kaminoWatch) ? kaminoWatch : null,
    ready: Number.isFinite(readyNow) ? readyNow : null,
    restoredFromDisk: restored,
    incrementalDiscovery: incremental,
  },
  rpc: { recent429Lines: recent429, quarantineActive: quarantined },
};

fs.writeFileSync(STATUS_FILE, JSON.stringify(status, null, 2));

let message = null;
if (
  !healthy &&
  (prev.lastAlertAtMs === undefined || now - prev.lastAlertAtMs > ALERT_COOLDOWN_MS)
) {
  message = `⚠️ solana-liquidator unhealthy\n${problems.map((p) => `• ${p}`).join("\n")}\nscans=${scans} jup=${jupVaults} kamino=${kaminoWatch}`;
} else if (healthy && prev.healthy === false) {
  message = `✅ solana-liquidator recovered\n${scanLine ?? ""}`;
}

const delivered = message ? await notify(message) : false;
fs.writeFileSync(
  STATE_FILE,
  JSON.stringify({
    healthy,
    problems,
    scans,
    lastAlertAtMs: message ? now : prev.lastAlertAtMs ?? 0,
    lastMessageDelivered: message ? delivered : prev.lastMessageDelivered ?? null,
  })
);

clearTimeout(hardStop);
console.log(
  JSON.stringify({
    healthy,
    problems,
    scans,
    jup: jupVaults,
    kamino: kaminoWatch,
    notified: delivered,
    statusFile: path.relative(ROOT, STATUS_FILE),
  })
);
