#!/usr/bin/env node
/**
 * Route scanner READS through RPC_ENDPOINTS instead of the Helius send endpoint.
 * Helius is quota-dead (429 max usage reached), which made JupVaults=0 / KaminoWatch=0.
 * Sends and simulations stay on Helius.
 * Run on the VPS from /opt/solana-liquidator: node scripts/patch_read_rpc.mjs
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.env.BOT_DIR || "/opt/solana-liquidator";
const edits = [];

function rep(file, oldStr, newStr, expect = 1) {
  edits.push({ file, oldStr, newStr, expect });
}

/* ---------------------------------------------------------- rpc-manager.ts */

rep(
  "src/rpc-manager.ts",
  "  private readonly heliusConnection: Connection;",
  [
    "  private readonly heliusConnection: Connection;",
    "  /** Read-only connection built from RPC_ENDPOINTS (never the Helius send endpoint). */",
    "  private readonly readConnection: Connection;",
    "  private readonly readRpcUrl: string;",
  ].join("\n")
);

rep(
  "src/rpc-manager.ts",
  [
    "    this.heliusConnection = new Connection(this.heliusUrl, {",
    '      commitment: "confirmed",',
    "      confirmTransactionInitialTimeout: 45_000,",
    "      disableRetryOnRateLimit: true,",
    "    });",
  ].join("\n"),
  [
    "    this.heliusConnection = new Connection(this.heliusUrl, {",
    '      commitment: "confirmed",',
    "      confirmTransactionInitialTimeout: 45_000,",
    "      disableRetryOnRateLimit: true,",
    "    });",
    "",
    "    const readUrl =",
    "      config.readRpcEndpoints.find((url) => url !== this.heliusUrl) ?? this.heliusUrl;",
    "    this.readRpcUrl = readUrl;",
    "    this.readConnection = new Connection(readUrl, {",
    '      commitment: "confirmed",',
    "      confirmTransactionInitialTimeout: 45_000,",
    "      disableRetryOnRateLimit: true,",
    "    });",
  ].join("\n")
);

rep(
  "src/rpc-manager.ts",
  [
    "  public getExecutionConnection(): Connection {",
    "    return this.heliusConnection;",
    "  }",
  ].join("\n"),
  [
    "  public getExecutionConnection(): Connection {",
    "    return this.heliusConnection;",
    "  }",
    "",
    "  /** Reads (market load, vault states) use RPC_ENDPOINTS, not the Helius send path. */",
    "  public getReadConnection(): Connection {",
    "    return this.readConnection;",
    "  }",
    "",
    "  /** Same read endpoint as a plain URL, for SDK clients that take a url. */",
    "  public getReadRpcUrl(): string {",
    "    return this.readRpcUrl;",
    "  }",
  ].join("\n")
);

/* -------------------------------------------------------------- scanner.ts */

rep(
  "src/scanner.ts",
  "connection: this.rpcManager.getExecutionConnection(),",
  "connection: this.rpcManager.getReadConnection(),",
  2
);

rep(
  "src/scanner.ts",
  [
    "      const heliusKitRpc = createSolanaRpc(this.config.heliusRpcUrl);",
    "      const market = await KaminoMarket.load(",
    "        heliusKitRpc,",
  ].join("\n"),
  [
    "      const readKitRpc = createSolanaRpc(this.rpcManager.getReadRpcUrl());",
    "      const market = await KaminoMarket.load(",
    "        readKitRpc,",
  ].join("\n")
);

/* ------------------------------------------------------------- apply pass */

const source = new Map();
const out = new Map();

for (const { file, oldStr, newStr, expect } of edits) {
  if (!source.has(file)) {
    const p = path.join(ROOT, file);
    source.set(file, fs.readFileSync(p, "utf8"));
    out.set(file, source.get(file));
  }
  const current = out.get(file);
  const count = current.split(oldStr).length - 1;
  if (count !== expect) {
    console.error(`FAIL ${file}: anchor matched ${count} times, expected ${expect}\n---\n${oldStr.slice(0, 240)}\n---`);
    process.exit(1);
  }
  out.set(file, current.replaceAll(oldStr, newStr));
}

for (const [file, content] of out) {
  fs.writeFileSync(path.join(ROOT, file), content);
  console.log(`patched ${file}`);
}
console.log("OK");
