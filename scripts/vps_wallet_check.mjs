#!/usr/bin/env node
/**
 * Read-only: derive the trading wallet address from WALLET_PRIVATE_KEY and read balances
 * of that wallet, DRY_RUN_WALLET_ADDRESS and MAIN_PHANTOM_PUBKEY over a working RPC.
 * Never prints the private key. Run on the VPS from the bot dir.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const ROOT = process.env.BOT_DIR || "/opt/solana-liquidator";
const require = createRequire(path.join(ROOT, "package.json"));

function loadEnv(file) {
  const out = {};
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return out;
  }
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i < 0) continue;
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return out;
}

const env = loadEnv(path.join(ROOT, ".env"));
const rpcUrl = (env.RPC_ENDPOINTS || "")
  .split(",")
  .map((s) => s.trim())
  .find((u) => u.includes("chainstack") || u.includes("publicnode"));
if (!rpcUrl) {
  console.error("no working-looking RPC in RPC_ENDPOINTS");
  process.exit(1);
}

async function rpc(method, params = []) {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15000),
  });
  const j = await res.json();
  if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 160));
  return j.result;
}

function loadKeypair() {
  const raw = (env.WALLET_PRIVATE_KEY || "").trim();
  if (!raw) return { keypair: null, note: "WALLET_PRIVATE_KEY empty" };
  const { Keypair } = require("@solana/web3.js");
  try {
    if (raw.startsWith("[")) {
      return { keypair: Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw))), note: "json array key" };
    }
    const bs58mod = require("bs58");
    const bs58 = bs58mod.default || bs58mod;
    return { keypair: Keypair.fromSecretKey(bs58.decode(raw)), note: `base58 key, ${raw.length} chars` };
  } catch (err) {
    return { keypair: null, note: `cannot decode key: ${err instanceof Error ? err.message : String(err)}` };
  }
}

const solUsd = 60; // rough, for readability only
function fmt(lamports) {
  const sol = lamports / 1e9;
  return `${sol.toFixed(9)} SOL (~$${(sol * solUsd).toFixed(4)})`;
}

const { keypair, note } = loadKeypair();
console.log(`key: ${note}`);
const seen = new Set();
const wallets = [];
if (keypair) {
  wallets.push(["TRADING WALLET (from private key)", keypair.publicKey.toBase58()]);
}
if (env.DRY_RUN_WALLET_ADDRESS) wallets.push(["DRY_RUN_WALLET_ADDRESS", env.DRY_RUN_WALLET_ADDRESS]);
if (env.MAIN_PHANTOM_PUBKEY) wallets.push(["MAIN_PHANTOM_PUBKEY", env.MAIN_PHANTOM_PUBKEY]);

for (const [label, addr] of wallets) {
  const key = addr.trim();
  if (seen.has(key)) {
    console.log(`${label.padEnd(36)} ${key}  (same as above)`);
    continue;
  }
  seen.add(key);
  try {
    const lamports = await rpc("getBalance", [key, { commitment: "confirmed" }]);
    const parsed = await rpc("getParsedTokenAccountsByOwner", [
      key,
      { programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" },
    ]);
    const tokens = (parsed.value || [])
      .map((t) => {
        const info = t.account.data.parsed.info;
        return { mint: info.mint, amount: Number(info.tokenAmount.uiAmountString || 0) };
      })
      .filter((t) => t.amount > 0);
    console.log(`${label.padEnd(36)} ${key}`);
    console.log(`   SOL: ${fmt(lamports)}`);
    console.log(
      `   token accounts with balance: ${tokens.length}${tokens.length ? " -> " + tokens.map((t) => `${t.mint.slice(0, 6)}…=${t.amount}`).join(", ") : ""}`
    );
  } catch (err) {
    console.log(`${label.padEnd(36)} ${key}`);
    console.log(`   read failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
console.log(`\nRPC used: ${rpcUrl.replace(/(api[-_]?key=|api-key=)[^&,]+/gi, "$1<key>")}`);
