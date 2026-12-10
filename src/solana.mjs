/**
 * On-chain reading. Everything the copier acts on comes from real confirmed
 * transactions on mainnet - no synthetic tape.
 */
import { lamportsToSol } from "./util.mjs";

// Comma-separated failover list. First entry is the primary.
const RPCS = (process.env.RPC_URLS || process.env.RPC_URL || "https://solana-rpc.publicnode.com")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

export const RPC_ENDPOINTS = RPCS;

// Public endpoints 429 quickly; a hard floor between calls keeps us alive.
const MIN_GAP_MS = Number(process.env.RPC_MIN_GAP_MS || 60);
let lastCallAt = 0;
async function gate() {
  const wait = lastCallAt + MIN_GAP_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCallAt = Date.now();
}

export async function rpc(method, params, tries = 5) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    const url = RPCS[i % RPCS.length];
    await gate();
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(25000),
      });
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error("non-JSON RPC reply: " + text.slice(0, 120));
      }
      if (json.error) {
        const msg = json.error.message || JSON.stringify(json.error);
        if (process.env.DEBUG_RPC) console.error("[rpc-null]", method, JSON.stringify(json.error).slice(0, 200));
        if (/rate|limit|429|busy|retry/i.test(msg) || json.error.code === 429) throw new Error(msg);
        return null; // signature not found / not confirmed yet: a normal outcome
      }
      return json.result;
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
    }
  }
  throw lastErr;
}

export async function signatures(address, { limit = 20, before } = {}) {
  const params = [address, { limit }];
  if (before) params[1].before = before;
  const rows = await rpc("getSignaturesForAddress", params);
  return rows || [];
}

/**
 * JSON-RPC batch call. One HTTP request carries many reads, which is what makes
 * 141 wallets pollable at all on a public endpoint. Order is preserved.
 */
export async function batchRpc(calls, chunkSize = 25) {
  const out = new Array(calls.length).fill(null);
  for (let start = 0; start < calls.length; start += chunkSize) {
    const part = calls.slice(start, start + chunkSize);
    const body = part.map((c, i) => ({ jsonrpc: "2.0", id: i + 1, method: c.method, params: c.params }));
    let rows = null;
    for (let t = 0; t < 4 && !rows; t++) {
      const url = RPCS[t % RPCS.length];
      await gate();
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(30000),
        });
        const txt = await res.text();
        let json;
        try {
          json = JSON.parse(txt);
        } catch {
          throw new Error(`non-JSON batch reply (HTTP ${res.status})`);
        }
        if (Array.isArray(json)) rows = json;
        else if (json.error) throw new Error(json.error.message || "batch error");
        else throw new Error("unexpected batch shape");
      } catch (e) {
        if (t === 3) throw e;
        await new Promise((r) => setTimeout(r, 400 * (t + 1)));
      }
    }
    for (const r of rows || []) {
      const i = start + (Number(r.id) - 1);
      if (i >= start && i < start + part.length) out[i] = r.error ? null : r.result;
    }
  }
  return out;
}

/** Latest signatures for many wallets in as few HTTP requests as possible. */
export async function signaturesMany(addresses, limit = 8) {
  if (!addresses.length) return new Map();
  const calls = addresses.map((a) => ({
    method: "getSignaturesForAddress",
    params: [a, { limit }],
  }));
  const res = await batchRpc(calls, 25);
  return new Map(addresses.map((a, i) => [a, res[i] || []]));
}

/**
 * Parsed transactions for many signatures. Public endpoints only allow one
 * getTransaction per batch, so these go out one by one inside the same gate.
 */
export async function transactionsMany(sigs, batchSize = 1) {
  if (!sigs.length) return new Map();
  const calls = sigs.map((s) => ({
    method: "getTransaction",
    params: [s, { maxSupportedTransactionVersion: 1, encoding: "jsonParsed", commitment: "confirmed" }],
  }));
  const res = await batchRpc(calls, batchSize);
  return new Map(sigs.map((s, i) => [s, res[i] || null]));
}

/** Parsed tx with pre/post token balances. */
export async function transaction(sig) {
  return rpc("getTransaction", [
    sig,
    { maxSupportedTransactionVersion: 1, encoding: "jsonParsed", commitment: "confirmed" },
  ]);
}

/**
 * What did `wallet` actually do in this tx?
 * Returns swap legs as net token/SOL deltas for that wallet only.
 */
export function extractActivity(tx, wallet) {
  if (!tx || !tx.meta || tx.meta.err) return [];
  const meta = tx.meta;
  const keys = (tx.transaction?.message?.accountKeys || []).map((k) =>
    typeof k === "string" ? k : k.pubkey,
  );
  const idx = keys.indexOf(wallet);
  if (idx < 0) return [];

  const feeSol = lamportsToSol(meta.fee || 0);
  const solDelta =
    lamportsToSol(meta.postBalances[idx] ?? 0) - lamportsToSol(meta.preBalances[idx] ?? 0);

  const sum = (list) => {
    const m = new Map();
    for (const b of list || []) {
      if (b.owner !== wallet) continue;
      const cur = m.get(b.mint) || { amount: 0, decimals: b.uiTokenAmount?.decimals ?? 0 };
      cur.amount += Number(b.uiTokenAmount?.amount ?? 0);
      cur.decimals = b.uiTokenAmount?.decimals ?? cur.decimals;
      m.set(b.mint, cur);
    }
    return m;
  };
  const pre = sum(meta.preTokenBalances);
  const post = sum(meta.postTokenBalances);

  // rebuild with decimals from the raw rows (uiTokenAmount object)
  const dec = new Map();
  for (const b of [...(meta.preTokenBalances || []), ...(meta.postTokenBalances || [])]) {
    if (b.owner === wallet) dec.set(b.mint, b.uiTokenAmount?.decimals ?? 0);
  }

  const mints = new Set([...pre.keys(), ...post.keys()]);
  const legs = [];
  for (const mint of mints) {
    const before = Number(pre.get(mint)?.amount ?? 0);
    const after = Number(post.get(mint)?.amount ?? 0);
    const delta = after - before;
    if (delta === 0) continue;
    const decimals = dec.get(mint) ?? 0;
    const ui = delta / 10 ** decimals;
    if (!Number.isFinite(ui) || Math.abs(ui) === 0) continue;
    legs.push({ mint, decimals, deltaUi: ui });
  }

  if (!legs.length && Math.abs(solDelta) < 1e-6) return [];

  const bought = legs.filter((l) => l.deltaUi > 0);
  const sold = legs.filter((l) => l.deltaUi < 0);
  const out = [];
  const blockTime = tx.blockTime || Math.floor(Date.now() / 1000);

  if (bought.length && solDelta < 0) {
    // one buy leg (largest token gain wins if a route touched several mints)
    const leg = bought.sort((a, b) => b.deltaUi - a.deltaUi)[0];
    out.push({
      sig: tx.transaction.signatures[0],
      blockTime,
      side: "buy",
      mint: leg.mint,
      decimals: leg.decimals,
      tokens: leg.deltaUi,
      solAmount: Math.abs(solDelta),
      feeSol,
    });
  } else if (sold.length && solDelta > 0) {
    const leg = sold.sort((a, b) => a.deltaUi - b.deltaUi)[0];
    // How much of ITS OWN stack did the whale sell? Mirrored by the copier, so a
    // whale scaling out 25% does not force a 100% dump of the copy.
    const preRaw = Number(pre.get(leg.mint)?.amount ?? 0);
    const preTokens = preRaw / 10 ** (leg.decimals ?? 0);
    const fracSold = preTokens > 0 ? Math.min(1, Math.abs(leg.deltaUi) / preTokens) : 1;
    out.push({
      sig: tx.transaction.signatures[0],
      blockTime,
      side: "sell",
      mint: leg.mint,
      decimals: leg.decimals,
      tokens: Math.abs(leg.deltaUi),
      preTokens,
      fracSold,
      solAmount: solDelta,
      feeSol,
    });
  }
  return out;
}

/** Average SOL notional of the wallet's real swaps over its last N txs. */
export async function averageTradeSol(address, lookback = 120) {
  const sigs = await signatures(address, { limit: lookback });
  const usable = sigs.filter((s) => !s.err).slice(0, lookback);
  let total = 0;
  let n = 0;
  for (const s of usable) {
    const tx = await transaction(s.signature);
    const acts = extractActivity(tx, address);
    for (const a of acts) {
      if (a.solAmount > 0) {
        total += a.solAmount;
        n++;
      }
    }
  }
  return n ? total / n : 0;
}
