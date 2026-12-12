#!/usr/bin/env node
/**
 * Read-only wallet check. Verifies the trading key, main Phantom wallet,
 * SOL balance and whether a USDC token account exists.
 * Run on the VPS from the bot directory: node scripts/vps_wallet_check.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { Keypair } from "@solana/web3.js";
import bs58mod from "bs58";

const bs58 = bs58mod.default || bs58mod;
const ROOT = process.env.BOT_DIR || "/opt/solana-liquidator";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function loadEnv(file) {
  const out = {};
  let raw = "";
  try { raw = fs.readFileSync(file, "utf8"); } catch { return out; }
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
const rpcUrl = `https://mainnet.helius-rpc.com/?api-key=${env.HELIUS_API_KEY || ""}`;

async function rpc(method, params = []) {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let j;
  try { j = JSON.parse(text); } catch { throw new Error(`HTTP ${res.status}: ${text.slice(0, 120)}`); }
  if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 160));
  return j.result;
}

let keypair = null;
const raw = (env.WALLET_PRIVATE_KEY || "").trim();
if (raw) {
  try {
    keypair = raw.startsWith("[")
      ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)))
      : Keypair.fromSecretKey(bs58.decode(raw));
    console.log(`key: decoded OK (${raw.length} chars)`);
  } catch (err) {
    console.log(`key: cannot decode: ${err instanceof Error ? err.message : String(err)}`);
  }
} else {
  console.log("key: WALLET_PRIVATE_KEY empty");
}

const wallets = [];
if (keypair) wallets.push(["TRADING WALLET (from private key)", keypair.publicKey.toBase58()]);
if (env.DRY_RUN_WALLET_ADDRESS) wallets.push(["DRY_RUN_WALLET_ADDRESS", env.DRY_RUN_WALLET_ADDRESS]);
if (env.MAIN_PHANTOM_PUBKEY) wallets.push(["MAIN_PHANTOM_PUBKEY", env.MAIN_PHANTOM_PUBKEY]);

const seen = new Set();
for (const [label, addr] of wallets) {
  if (seen.has(addr)) { console.log(`${label.padEnd(36)} ${addr}  (same as above)`); continue; }
  seen.add(addr);
  console.log(`${label.padEnd(36)} ${addr}`);
  try {
    let lamports = await rpc("getBalance", [addr, { commitment: "confirmed" }]);
    if (typeof lamports !== "number") {
      const r = await fetch("https://api.mainnet-beta.solana.com", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [addr] }),
        signal: AbortSignal.timeout(15000),
      });
      const j = await r.json();
      lamports = j.result ?? 0;
    }
    if (lamports && typeof lamports === "object") lamports = lamports.value ?? 0;
    const sol = lamports / 1e9;
    console.log(`   SOL: ${sol.toFixed(9)} SOL (~$${(sol * 150).toFixed(3)} at $150/SOL)`);
  } catch (err) {
    console.log(`   SOL read failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    const parsed = await rpc("getTokenAccountsByOwner", [
      addr,
      { programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" },
      { encoding: "jsonParsed" },
    ]);
    const tokens = (parsed.value || []).map((t) => {
      const info = t.account.data.parsed.info;
      return { mint: info.mint, amount: Number(info.tokenAmount.uiAmountString || 0) };
    }).filter((t) => t.amount > 0);
    console.log(`   token accounts with balance: ${tokens.length}${tokens.length ? " -> " + tokens.map((t) => `${t.mint.slice(0, 6)}…=${t.amount}`).join(", ") : ""}`);
    const usdc = tokens.find((t) => t.mint === USDC);
    console.log(`   USDC ATA: ${usdc ? `present, balance=${usdc.amount}` : "MISSING"}`);
  } catch (err) {
    console.log(`   token read failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
console.log(`\nRPC used: ${rpcUrl.replace(/(api-key=)[^&,]+/gi, "$1<key>")}`);
