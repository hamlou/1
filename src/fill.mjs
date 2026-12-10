/**
 * Realistic fill model. A $10 ticket on Solana does NOT get the mid price:
 * it pays pool impact (measured by Jupiter's own router), slippage, priority
 * fee, base fee, and it locks the token account rent until the position is
 * closed. Every one of those is charged here.
 */
import { quote, prices, SOL_MINT } from "./jupiter.mjs";
import { solToLamports } from "./util.mjs";

export function feeStack(cfg, solUsd) {
  const c = cfg.costs;
  const base = c.baseFeeSol * solUsd;
  const prio = c.priorityFeeSol * solUsd;
  const rent = c.ataRentSol * solUsd;
  return { base, prio, rent, perTx: base + prio };
}

/**
 * Buy `notionalUsd` of `mint` with `notionalUsd` of capital.
 * Returns tokens actually received after impact + slippage, plus cost breakdown.
 */
export async function buyFill({ mint, decimals, notionalUsd, solUsd, cfg }) {
  if (!(notionalUsd >= cfg.rules.minTradeUsd)) {
    return { ok: false, reason: `ticket ${notionalUsd.toFixed(2)} below min ${cfg.rules.minTradeUsd}` };
  }
  const lamports = solToLamports(notionalUsd / solUsd);
  const q = await quote({
    inputMint: SOL_MINT,
    outputMint: mint,
    amount: lamports,
    slippageBps: cfg.costs.slippageBps,
  });

  const fee = feeStack(cfg, solUsd);
  const slip = 1 - cfg.costs.slippageBps / 10000;
  const dexPct = 1 - cfg.costs.extraDexFeePct / 100;

  if (!q) {
    // No live route: this is a real dead/no-liquidity token. Do not invent a price.
    return { ok: false, reason: "no live route (no liquidity / dead token)" };
  }

  const rawTokens = q.outAmount / 10 ** decimals;
  const tokens = rawTokens * slip * dexPct;
  const effPrice = notionalUsd / tokens;
  return {
    ok: true,
    tokens,
    effPrice,
    midPrice: notionalUsd / rawTokens,
    priceImpactPct: q.priceImpactPct * 100,
    slippagePct: cfg.costs.slippageBps / 100,
    feeUsd: fee.perTx,
    rentUsd: fee.rent,
    route: q.route,
    fillUsd: notionalUsd,
  };
}

/** Sell `tokens` back to USD at the real router output, minus slippage and fees. */
export async function sellFill({ mint, decimals, tokens, solUsd, cfg }) {
  const amount = Math.floor(tokens * 10 ** decimals);
  if (!(amount > 0)) return { ok: false, reason: "zero token amount" };
  const q = await quote({
    inputMint: mint,
    outputMint: SOL_MINT,
    amount,
    slippageBps: cfg.costs.slippageBps,
  });
  const fee = feeStack(cfg, solUsd);
  if (!q) return { ok: false, reason: "no exit route (cannot sell - real rug/liquidity risk)" };

  const grossSol = q.outAmount / 1e9;
  const netSol = grossSol * (1 - cfg.costs.slippageBps / 10000) * (1 - cfg.costs.extraDexFeePct / 100);
  return {
    ok: true,
    proceedsUsd: netSol * solUsd,
    grossUsd: grossSol * solUsd,
    priceImpactPct: q.priceImpactPct * 100,
    slippagePct: cfg.costs.slippageBps / 100,
    feeUsd: fee.perTx,
    route: q.route,
  };
}

export async function markPrices(mints) {
  return prices(mints);
}
