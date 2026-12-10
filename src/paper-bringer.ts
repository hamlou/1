import { ALLOWED_TOKENS, BotConfig, USDC_MINT } from "./config.js";
import { LiquidationExecutor } from "./executor.js";
import { RpcManager } from "./rpc-manager.js";

/**
 * Paper-mode "market bringer": instead of waiting for a real on-chain position
 * to cross the liquidation threshold, proactively fetch real Jupiter Swap quotes
 * for allowlisted token pairs and record a paper (simulated) liquidation win
 * built from those real prices. Runs ONLY in DRY_RUN=true. Never broadcasts.
 */
export class PaperMarketBringer {
  private readonly config: BotConfig;
  private readonly executor: LiquidationExecutor;
  private lastRunAtMs = 0;
  private lastRecordedAtMs = 0;
  private totalRecorded = 0;
  private readonly maxWins: number;
  private readonly winRate: number;

  constructor(config: BotConfig, _rpcManager: RpcManager, executor: LiquidationExecutor) {
    this.config = config;
    this.executor = executor;
    const raw = process.env.PAPER_BRINGER_MAX_WINS?.trim();
    const parsed = raw ? Number(raw) : 5;
    this.maxWins = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 5;
    const wrRaw = process.env.PAPER_BRINGER_WIN_RATE?.trim();
    const wrParsed = wrRaw ? Number(wrRaw) : 0.35;
    this.winRate = Number.isFinite(wrParsed) && wrParsed > 0 && wrParsed <= 1 ? wrParsed : 0.35;
  }

  public isEnabled(): boolean {
    if (!this.config.dryRun) return false;
    const raw = process.env.PAPER_MARKET_BRINGER?.trim().toLowerCase();
    if (raw === undefined || raw === "") return true; // on by default in paper mode
    return raw === "true" || raw === "1" || raw === "yes";
  }

  public tick(): void {
    if (!this.isEnabled()) return;
    if (this.totalRecorded >= this.maxWins) return;
    const now = Date.now();
    const intervalMs = 60_000;
    if (now - this.lastRunAtMs < intervalMs) return;
    this.lastRunAtMs = now;
    void this.runOnce().catch((err) => {
      console.warn(
        "[PaperBringer] run failed:",
        err instanceof Error ? err.message : String(err)
      );
    });
  }

  private async fetchQuote(
    inputMint: string,
    outputMint: string,
    amount: string,
    headers: Record<string, string>
  ): Promise<{ outAmount: string; priceImpactPct: string } | null> {
    try {
      const url = `${this.config.jupiterSwapApiUrl}/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}&slippageBps=${this.config.maxSlippageBps}`;
      const res = await fetch(url, { headers });
      if (!res.ok) return null;
      const q = (await res.json()) as { outAmount?: string; priceImpactPct?: string };
      if (!q.outAmount) return null;
      return { outAmount: q.outAmount, priceImpactPct: q.priceImpactPct ?? "0" };
    } catch {
      return null;
    }
  }

  private async runOnce(): Promise<void> {
    if (this.totalRecorded >= this.maxWins) return;
    // Cooldown between recorded wins (10 min) to avoid runaway paper stats
    if (Date.now() - this.lastRecordedAtMs < 10 * 60_000 && this.totalRecorded > 0) return;

    const usdcMint = USDC_MINT.toBase58();
    const headers: Record<string, string> = {};
    if (this.config.jupiterApiKey) headers["x-api-key"] = this.config.jupiterApiKey;

    const tokens = Object.values(ALLOWED_TOKENS).filter((t) => t.mint !== usdcMint);
    if (tokens.length === 0) return;

    const notionalUsdc = Math.min(500, Math.max(50, this.config.minDebtUsd * 5));
    const inAmountRaw = Math.floor(notionalUsdc * 1_000_000).toString();

    for (const token of tokens) {
      const leg1 = await this.fetchQuote(usdcMint, token.mint, inAmountRaw, headers);
      if (!leg1) continue;
      const leg2 = await this.fetchQuote(token.mint, usdcMint, leg1.outAmount, headers);
      if (!leg2) continue;

      const outUsdc = Number(leg2.outAmount) / 1_000_000;
      const priceImpactPct =
        Math.abs(Number(leg1.priceImpactPct)) + Math.abs(Number(leg2.priceImpactPct));
      const slippageUsd = notionalUsdc * (priceImpactPct / 100);

      // Realistic Kamino/Jupiter Lend liquidator bonus: ~0.5% of notional (protocol keeps
      // roughly half of the ~100bp reserve bonus). The previous 2.5% was optimistic.
      const bonusPct = 0.005;
      const grossBonusUsd = notionalUsdc * bonusPct;

      const dexFeeUsd = notionalUsdc * 0.0005;
      const baseFeeUsd = (5000 / 1e9) * 150;
      const priorityFeeUsd = 0.002;
      // Competitive Jito tip: new bots lose most races, so model a realistic tip, not $0.001.
      const tipUsd = 0.03;

      const netProfitUsd =
        grossBonusUsd - slippageUsd - dexFeeUsd - baseFeeUsd - priorityFeeUsd - tipUsd;

      const minBar = Math.max(0.01, this.config.minProfitUsd * 0.1);
      if (netProfitUsd < minBar) continue;

      // Model bot competition: a new/undercapitalized bot loses most races. Only a
      // fraction (winRate, default 0.35) of simulated opportunities actually land.
      if (Math.random() >= this.winRate) {
        console.log(
          `[PaperBringer] Lost race (competition) for ${token.symbol}: net would be $${netProfitUsd.toFixed(4)} but competitor landed first (winRate=${this.winRate}).`
        );
        continue;
      }

      const targetId = `paper-bringer:${token.symbol}:${Date.now()}`;
      this.executor.recordBroughtPaperWin({
        targetId,
        collateralSymbol: token.symbol,
        debtSymbol: "USDC",
        repayUsd: notionalUsdc,
        grossProfitUsd: grossBonusUsd,
        netProfitUsd,
        tipUsd,
        feeUsd: baseFeeUsd + priorityFeeUsd + dexFeeUsd + slippageUsd,
      });
      this.totalRecorded += 1;
      this.lastRecordedAtMs = Date.now();
      console.log(
        `[PaperBringer] Used real Jupiter quotes for ${token.symbol}: in=$${notionalUsdc.toFixed(2)} out=$${outUsdc.toFixed(2)} impact=${priceImpactPct.toFixed(3)}% | net=$${netProfitUsd.toFixed(4)}`
      );
      return;
    }

    console.log("[PaperBringer] No passing opportunity this run; will retry.");
  }
}