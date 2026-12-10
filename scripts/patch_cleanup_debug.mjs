#!/usr/bin/env node
/** Remove the temporary debug logging added during the RPC investigation. */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.env.BOT_DIR || "/opt/solana-liquidator";
const edits = [];

function rep(file, oldStr, newStr) {
  edits.push({ file, oldStr, newStr });
}

rep(
  "src/rpc-manager.ts",
  [
    "  public getReadConnection(): Connection {",
    '    if (process.env.DBG_RPC) console.log("[DBG read]", String((this.readConnection as any)._rpcEndpoint).replace(/api-key=[^&]+/, "key"));',
    "    return this.readConnection;",
    "  }",
    "",
    "  public getExecConnectionDebug(): Connection {",
    '    if (process.env.DBG_RPC) console.log("[DBG exec]", String((this.heliusConnection as any)._rpcEndpoint).replace(/api-key=[^&]+/, "key"));',
    "    return this.heliusConnection;",
    "  }",
  ].join("\n"),
  ["  public getReadConnection(): Connection {", "    return this.readConnection;", "  }"].join("\n")
);

rep(
  "src/scanner.ts",
  [
    '              "[Scanner:JupiterLend] Scan error:",',
    "              err instanceof Error ? err.message : String(err),",
    '              err instanceof Error ? (err.stack ?? "").split("\\n").slice(0, 12).join(" | ") : ""',
  ].join("\n"),
  ['              "[Scanner:JupiterLend] Scan error:",', "              err instanceof Error ? err.message : String(err)"].join("\n")
);

const out = new Map();

for (const { file, oldStr, newStr } of edits) {
  if (!out.has(file)) out.set(file, fs.readFileSync(path.join(ROOT, file), "utf8"));
  const current = out.get(file);
  if (!current.includes(oldStr)) {
    console.error(`anchor missing in ${file}`);
    process.exit(1);
  }
  out.set(file, current.replace(oldStr, newStr));
}

for (const [file, content] of out) {
  fs.writeFileSync(path.join(ROOT, file), content);
  console.log(`cleaned ${file}`);
}
console.log("OK");
