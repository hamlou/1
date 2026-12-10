/** Per-wallet $10 ledger. Mirrors a real cash account, not a percentage sim. */
import { usd } from "./util.mjs";

export function newWallet(addr, category, cfg) {
  return {
    address: addr,
    category,
    method: category === "A" ? "normal trade" : "average holds",
    cashUsd: cfg.startCapitalUsd,
    startUsd: cfg.startCapitalUsd,
    rentSol: 0,
    positions: {},
    realizedUsd: 0,
    avgTradeSol: 0,
    failed: false,
    failReason: null,
    trades: [],
    lastSeenSig: null,
    copied: 0,
    skipped: 0,
  };
}

export function equity(w, priceMap, solUsd) {
  let pos = 0;
  for (const [mint, p] of Object.entries(w.positions)) {
    const px = priceMap[mint];
    if (px) pos += p.tokens * px;
  }
  return w.cashUsd + pos + w.rentSol * solUsd;
}

export function recordBuy(w, { mint, decimals, fill, solUsd, cfg, sig, why }) {
  const isNew = !w.positions[mint];
  const rentUsd = isNew ? fill.rentUsd : 0;
  const cost = fill.fillUsd + fill.feeUsd + rentUsd;
  if (cost > w.cashUsd + 1e-9) return { ok: false, reason: "insufficient cash" };

  w.cashUsd -= cost;
  if (isNew) {
    w.rentSol += cfg.costs.ataRentSol;
    w.positions[mint] = { tokens: 0, decimals, costUsd: 0, entryTs: Date.now(), rentSol: cfg.costs.ataRentSol };
  }
  const p = w.positions[mint];
  p.tokens += fill.tokens;
  p.costUsd += fill.fillUsd + fill.feeUsd;

  w.trades.push({
    ts: Date.now(), side: "buy", mint, sig, why,
    usd: fill.fillUsd, tokens: fill.tokens,
    price: fill.fillUsd / fill.tokens,
    impactPct: fill.priceImpactPct, slipPct: fill.slippagePct,
    feeUsd: fill.feeUsd + rentUsd,
  });
  w.copied++;
  return { ok: true, cost };
}

export function recordSell(w, { mint, fill, solUsd, cfg, sig, why, fraction = 1 }) {
  const p = w.positions[mint];
  if (!p) return { ok: false, reason: "no position" };

  const tokensSold = p.tokens * fraction;
  const costPortion = (p.costUsd * tokensSold) / p.tokens;
  const rentBack = fraction >= 1 ? p.rentSol : 0;

  if (!fill.ok) return { ok: false, reason: fill.reason, stuck: true };

  w.cashUsd += fill.proceedsUsd - fill.feeUsd + rentBack * solUsd;
  w.rentSol = Math.max(0, w.rentSol - rentBack);
  w.realizedUsd += fill.proceedsUsd - fill.feeUsd - costPortion;
  p.tokens -= tokensSold;
  p.costUsd -= costPortion;
  if (p.tokens <= 1e-9 || fraction >= 1) {
    delete w.positions[mint];
  }
  w.trades.push({
    ts: Date.now(), side: "sell", mint, sig, why,
    usd: fill.proceedsUsd - fill.feeUsd, tokens: tokensSold,
    price: fill.proceedsUsd / tokensSold,
    impactPct: fill.priceImpactPct, slipPct: fill.slippagePct,
    feeUsd: fill.feeUsd,
    pnlUsd: fill.proceedsUsd - fill.feeUsd - costPortion,
  });
  return { ok: true };
}

export function checkFailed(w, eq, cfg) {
  if (w.failed) return false;
  if (eq <= cfg.rules.failAtEquityUsd) {
    w.failed = true;
    w.failReason = `equity ${usd(eq)} <= ${usd(cfg.rules.failAtEquityUsd)}`;
    return true;
  }
  return false;
}
