#!/usr/bin/env node
/**
 * Boot reads must not die when the Helius key is over quota (429 max usage reached).
 * Fall back to the RPC_ENDPOINTS read connection for getBalance and getLatestBlockhash.
 * Run on the VPS from /opt/solana-liquidator.
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.env.BOT_DIR || "/opt/solana-liquidator";
const edits = [];

function rep(file, oldStr, newStr, expect = 1) {
  edits.push({ file, oldStr, newStr, expect });
}

rep(
  "src/rpc-manager.ts",
  [
    "  public async getLatestBlockhash(commitment: Commitment = \"confirmed\") {",
    "    await this.heliusGate.acquire();",
    "    try {",
    "      const res = await this.heliusConnection.getLatestBlockhash(commitment);",
    "      this.recordProviderSuccess(this.heliusUrl);",
    "      return res;",
    "    } catch (err) {",
    "      this.recordProviderFailure(this.heliusUrl, err);",
    "      throw err;",
    "    }",
    "  }",
  ].join("\n"),
  [
    "  public async getLatestBlockhash(commitment: Commitment = \"confirmed\") {",
    "    await this.heliusGate.acquire();",
    "    try {",
    "      const res = await this.heliusConnection.getLatestBlockhash(commitment);",
    "      this.recordProviderSuccess(this.heliusUrl);",
    "      return res;",
    "    } catch (err) {",
    "      this.recordProviderFailure(this.heliusUrl, err);",
    "      console.warn(\"[RPC] Helius getLatestBlockhash failed; using read endpoint.\");",
    "      return this.readConnection.getLatestBlockhash(commitment);",
    "    }",
    "  }",
  ].join("\n")
);

rep(
  "src/rpc-manager.ts",
  [
    "  public async getWalletSolBalance(pubkey: PublicKey): Promise<number> {",
    "    await this.heliusGate.acquire();",
    "    try {",
    "      const lamports = await this.heliusConnection.getBalance(pubkey, \"confirmed\");",
    "      this.recordProviderSuccess(this.heliusUrl);",
    "      return lamports / 1e9;",
    "    } catch (err) {",
    "      this.recordProviderFailure(this.heliusUrl, err);",
    "      throw err;",
    "    }",
    "  }",
  ].join("\n"),
  [
    "  public async getWalletSolBalance(pubkey: PublicKey): Promise<number> {",
    "    await this.heliusGate.acquire();",
    "    try {",
    "      const lamports = await this.heliusConnection.getBalance(pubkey, \"confirmed\");",
    "      this.recordProviderSuccess(this.heliusUrl);",
    "      return lamports / 1e9;",
    "    } catch (err) {",
    "      this.recordProviderFailure(this.heliusUrl, err);",
    "      // A quota-dead Helius key must not crash the bot at boot.",
    "      console.warn(\"[RPC] Helius getBalance failed; using read endpoint.\");",
    "      const lamports = await this.readConnection.getBalance(pubkey, \"confirmed\");",
    "      return lamports / 1e9;",
    "    }",
    "  }",
  ].join("\n")
);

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
