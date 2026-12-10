import path from "node:path";
import { ROOT, writeJson, usd, pct, short } from "./util.mjs";
import { equity } from "./ledger.mjs";
import { prices } from "./jupiter.mjs";

export async function snapshot(cfg, state, solUsd) {
  const mints = new Set();
  for (const w of Object.values(state.wallets)) {
    for (const m of Object.keys(w.positions)) mints.add(m);
  }
  const priceMap = mints.size ? await prices([...mints]) : {};

  const cats = { A: [], B: [] };
  for (const w of Object.values(state.wallets)) {
    const eq = equity(w, priceMap, solUsd);
    cats[w.category].push({
      address: w.address,
      method: w.method,
      start: w.startUsd,
      equity: eq,
      retPct: ((eq - w.startUsd) / w.startUsd) * 100,
      cash: w.cashUsd,
      open: Object.keys(w.positions).length,
      trades: w.trades.length,
      skipped: w.skipped,
      failed: w.failed,
      failReason: w.failReason,
      avgTradeSol: w.avgTradeSol,
    });
  }

  const summary = {};
  for (const [cat, rows] of Object.entries(cats)) {
    const start = rows.reduce((a, r) => a + r.start, 0);
    const end = rows.reduce((a, r) => a + r.equity, 0);
    summary[cat] = {
      wallets: rows.length,
      start,
      equity: end,
      retPct: start ? ((end - start) / start) * 100 : 0,
      up: rows.filter((r) => r.equity > r.start).length,
      down: rows.filter((r) => r.equity < r.start).length,
      failed: rows.filter((r) => r.failed).length,
    };
  }
  return { ts: Date.now(), solUsd, cats, summary };
}

const catLine = (name, s, rule) =>
  `<b>${name}</b> (${rule})\n${s.wallets} wallets · ${usd(s.start)} → ${usd(s.equity)} · ${pct(s.retPct)}\n${s.up} up / ${s.down} down · ${s.failed} failed`;

export function telegramReport(snap, state) {
  const day = state.startTs ? ((Date.now() - state.startTs) / 86400000).toFixed(2) : "0";
  return [
    `📊 <b>Copy-trade test · day ${day}/5</b>`,
    `SOL ${usd(snap.solUsd)}`,
    "",
    catLine("CATEGORY A", snap.summary.A, "normal trade"),
    "",
    catLine("CATEGORY B", snap.summary.B, "average holds"),
    "",
    `Total ${usd(snap.summary.A.equity + snap.summary.B.equity)} of ${usd(snap.summary.A.start + snap.summary.B.start)}`,
  ].join("\n");
}

export function markdown(snap, state) {
  const day = state.startTs ? ((Date.now() - state.startTs) / 86400000).toFixed(2) : "0";
  const line = (r) =>
    `| ${short(r.address)} | ${r.method} | ${usd(r.start)} | ${usd(r.equity)} | ${pct(r.retPct)} | ${r.trades} | ${r.skipped} | ${r.failed ? "FAILED" : "ok"} |`;
  const table = (rows) =>
    ["| Wallet | Method | Start | Equity | Return | Trades | Skipped | State |", "|---|---|---|---|---|---|---|---|", ...rows.map(line)].join("\n");

  return `# Copy-trade test — day ${day} / 5

SOL = ${usd(snap.solUsd)} · updated ${new Date(snap.ts).toISOString()}

## Category A — normal trade
${snap.summary.A.wallets} wallets · ${usd(snap.summary.A.start)} → **${usd(snap.summary.A.equity)}** (${pct(snap.summary.A.retPct)}) · ${snap.summary.A.up} up / ${snap.summary.A.down} down · ${snap.summary.A.failed} failed

${table(snap.cats.A)}

## Category B — average holds
${snap.summary.B.wallets} wallets · ${usd(snap.summary.B.start)} → **${usd(snap.summary.B.equity)}** (${pct(snap.summary.B.retPct)}) · ${snap.summary.B.up} up / ${snap.summary.B.down} down · ${snap.summary.B.failed} failed

${table(snap.cats.B)}
`;
}

export async function writeReports(cfg, state, snap) {
  const out = path.join(ROOT, "out");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  writeJson(path.join(out, "summary.json"), snap);
  writeJson(path.join(out, `summary-${stamp}.json`), snap);
  const fs = await import("node:fs");
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "report.md"), markdown(snap, state));
  return path.join(out, "report.md");
}
