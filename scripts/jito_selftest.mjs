// One-shot live proof: build a tiny bundle (1 lamport self-transfer + Jito tip),
// send it to the Jito block engine, and poll until it lands or the window closes.
// Cost: base fee (5000 lamports) + tip (10000 lamports) = 0.000015 SOL.
import fs from "node:fs";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";

const ENV_PATH = "/opt/solana-liquidator/.env";
const BLOCK_ENGINE = "https://mainnet.block-engine.jito.wtf/api/v1/bundles";
const TIP_LAMPORTS = 10_000;

function readEnv(path) {
  const out = {};
  for (const raw of fs.readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i < 0) continue;
    let v = line.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[line.slice(0, i).trim()] = v;
  }
  return out;
}

const env = readEnv(ENV_PATH);
const rpcUrl = (env.RPC_ENDPOINTS || "").split(",")[0].trim();
if (!rpcUrl) throw new Error("no RPC endpoint in .env");

const raw = (env.WALLET_PRIVATE_KEY || "").trim();
if (!raw) throw new Error("no WALLET_PRIVATE_KEY in .env");
const secret = raw.startsWith("[") ? Uint8Array.from(JSON.parse(raw)) : bs58.decode(raw);
const payer = Keypair.fromSecretKey(secret);
console.log("wallet:", payer.publicKey.toBase58());

const conn = new Connection(rpcUrl, "confirmed");
const before = await conn.getBalance(payer.publicKey);
console.log("balance before:", (before / 1e9).toFixed(6), "SOL");

async function jito(method, params) {
  const res = await fetch(BLOCK_ENGINE, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${method} -> HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (json.error) throw new Error(`${method} error: ${JSON.stringify(json.error)}`);
  return json.result;
}

const tipAccounts = await jito("getTipAccounts", []);
if (!Array.isArray(tipAccounts) || tipAccounts.length === 0) throw new Error("no jito tip accounts");
const tipAccount = new PublicKey(tipAccounts[Math.floor(Math.random() * tipAccounts.length)]);
console.log("tip account:", tipAccount.toBase58(), "tip:", TIP_LAMPORTS, "lamports");

const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
const message = new TransactionMessage({
  payerKey: payer.publicKey,
  recentBlockhash: blockhash,
  instructions: [
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }),
    ComputeBudgetProgram.setComputeUnitLimit({ units: 20_000 }),
    SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: payer.publicKey, lamports: 1 }),
    SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: tipAccount, lamports: TIP_LAMPORTS }),
  ],
}).compileToV0Message();
const tx = new VersionedTransaction(message);
tx.sign([payer]);
const b64 = Buffer.from(tx.serialize()).toString("base64");
const sig = bs58.encode(tx.signatures[0]);
console.log("tx:", sig);

const bundleId = await jito("sendBundle", [[b64], { encoding: "base64" }]);
console.log("bundleId:", bundleId);

let landed = null;
for (let i = 0; i < 30; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  const st = await jito("getBundleStatuses", [[bundleId]]).catch(() => null);
  const v = st?.value?.[0];
  if (v) {
    landed = v;
    console.log("status:", JSON.stringify(v).slice(0, 400));
    if (v.confirmation_status) break;
  }
  const height = await conn.getBlockHeight("confirmed").catch(() => 0);
  if (height > lastValidBlockHeight) {
    console.log("blockhash expired");
    break;
  }
}

const after = await conn.getBalance(payer.publicKey);
console.log("balance after:", (after / 1e9).toFixed(6), "SOL");
console.log("delta lamports:", before - after);
const chainTx = await conn.getTransaction(sig, { maxSupportedTransactionVersion: 0 }).catch(() => null);
console.log(landed?.confirmation_status ?? "no bundle status");
console.log("on-chain seen:", Boolean(chainTx));
