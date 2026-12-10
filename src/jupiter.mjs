import { chunk } from "./util.mjs";

const PRICE_URL = "https://lite-api.jup.ag/price/v3";
const QUOTE_URL = "https://lite-api.jup.ag/swap/v1/quote";
const SEARCH_URL = "https://lite-api.jup.ag/tokens/v2/search";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

async function jget(url, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(20000),
      });
      if (res.status === 429) throw new Error("rate limited (429)");
      if (!res.ok) throw new Error("HTTP " + res.status);
      return await res.json();
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
  throw lastErr;
}

/** USD price per whole token, keyed by mint. */
export async function prices(mints) {
  const out = {};
  const uniq = [...new Set(mints.filter(Boolean))];
  for (const part of chunk(uniq, 40)) {
    if (!part.length) continue;
    try {
      const data = await jget(PRICE_URL + "?ids=" + part.join(","));
      for (const [mint, v] of Object.entries(data || {})) {
        const p = Number(v?.usdPrice);
        if (Number.isFinite(p) && p > 0) out[mint] = p;
      }
    } catch {
      /* an unpriced token is a real outcome on-chain; callers must handle it */
    }
  }
  return out;
}

export async function quote({ inputMint, outputMint, amount, slippageBps = 100 }) {
  if (!(amount > 0)) return null;
  const url =
    QUOTE_URL +
    `?inputMint=${inputMint}&outputMint=${outputMint}` +
    `&amount=${Math.floor(amount)}&slippageBps=${slippageBps}` +
    `&restrictIntermediateTokens=true`;
  try {
    const q = await jget(url, 2);
    if (!q || !(Number(q.outAmount) > 0)) return null;
    return {
      inAmount: Number(q.inAmount),
      outAmount: Number(q.outAmount),
      priceImpactPct: Number(q.priceImpactPct || 0),
      route: (q.routePlan || []).map((r) => r.swapInfo?.label).filter(Boolean),
      swapUsdValue: Number(q.swapUsdValue || 0),
    };
  } catch {
    return null;
  }
}

export async function tokenMeta(mint) {
  try {
    const rows = await jget(SEARCH_URL + "?query=" + mint, 2);
    const hit = (rows || []).find((r) => r.id === mint) || (rows || [])[0];
    return hit ? { symbol: hit.symbol, name: hit.name, decimals: hit.decimals } : null;
  } catch {
    return null;
  }
}
