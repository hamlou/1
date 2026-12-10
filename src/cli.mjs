#!/usr/bin/env node
import path from "node:path";
import fs from "node:fs";
import { ROOT, loadEnv, readJson, writeJson, log, usd, pct, short, sleep } from "./util.mjs";
import { loadConfig, loadWallets, loadState, saveState, initWallets, tick } from "./engine.mjs";
import { snapshot, writeReports, telegramReport, markdown } from "./report.mjs";
import { buyFill, sellFill, feeStack } from "./fill.mjs";
import { prices, quote, SOL_MINT } from "./jupiter.mjs";
import { signatures, transaction, extractActivity } from "./solana.mjs";
import { send, me, poll, deleteWebhook } from "./telegram.mjs";

loadEnv();

const [, , cmd, ...rest] = process.argv;
const arg = (name, def = null) => {
  const i = rest.indexOf("--" + name);
  return i >= 0 ? rest[i + 1] : def;
};
const flag = (name) => rest.includes("--" + name);

/* ------------------------------------------------------------------ verify */
async function cmdVerify() {
  const cfg = loadConfig();
  const p = await prices([SOL_MINT]);
  const solUsd = p[SOL_MINT];
  if (!solUsd) throw new Error("could not read SOL price");

  const TOKENS = [
    { mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", sym: "BONK", dec: 5 },
    { mint: "85VBFQZC9TZkfaptBWjvUw7YbZjy52A6mjtPGjstQAmQ", sym: "WIF", dec: 6 },
    { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", sym: "USDC", dec: 6 },
  ];

  console.log(`\nREALISM CHECK  —  live Jupiter routing, live SOL $${solUsd.toFixed(2)}, ticket $${cfg.startCapitalUsd}\n`);
  const fee = feeStack(cfg, solUsd);
  console.log(`fee stack per trade: base $${fee.base.toFixed(4)} + priority $${fee.prio.toFixed(4)} = $${fee.perTx.toFixed(4)}  ·  token-account rent $${fee.rent.toFixed(4)} (locked, refunded on close)\n`);

  console.log("BUY $10 (SOL -> token), what the router actually gives you:");
  console.log("token  | mid price        | filled price     | impact   | slip | tokens");
  console.log("-------|------------------|------------------|----------|------|--------");

  const bought = [];
  for (const t of TOKENS) {
    const f = await buyFill({ mint: t.mint, decimals: t.dec, notionalUsd: cfg.startCapitalUsd, solUsd, cfg });
    if (!f.ok) {
      console.log(`${t.sym.padEnd(6)} | ${"no live route - " + f.reason}`);
      continue;
    }
    bought.push({ ...t, f });
    console.log(
      `${t.sym.padEnd(6)} | $${f.midPrice.toExponential(4).padEnd(15)} | $${f.effPrice.toExponential(4).padEnd(15)} | ${f.priceImpactPct.toFixed(3).padStart(7)}% | ${f.slippagePct.toFixed(2)}% | ${f.tokens.toFixed(4)}`,
    );
  }

  console.log("\nROUND TRIP: buy $10 then immediately sell it back (the honest cost of being wrong):");
  console.log("token  | tokens worth | cash left    | after full exit | lost");
  for (const b of bought) {
    const s = await sellFill({ mint: b.mint, decimals: b.dec, tokens: b.f.tokens, solUsd, cfg });
    if (!s.ok) {
      console.log(`${b.sym.padEnd(6)} | cannot exit: ${s.reason}  -> the $10 is stuck, which is a real outcome`);
      continue;
    }
    // $10 bought tokens; cash = start - notional - fees - rent. Rent comes back on a full close.
    const cashAfterBuy = cfg.startCapitalUsd - b.f.fillUsd - b.f.feeUsd - b.f.rentUsd;
    const finalEq = cashAfterBuy + s.proceedsUsd - s.feeUsd + b.f.rentUsd;
    const lost = cfg.startCapitalUsd - finalEq;
    console.log(
      `${b.sym.padEnd(6)} | $${b.f.fillUsd.toFixed(2).padEnd(12)} | $${cashAfterBuy.toFixed(2).padEnd(12)} | $${finalEq.toFixed(2).padEnd(15)} | $${lost.toFixed(2)} (${((lost / cfg.startCapitalUsd) * 100).toFixed(2)}%)`,
    );
  }

  console.log("\nSanity: nothing here is assumed. Prices come from Jupiter, impact is the router's own priceImpactPct,");
  console.log("slippage is your config, fees are lamports at the live SOL price. If a token has no route it is skipped,");
  console.log("not guessed - a dead token is a real, unfillable outcome.\n");

  const smoke = path.join(ROOT, "out", "verify.json");
  writeJson(smoke, { ts: Date.now(), solUsd, fee, tokens: bought });
  console.log("saved → out/verify.json\n");
}

/* ---------------------------------------------------------------- discover */
async function cmdDiscover() {
  // finds real, currently-active wallets from confirmed on-chain swaps (smoke test only)
  const cfg = loadConfig();
  const MINTS = [
    { mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", sym: "BONK" },
    { mint: "85VBFQZC9TZkfaptBWjvUw7YbZjy52A6mjtPGjstQAmQ", sym: "WIF" },
    { mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", sym: "JUP" },
    { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", sym: "USDC" },
  ];
  log("[discover] scanning live token pools for active trader wallets…");
  const tally = new Map();
  const seenTx = new Set();
  let scanned = 0;
  for (const t of MINTS) {
    let sigs = [];
    try {
      sigs = await signatures(t.mint, { limit: 40 });
    } catch (e) {
      log(`[discover] ${t.sym}: ${e.message}`);
      continue;
    }
    for (const s of sigs.filter((x) => !x.err).slice(0, 25)) {
      if (seenTx.has(s.signature)) continue;
      seenTx.add(s.signature);
      const tx = await transaction(s.signature);
      if (!tx) continue;
      scanned++;
      const raw = tx?.transaction?.message?.accountKeys || [];
      const signers = raw.filter((k) => typeof k === "object" && k.signer === true).map((k) => k.pubkey);
      for (const k of signers.slice(0, 2)) {
        for (const leg of extractActivity(tx, k)) {
          if (leg.solAmount >= 0.05) {
            const cur = tally.get(k) || { n: 0, sol: 0 };
            cur.n++;
            cur.sol += leg.solAmount;
            tally.set(k, cur);
          }
        }
      }
    }
    log(`[discover] ${t.sym} done · ${tally.size} candidates so far`);
  }
  log(`[discover] scanned ${scanned} txs, ${tally.size} active signers`);
  const top = [...tally.entries()]
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, 6)
    .map(([addr, v]) => ({ addr, ...v }));

  if (top.length < 2) {
    console.log("Not enough active wallets right now. Try again, or use your own list.");
    return;
  }
  const half = Math.ceil(top.length / 2);
  const out = {
    _note: "SMOKE TEST ONLY - wallets discovered from live chain activity, not your 26. Delete wallets.smoke.json before the real run.",
    A: top.slice(0, half).map((t) => t.addr),
    B: top.slice(half).map((t) => t.addr),
  };
  writeJson(path.join(ROOT, "wallets.smoke.json"), out);
  console.log(`\nwrote wallets.smoke.json  (A: ${half}, B: ${top.length - half})`);
  for (const t of top) console.log(`  ${short(t.addr)}  ${t.n} swaps  ${t.sol.toFixed(2)} SOL`);
  console.log("\nSmoke test only - these are random active traders, not your whales.\n");
}

/* -------------------------------------------------------------------- once */
async function cmdOnce() {
  const cfg = loadConfig();
  const file = arg("wallets", "wallets.json");
  const list = loadWallets(cfg, file);
  let state = loadState();
  if (flag("fresh") && fs.existsSync(path.join(ROOT, "state.json"))) {
    fs.rmSync(path.join(ROOT, "state.json"));
    state = loadState();
  }
  state = await initWallets(cfg, list, state, { skipAvg: flag("skip-avg") });
  log(`[once] ${list.length} wallets, file=${file}`);
  state = await tick(cfg, state);
  const snap = await snapshot(cfg, state, state.lastSolUsd || 0);
  await writeReports(cfg, state, snap);
  console.log(markdown(snap, state));
}

/* ------------------------------------------------------- telegram commands */
const HELP = [
  "<b>Copier bot</b>",
  "/status — live equity",
  "/report — full table",
  "/wallets — one line per wallet",
  "/failed — failed copiers",
  "/pause · /resume",
  "/id — chat id",
].join("\n");

async function handleCommand(c, ctx) {
  const cfg = ctx.cfg;
  const state = ctx.state;
  // accept "/status@wdidfhqo3ubot" and extra spacing too
  const word = String(c.text || "").trim().split(/\s+/)[0].split("@")[0].toLowerCase();
  const reply = (t) => send(t, c.chatId);
  log(`[tg] cmd ${JSON.stringify(word)} from ${c.chatId}`);

  switch (word) {
    case "/start":
    case "/help":
      return reply(HELP);
    case "/id":
      return reply(`chat ${c.chatId} · ${c.chatType || "?"} · ${c.from || "?"}`);
    case "/status":
      return reply(telegramReport(await snapshot(cfg, state, state.lastSolUsd || 0), state));
    case "/report": {
      const snap = await snapshot(cfg, state, state.lastSolUsd || 0);
      await writeReports(cfg, state, snap);
      await reply(telegramReport(snap, state));
      return reply(markdown(snap, state).replace(/[|#*`]/g, ""));
    }
    case "/wallets": {
      const snap = await snapshot(cfg, state, state.lastSolUsd || 0);
      const rows = [...snap.cats.A, ...snap.cats.B]
        .sort((a, b) => b.retPct - a.retPct)
        .map((r) => `${r.failed ? "⛔" : r.retPct >= 0 ? "🟢" : "🔴"} ${short(r.address)} ${usd(r.equity)} ${pct(r.retPct)} · ${r.trades}t`)
        .join("\n");
      return reply(`<b>Per wallet</b> (best → worst)\n${rows}`);
    }
    case "/failed": {
      const snap = await snapshot(cfg, state, state.lastSolUsd || 0);
      const f = [...snap.cats.A, ...snap.cats.B].filter((r) => r.failed);
      return reply(f.length ? f.map((r) => `⛔ ${short(r.address)} — ${r.failReason}`).join("\n") : "No failed copiers.");
    }
    case "/pause":
      ctx.state.paused = true;
      saveState(ctx.state);
      return reply("⏸ paused — no new trades, equity keeps marking");
    case "/resume":
      ctx.state.paused = false;
      saveState(ctx.state);
      return reply("▶️ resumed");
    default:
      if (word.startsWith("/")) return reply(`Unknown command ${word}\n\n` + HELP);
      return { ok: true, ignored: true };
  }
}

/**
 * Commands live in their own loop. A tick can take 40s+; the old code only checked
 * for commands after each tick, so replies looked broken.
 */
function startCommandLoop(ctx) {
  return (async () => {
    while (true) {
      let batch = [];
      try {
        batch = await poll(25);
      } catch (e) {
        log("[tg] poll loop error:", e.message);
      }
      for (const c of batch) {
        try {
          await handleCommand(c, ctx);
        } catch (e) {
          log("[tg] command error:", e.message);
          await send(`⚠️ ${c.text} failed: ${e.message}`, c.chatId);
        }
      }
      await sleep(batch.length ? 300 : 800);
    }
  })();
}

/* --------------------------------------------------------------------- run */
async function cmdRun() {
  const cfg = loadConfig();
  const file = arg("wallets", "wallets.json");
  const list = loadWallets(cfg, file);
  let state = loadState();
  state = await initWallets(cfg, list, state);
  log(`[run] ${list.length} wallets · ${cfg.days} days · poll ${cfg.pollSeconds}s`);

  // Own the update queue for the process lifetime (a webhook or a second poller
  // makes getUpdates answer 409 and every command silently disappears).
  await deleteWebhook();
  const ctx = { cfg, get state() { return state; }, set state(v) { state = v; } };
  startCommandLoop(ctx);
  log("[tg] command loop started");

  await send(`▶️ Copier started — ${list.length} wallets (A ${(state.wallets && Object.values(state.wallets).filter(w=>w.category==="A").length) || 0} / B ${Object.values(state.wallets).filter(w=>w.category==="B").length}), ${usd(cfg.startCapitalUsd)} each, ${cfg.days} days.`);

  let lastDay = -1;
  while (true) {
    const elapsed = Date.now() - state.startTs;
    const day = Math.floor(elapsed / 86400000);

    if (elapsed > cfg.days * 86400000) {
      const snap = await snapshot(cfg, state, state.lastSolUsd || 0);
      await writeReports(cfg, state, snap);
      await send(`🏁 <b>TEST COMPLETE — 5 days</b>\n\n` + markdown(snap, state).replace(/[|#*]/g, ""));
      log("[run] finished 5 days");
      break;
    }

    if (!state.paused) {
      try {
        state = await tick(cfg, state);
      } catch (e) {
        log("[run] tick error:", e.message);
      }
    }

    if (day !== lastDay) {
      lastDay = day;
      const snap = await snapshot(cfg, state, state.lastSolUsd || 0);
      await writeReports(cfg, state, snap);
      if (day > 0) await send(telegramReport(snap, state));
      log(`[day] ${day} · A ${usd(snap.summary.A.equity)} · B ${usd(snap.summary.B.equity)}`);
    }

    await sleep(cfg.pollSeconds * 1000);
  }
}

/* ------------------------------------------------------------------ report */
async function cmdReport() {
  const cfg = loadConfig();
  const state = loadState();
  if (!Object.keys(state.wallets || {}).length) throw new Error("no state yet - run `npm run once` or `npm run run` first");
  const snap = await snapshot(cfg, state, state.lastSolUsd || 0);
  const p = await writeReports(cfg, state, snap);
  console.log(markdown(snap, state));
  console.log("saved →", p);
  if (flag("send")) await send(telegramReport(snap, state));
  if (flag("send-detail")) await send(markdown(snap, state).replace(/[|#*]/g, "").slice(0, 3500));
}

async function cmdTg() {
  const meRes = await me();
  if (!meRes.ok) {
    console.log("token problem:", JSON.stringify(meRes));
    return;
  }
  console.log(`bot: @${meRes.result.username} (${meRes.result.first_name})`);
  const r = await send("✅ copier bot connected. Send /status or /help.");
  console.log(r.ok ? "message sent. Check your Telegram." : "not sent: " + JSON.stringify(r).slice(0, 200));
  if (!r.ok) console.log("\nOpen the bot in Telegram and press Start (or /start) once, then run `npm run tg` again.");
}

const commands = { verify: cmdVerify, discover: cmdDiscover, once: cmdOnce, run: cmdRun, report: cmdReport, "tg-test": cmdTg };

const fn = commands[cmd];
if (!fn) {
  console.log(`usage: node src/cli.mjs <${Object.keys(commands).join("|")}> [--wallets file.json] [--fresh] [--skip-avg] [--send]`);
  process.exit(1);
}
fn().catch((e) => {
  console.error("error:", e.message);
  process.exit(1);
});
