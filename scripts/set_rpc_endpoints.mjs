#!/usr/bin/env node
/** Drop dead rpcfast endpoint from RPC_ENDPOINTS in .env, keep working ones. */
import fs from "node:fs";

const file = (process.env.BOT_DIR || "/opt/solana-liquidator") + "/.env";
const raw = fs.readFileSync(file, "utf8");
const lines = raw.split(/\r?\n/);
const i = lines.findIndex((l) => l.startsWith("RPC_ENDPOINTS="));
if (i < 0) {
  console.error("RPC_ENDPOINTS not found");
  process.exit(1);
}
const current = lines[i].slice("RPC_ENDPOINTS=".length).split(",").map((s) => s.trim()).filter(Boolean);
const keep = current.filter((u) => !u.includes("rpcfast") || u.includes("beam"));
if (keep.length === current.length) {
  console.log("no dead rpcfast endpoint found; unchanged");
  process.exit(0);
}
if (keep.length === 0) {
  console.error("refusing: would leave RPC_ENDPOINTS empty");
  process.exit(1);
}
lines[i] = "RPC_ENDPOINTS=" + keep.join(",");
fs.writeFileSync(file, lines.join("\n"));
console.log("RPC_ENDPOINTS now:");
for (const u of keep) console.log("  " + u.replace(/(api[-_]?key=)[^&,]+/gi, "$1<key>"));
