// Allow live mode to start on a very small SOL balance (~$1.3).
// 1) index.ts: lower the low-balance warning floor from 0.015 SOL to 0.005 SOL.
// 2) executor.ts: turn the missing-USDC-ATA preflight throw into a warning.
//    The ATA is then created idempotently mid-trade (rent ~0.00204 SOL, refundable).
import fs from "node:fs";
import path from "node:path";

const root = process.env.BOT_DIR || "/opt/solana-liquidator";

function patch(rel, from, to, label) {
  const file = path.join(root, rel);
  let src = fs.readFileSync(file, "utf8");
  if (src.includes(to)) {
    console.log(`[skip] ${label} already applied`);
    return;
  }
  if (!src.includes(from)) {
    throw new Error(`[fail] ${label}: anchor not found in ${rel}`);
  }
  src = src.replace(from, to);
  fs.writeFileSync(file, src);
  console.log(`[ok] ${label}`);
}

patch(
  "src/index.ts",
  `  if (!config.dryRun && startingSolBalance < 0.015) {
    console.warn(
      \`[Boot] WARNING: Live mode enabled with low SOL balance (\${startingSolBalance.toFixed(6)} SOL). Keep at least 0.02-0.05 SOL for gas & ATA rent.\`
    );
  }`,
  `  if (!config.dryRun && startingSolBalance < 0.005) {
    console.warn(
      \`[Boot] WARNING: Live mode enabled with very low SOL balance (\${startingSolBalance.toFixed(6)} SOL). Keep at least 0.006 SOL for gas & ATA rent.\`
    );
  }`,
  "index.ts low-balance warning floor"
);

patch(
  "src/executor.ts",
  `      if (!usdcAtaInfo) {
        throw new Error(
          \`LIVE_MODE_PREFLIGHT: Burner wallet USDC ATA (\${usdcAta.toBase58()}) does not exist yet. Create it before starting live mode so ~0.00204 SOL ATA rent mid-trade does not trip the $\${this.config.maxEquityLossUsd.toFixed(2)} equity kill-switch.\`
        );
      }`,
  `      if (!usdcAtaInfo) {
        console.warn(
          \`[Boot] LIVE_MODE_PREFLIGHT: USDC ATA (\${usdcAta.toBase58()}) does not exist yet. It will be created mid-trade for ~0.00204 SOL rent (refundable).\`
        );
      }`,
  "executor.ts USDC ATA preflight throw -> warning"
);
