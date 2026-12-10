import path from "node:path";
import { ROOT, readJson, writeJson, log, usd, pct, short } from "./util.mjs";
import { signatures, transaction, extractActivity, averageTradeSol, signaturesMany, transactionsMany } from "./solana.mjs";
import { prices, SOL_MINT } from "./jupiter.mjs";
import { buyFill, sellFill, feeStack } from "./fill.mjs";
import { newWallet, equity, recordBuy, recordSell, checkFailed } from "./ledger.mjs";
import { send } from "./telegram.mjs";

export const STATE_PATH = path.join(ROOT, "state.json");

export function loadConfig() {
  return readJson(path.join(ROOT, "config.json"));
}

export function loadWallets(cfg, file = "wallets.json") {
  const raw = readJson(path.join(ROOT, file));
  if (!raw) throw new Error(`missing ${file}`);
  const list = [];
  for (const cat of ["A", "B"]) {
    for (const addr of raw[cat] || []) {
      if (typeof addr !== "string" || addr.length < 32) {
        throw new Error(`bad address in ${cat}: ${addr}`);
      }
      list.push({ addr, cat });
    }
  }
  if (!list.length) {
    throw new Error(
      `${file} has no wallets. Paste the 26 full base58 addresses into "A" and "B".`,
    );
  }
  return list;
}

export function loadState() {
  return readJson(STATE_PATH, { startTs: null, wallets: {}, seen: {}, dayReports: [] });
}

export function saveState(s) {
  writeJson(STATE_PATH, s);
}

export async function initWallets(cfg, list, state, { skipAvg = false } = {}) {
  for (const { addr, cat } of list) {
    if (state.wallets[addr]) {
      state.wallets[addr].category = cat;
      state.wallets[addr].method = cat === "A" ? "normal trade" : "average holds";
      continue;
    }
    const w = newWallet(addr, cat, cfg);
    state.wallets[addr] = w;
    log(`[init] ${cat} ${short(addr)} funded ${usd(cfg.startCapitalUsd)}`);
  }

  if (!state.startTs) state.startTs = Date.now();

  if (!skipAvg) {
    // The measured average buy size from the historical study. Reading 120 txs per
    // wallet over RPC would take hours; the study already measured exactly this.
    const seed = readJson(path.join(ROOT, "wallets.json"))?._avgSol || {};
    for (const { addr } of list) {
      const w = state.wallets[addr];
      if (w.avgTradeSol > 0) continue;
      if (seed[addr] > 0) {
        w.avgTradeSol = seed[addr];
        continue;
      }
      try {
        w.avgTradeSol = await averageTradeSol(addr, cfg.avgTradeLookback);
        log(`[init] ${short(addr)} average whale trade ${w.avgTradeSol.toFixed(4)} SOL`);
      } catch (e) {
        log(`[init] ${short(addr)} average trade failed: ${e.message}`);
        w.avgTradeSol = 0;
      }
    }
  }
  saveState(state);
  return state;
}

async function currentSolUsd() {
  const p = await prices([SOL_MINT]);
  return p[SOL_MINT] || 0;
}

async function markAll(wallets) {
  const mints = new Set();
  for (const w of Object.values(wallets)) {
    for (const m of Object.keys(w.positions)) mints.add(m);
  }
  if (!mints.size) return {};
  return prices([...mints]);
}

function tgTrade(w, kind, mint, amountUsd, extra = "") {
  const cat = w.category === "A" ? "A · normal trade" : "B · average holds";
  return `${kind === "buy" ? "🟢 BUY" : "🔴 SELL"} <b>${cat}</b>\n${short(w.address)}\n${short(mint)}  ${usd(amountUsd)}${extra}`;
}

/**
 * One polling pass over all wallets. Real chain -> real fills.
 */
export async function tick(cfg, state) {
  const solUsd = await currentSolUsd();
  if (!solUsd) {
    log("[tick] no SOL price, aborting pass");
    return state;
  }
  let newTrades = 0;

  const active = Object.values(state.wallets).filter((w) => !w.failed);
  if (!active.length) {
    saveState(state);
    return state;
  }

  // 1) one batched sweep for every wallet's recent signatures
  let sigMap;
  try {
    sigMap = await signaturesMany(active.map((w) => w.address), 8);
  } catch (e) {
    log(`[rpc] signature sweep failed: ${e.message}`);
    saveState(state);
    return state;
  }

  // 2) what is new, per wallet. A wallet with no seen-list is baselined at the
  // current chain tip: the competition starts now, not 8 trades ago.
  const plans = [];
  const toFetch = new Set();
  for (const w of active) {
    const rows = sigMap.get(w.address) || [];
    state.seen[w.address] = state.seen[w.address] || [];
    if (!state.seen[w.address].length) {
      // sentinel keeps an empty RPC reply from re-baselining on every pass
      state.seen[w.address] = rows.length ? rows.map((s) => s.signature) : [`baseline:${Date.now()}`];
      log(`[baseline] ${w.category} ${short(w.address)} ${rows.length} historical sigs ignored`);
      continue;
    }
    const seen = new Set(state.seen[w.address]);
    const fresh = rows.filter((s) => !seen.has(s.signature) && !s.err).reverse(); // oldest first
    if (!fresh.length) continue;
    for (const s of fresh) toFetch.add(s.signature);
    plans.push({ w, fresh });
  }

  // 3) fetch every new transaction in batched calls
  const txMap = toFetch.size ? await transactionsMany([...toFetch]) : new Map();

  for (const { w, fresh } of plans) {
    for (const s of fresh) {
      state.seen[w.address] = state.seen[w.address] || [];
      state.seen[w.address].push(s.signature);
      if (state.seen[w.address].length > 600) state.seen[w.address].splice(0, 200);

      const tx = txMap.get(s.signature) || null;
      const legs = extractActivity(tx, w.address);
      const leg = legs[0];
      if (!leg || leg.solAmount < cfg.minWhaleTradeSol) continue;

      if (leg.side === "buy") {
        const conviction = w.avgTradeSol > 0 && leg.solAmount >= w.avgTradeSol;
        if (w.category === "B" && !conviction) {
          w.skipped++;
          log(`[skip] B ${short(w.address)} ${leg.solAmount.toFixed(3)} SOL < avg ${w.avgTradeSol.toFixed(3)}`);
          continue;
        }
        if (cfg.rules.oneEntryPerToken && w.positions[leg.mint]) {
          w.skipped++;
          continue;
        }
        // A $10 account cannot put the whole $10 into a token: the ATA rent and the
        // transaction fee are paid out of the same cash, so they are reserved first.
        const fees = feeStack(cfg, solUsd);
        const reserve = fees.perTx + (w.positions[leg.mint] ? 0 : fees.rent);
        const notional = Math.min(cfg.startCapitalUsd, w.cashUsd - reserve);
        if (notional < cfg.rules.minTradeUsd) {
          w.skipped++;
          log(`[cash] ${short(w.address)} cannot fund ticket: cash ${usd(w.cashUsd)}`);
          continue;
        }
        const fill = await buyFill({ mint: leg.mint, decimals: leg.decimals, notionalUsd: notional, solUsd, cfg });
        if (!fill.ok) {
          w.skipped++;
          log(`[fill] ${short(w.address)} buy skipped: ${fill.reason}`);
          continue;
        }
        const res = recordBuy(w, {
          mint: leg.mint, decimals: leg.decimals, fill, solUsd, cfg,
          sig: leg.sig, why: `whale bought ${leg.solAmount.toFixed(3)} SOL`,
        });
        if (!res.ok) {
          w.skipped++;
          continue;
        }
        newTrades++;
        log(`[trade] ${short(w.address)} BUY ${usd(notional)} impact ${fill.priceImpactPct.toFixed(2)}% fees ${usd(fill.feeUsd + fill.rentUsd)}`);
        if (cfg.telegram.sendEachTrade) await send(tgTrade(w, "buy", leg.mint, notional,
          `\nimpact ${fill.priceImpactPct.toFixed(2)}% · fees ${usd(fill.feeUsd + fill.rentUsd)}`));
      } else if (leg.side === "sell" && cfg.rules.copySells && w.positions[leg.mint]) {
        // Mirror the whale's exit size: full sell -> full close, 25% scale-out -> 25%
        // of the copy, so the copier is graded on the whale's timing, not on a
        // dump the whale never made.
        const fracRaw = Number(leg.fracSold) > 0 ? Math.min(1, Number(leg.fracSold)) : 1;
        const fraction = fracRaw >= 0.999 ? 1 : fracRaw;
        const tokensToSell = w.positions[leg.mint].tokens * fraction;
        const fill = await sellFill({ mint: leg.mint, decimals: leg.decimals, tokens: tokensToSell, solUsd, cfg });
        const res = recordSell(w, { mint: leg.mint, fill, solUsd, cfg, sig: leg.sig, why: fraction >= 1 ? "whale sold" : `whale sold ${(fraction * 100).toFixed(0)}%`, fraction });
        if (!res.ok) {
          log(`[fill] ${short(w.address)} sell failed: ${res.reason}`);
          continue;
        }
        newTrades++;
        const pnl = fill.proceedsUsd - fill.feeUsd;
        log(`[trade] ${short(w.address)} SELL ${usd(pnl)}${fraction >= 1 ? "" : ` (${(fraction * 100).toFixed(0)}% of position)`}`);
        if (cfg.telegram.sendEachTrade) await send(tgTrade(w, "sell", leg.mint, pnl,
          fraction >= 1 ? "" : `\n${(fraction * 100).toFixed(0)}% of the position`));
      }
    }
  }

  // mark to market + failure rule
  const priceMap = await markAll(state.wallets);
  for (const w of Object.values(state.wallets)) {
    const eq = equity(w, priceMap, solUsd);
    if (checkFailed(w, eq, cfg)) {
      log(`[fail] ${short(w.address)} ${w.failReason} - copier stopped`);
      await send(`⛔ <b>FAILED COPIER</b>\n${w.category === "A" ? "A · normal trade" : "B · average holds"}\n${short(w.address)}\n${w.failReason}\nWe stop copying this whale.`);
    }
  }

  state.lastSolUsd = solUsd;
  state.lastTick = Date.now();
  state.newTrades = newTrades;
  log(`[tick] ${active.length} copiers · ${plans.length} active · ${toFetch.size} new txs · ${newTrades} trades`);
  saveState(state);
  return state;
}
