#!/usr/bin/env node
/** TEMP debug: print which RPC URL each connection uses when DBG_RPC is set. */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.env.BOT_DIR || "/opt/solana-liquidator";
const file = path.join(ROOT, "src/rpc-manager.ts");
const text = fs.readFileSync(file, "utf8");

const anchor = "  public getReadConnection(): Connection {\n    return this.readConnection;\n  }";
const replacement = [
  "  public getReadConnection(): Connection {",
  '    if (process.env.DBG_RPC) console.log("[DBG read]", String((this.readConnection as any)._rpcEndpoint).replace(/api-key=[^&]+/, "key"));',
  "    return this.readConnection;",
  "  }",
  "",
  "  public getExecConnectionDebug(): Connection {",
  '    if (process.env.DBG_RPC) console.log("[DBG exec]", String((this.heliusConnection as any)._rpcEndpoint).replace(/api-key=[^&]+/, "key"));',
  "    return this.heliusConnection;",
  "  }",
].join("\n");

if (!text.includes(anchor)) {
  console.error("anchor missing");
  process.exit(1);
}
fs.writeFileSync(file, text.replace(anchor, replacement));
console.log("debug hook added");
