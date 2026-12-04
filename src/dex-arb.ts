import { ALLOWED_TOKENS, BotConfig, USDC_MINT } from "./config.js";
import { LiquidationExecutor } from "./executor.js";
import { RpcManager } from "./rpc-manager.js";

export interface DexSpreadOpportunity {
  pair: string;
  baseMint: string;
  quoteMint: string;
  notionalUsdc: number;
  estimatedSpreadPct: number;
  estimatedGrossProfitUsd: number;
  detectedAtMs: number;
}

/**
 * Optional, non-blocking side module that checks cross-DEX round-trip spreads
 * on allowlisted token pairs (disabled by default via DEX_ARB_ENABLED=false,
 * and DRY_RUN-only by default via DEX_ARB_DRY_RUN_ONLY=true).
 */
export class DexArbScanner {
  private readonly config: BotConfig;
  private readonly rpcManager: RpcManager;
  private readonly executor: LiquidationExecutor;

  private lastCheckAtMs = 0;
  private inFlight = false;
  private opportunitiesSeen = 0;

  constructor(config: BotConfig, rpcManager: RpcManager, executor: LiquidationExecutor) {
    this.config = config;
    this.rpcManager = rpcManager;
    this.executor = executor;
  }

  public tick(): void {
    if (!this.config.dexArbEnabled || this.inFlight) return;
    const now = Date.now();
    if (now - this.lastCheckAtMs < this.config.dexArbIntervalMs) return;

    this.lastCheckAtMs = now;
    this.inFlight = true;
    void this.scanOnce()
      .catch(() => {
        // Non-blocking side hook; ignore transient quote errors
      })
      .finally(() => {
        this.inFlight = false;
      });
  }

  public getStats(): { enabled: boolean; dryRunOnly: boolean; opportunitiesSeen: number } {
    return {
      enabled: this.config.dexArbEnabled,
      dryRunOnly: this.config.dryRun || this.config.dexArbDryRunOnly,
      opportunitiesSeen: this.opportunitiesSeen,
    };
  }

  private async scanOnce(): Promise<void> {
    const usdcMint = USDC_MINT.toBase58();
    const tokens = Object.values(ALLOWED_TOKENS).filter((t) => t.mint !== usdcMint);
    if (tokens.length === 0) return;

    const notionalUsdc = Math.min(250, Math.max(50, this.config.minDebtUsd));
    const inAmountRaw = Math.floor(notionalUsdc * 1_000_000); // 6 decimals USDC
    const headers: Record<string, string> = {};
    if (this.config.jupiterApiKey) {
      headers["x-api-key"] = this.config.jupiterApiKey;
    }

    for (const token of tokens) {
      const leg1Url = `${this.config.jupiterSwapApiUrl}/quote?inputMint=${usdcMint}&outputMint=${token.mint}&amount=${inAmountRaw}&slippageBps=${this.config.maxSlippageBps}&onlyDirectRoutes=true`;
      const leg1Res = await fetch(leg1Url, { headers });
      if (!leg1Res.ok) continue;
      const leg1 = (await leg1Res.json()) as { outAmount?: string };
      if (!leg1.outAmount || BigInt(leg1.outAmount) <= 0n) continue;

      const leg2Url = `${this.config.jupiterSwapApiUrl}/quote?inputMint=${token.mint}&outputMint=${usdcMint}&amount=${leg1.outAmount}&slippageBps=${this.config.maxSlippageBps}`;
      const leg2Res = await fetch(leg2Url, { headers });
      if (!leg2Res.ok) continue;
      const leg2 = (await leg2Res.json()) as { outAmount?: string };
      if (!leg2.outAmount) continue;

      const outUsdc = Number(leg2.outAmount) / 1_000_000;
      const grossProfitUsd = outUsdc - notionalUsdc;
      const spreadPct = (grossProfitUsd / notionalUsdc) * 100;

      if (spreadPct >= this.config.dexArbMinSpreadPct && grossProfitUsd >= this.config.minProfitUsd) {
        this.opportunitiesSeen += 1;
        const isPaperOnly = this.config.dryRun || this.config.dexArbDryRunOnly;
        const tipLamports = this.executor.computeJitoTipLamports(grossProfitUsd, 150, true, {
          isNicheMarket: true,
        });
        console.log(
          `[DexArb${isPaperOnly ? ":DRY_RUN" : ""}] Spread ${token.symbol}/USDC +${spreadPct.toFixed(3)}% ($${grossProfitUsd.toFixed(2)} on $${notionalUsdc}) | estTip=${tipLamports ?? 0} lamports | heliusReady=${Boolean(this.config.heliusRpcUrl)}`
        );
      }
    }
  }
}
