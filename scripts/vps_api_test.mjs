#!/usr/bin/env node
/**
 * Read-only API/quota check for the VPS bot. Prints one line per probe:
 * status, latency and a short note. Never prints secrets.
 * Run on the VPS from the bot directory: node scripts/vps_api_test.mjs
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.env.BOT_DIR || "/opt/solana-liquidator";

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
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const JITOSOL = "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn";

const rows = [];
function push(area, name, ok, ms, note) {
  rows.push({ area, name, ok, ms, note });
  const flag = ok ? "OK  " : "FAIL";
  console.log(
    `${flag} | ${area.padEnd(11)} | ${name.padEnd(26)} | ${String(ms).padStart(5)}ms | ${String(note).slice(0, 110)}`
  );
}

async function probe(area, name, url, init = {}) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
    const ms = Date.now() - t0;
    const text = await res.text();
    let note = `HTTP ${res.status}`;
    try {
      const j = JSON.parse(text);
      if (j.error) note += ` | err=${typeof j.error === "string" ? j.error : JSON.stringify(j.error).slice(0, 90)}`;
      else if (j.message && !j.result) note += ` | ${String(j.message).slice(0, 90)}`;
      else if (j.result !== undefined) note += ` | result ok`;
      else if (Array.isArray(j)) note += ` | items=${j.length}`;
      else note += ` | keys=${Object.keys(j).slice(0, 4).join(",")}`;
    } catch {
      note += ` | ${text.slice(0, 80).replace(/\s+/g, " ")}`;
    }
    push(area, name, res.ok, ms, note);
    return res.ok;
  } catch (err) {
    push(area, name, false, Date.now() - t0, err instanceof Error ? err.message : String(err));
    return false;
  }
}

function rpc(s, method, params = []) {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  };
}

function mask(u) {
  return u.replace(/(api[-_]?key=)[^&,]+/gi, "$1<key>").replace(/\/[a-z_]{2,}_[a-f0-9]{8,}/gi, "/<key>");
}

const endpoints = (env.RPC_ENDPOINTS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const heliusKey = env.HELIUS_API_KEY || "";
const heliusUrl = `https://mainnet.helius-rpc.com/?api-key=${heliusKey}`;
const senderUrl = `${env.HELIUS_SENDER_URL || "https://beta.helius-rpc.com/fast"}?api-key=${heliusKey}`;
const jupUrl = env.JUPITER_SWAP_API_URL || "https://lite-api.jup.ag/swap/v1";
const jupKey = env.JUPITER_API_KEY || "";
const jupHeaders = jupKey ? { "x-api-key": jupKey } : {};
const kaminoMarket = (env.KAMINO_MARKETS || "").split(",")[0]?.trim() || "";

console.log("\n=== RPC READ ENDPOINTS (from RPC_ENDPOINTS) ===");
for (const ep of endpoints) {
  await probe("rpc", `health ${new URL(ep).hostname}`, ep, rpc("getHealth"));
  await probe("rpc", `slot   ${new URL(ep).hostname}`, ep, rpc("getSlot"));
  await probe("rpc", `accounts ${new URL(ep).hostname}`, ep, rpc("getMultipleAccounts", [[USDC, JITOSOL], { encoding: "base64" }]));
}

console.log("\n=== HELIUS ===");
await probe("helius", "rpc getHealth", heliusUrl, rpc("getHealth"));
await probe("helius", "rpc getSlot", heliusUrl, rpc("getSlot"));
await probe("helius", "sender getHealth", senderUrl, rpc("getHealth"));

console.log("\n=== JUPITER SWAP (quotes only) ===");
await probe("jupiter", "quote USDC->JitoSOL $1", `${jupUrl}/quote?inputMint=${USDC}&outputMint=${JITOSOL}&amount=1000000&slippageBps=${env.MAX_SLIPPAGE_BPS || 150}`, { headers: jupHeaders });
await probe("jupiter", "quote JitoSOL->USDC", `${jupUrl}/quote?inputMint=${JITOSOL}&outputMint=${USDC}&amount=1000000&slippageBps=${env.MAX_SLIPPAGE_BPS || 150}`, { headers: jupHeaders });

console.log("\n=== KAMINO API ===");
if (kaminoMarket) {
  await probe("kamino", `reserves ${kaminoMarket.slice(0, 6)}`, `https://api.kamino.finance/kamino-market/${kaminoMarket}/reserves/metrics`);
} else {
  push("kamino", "market address", false, 0, "KAMINO_MARKETS empty");
}

console.log("\n=== JUPITER LEND API ===");
await probe("juplend", "lite-api vaults", "https://lite-api.jup.ag/lend/v1/borrow/vaults", { headers: jupHeaders });
await probe("juplend", "api.jup.ag vaults", "https://api.jup.ag/lend/v1/borrow/vaults", { headers: jupHeaders });

console.log("\n=== JITO ===");
await probe("jito", "getTipAccounts", "https://ny.mainnet.block-engine.jito.wtf/api/v1/bundles", rpc("getTipAccounts"));

console.log("\n=== PYTH HERMES ===");
await probe("pyth", "price_feeds", "https://hermes.pyth.network/v2/price_feeds?query=SOL&asset_type=crypto");

console.log("\n=== TELEGRAM ===");
await probe("telegram", "getMe", `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN || ""}/getMe`);

console.log("\n=== WALLET BALANCES (mainnet) ===");
for (const [label, addr] of [
  ["DRY_RUN_WALLET", env.DRY_RUN_WALLET_ADDRESS],
  ["PHANTOM(MAIN)", env.MAIN_PHANTOM_PUBKEY],
]) {
  if (!addr || addr.startsWith("YOUR")) {
    push("wallet", label, false, 0, "not set");
    continue;
  }
  await probe("wallet", `${label} lamports`, heliusUrl, rpc("getBalance", [addr]));
}

const bad = rows.filter((r) => !r.ok);
console.log(`\n=== SUMMARY: ${rows.length - bad.length}/${rows.length} passed ===`);
if (bad.length) {
  console.log("FAILED:");
  for (const r of bad) console.log(`  - ${r.area} / ${r.name}: ${String(r.note).slice(0, 120)}`);
}
console.log("\nEndpoints used:");
for (const ep of endpoints) console.log(`  rpc: ${mask(ep)}`);
console.log(`  helius: ${mask(heliusUrl)}`);
console.log(`  sender: ${mask(senderUrl)}`);
console.log(`  jupiter: ${jupUrl}`);
