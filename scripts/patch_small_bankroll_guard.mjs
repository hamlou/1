// Small-bankroll guard: never broadcast a bundle unless the wallet can pay
// base fee + priority fee + one ATA rent deposit. Dropped bundles cost $0,
// so holding is free. This keeps the wallet from being drained to zero.
import fs from "node:fs";
import path from "node:path";

const root = process.env.BOT_DIR || "/opt/solana-liquidator";
const file = path.join(root, "src/executor.ts");
let src = fs.readFileSync(file, "utf8");

const anchor = `      // Strict Jito-Only Live Execution (single-tx bundle, never falls back to RPC sendTransaction)
      // Fire Jito bundle immediately before sending Telegram notification to save HTTP round-trip latency
      const preBalanceSol = this.latestSolBalance;`;

const guarded = `      // Small-bankroll guard: never broadcast unless the wallet can pay base fee,
      // priority fee and one ATA rent deposit. A bundle that does not land costs $0.
      const minAttemptLamports =
        BASE_TX_FEE_LAMPORTS + priorityFeeLamports + 2_039_280;
      if (!this.config.dryRun && this.latestSolBalance * 1e9 < minAttemptLamports) {
        console.warn(
          \`[Guard] SOL \${this.latestSolBalance.toFixed(6)} is below the live attempt floor (~\${(minAttemptLamports / 1e9).toFixed(6)} SOL). Holding: no bundle sent, $0 spent.\`
        );
        return true;
      }

      // Strict Jito-Only Live Execution (single-tx bundle, never falls back to RPC sendTransaction)
      // Fire Jito bundle immediately before sending Telegram notification to save HTTP round-trip latency
      const preBalanceSol = this.latestSolBalance;`;

if (src.includes("Small-bankroll guard")) {
  console.log("[skip] guard already applied");
} else if (!src.includes(anchor)) {
  throw new Error("[fail] send-site anchor not found");
} else {
  src = src.replace(anchor, guarded);
  fs.writeFileSync(file, src);
  console.log("[ok] live attempt floor guard added");
}
