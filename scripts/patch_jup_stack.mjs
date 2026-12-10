#!/usr/bin/env node
/** TEMP: log the stack of the Jupiter Lend scan error so we can see which RPC returns 429. */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.env.BOT_DIR || "/opt/solana-liquidator";
const file = path.join(ROOT, "src/scanner.ts");
const oldStr = [
  '            console.warn(',
  '              "[Scanner:JupiterLend] Scan error:",',
  '              err instanceof Error ? err.message : String(err)',
  '            );',
].join("\n");
const newStr = [
  '            console.warn(',
  '              "[Scanner:JupiterLend] Scan error:",',
  '              err instanceof Error ? err.message : String(err),',
  '              err instanceof Error ? (err.stack ?? "").split("\\n").slice(0, 4).join(" | ") : ""',
  '            );',
].join("\n");

const text = fs.readFileSync(file, "utf8");
const count = text.split(oldStr).length - 1;
if (count !== 1) {
  console.error(`anchor matched ${count} times`);
  process.exit(1);
}
fs.writeFileSync(file, text.replace(oldStr, newStr));
console.log("patched scanner.ts (temp stack logging)");
