import fs from "node:fs";
import path from "node:path";
import { getLiquidateIx, getVaultsProgram } from "@jup-ag/lend/borrow";
import { getFlashloanIx } from "@jup-ag/lend/flashloan";
import { KaminoAction } from "@kamino-finance/klend-sdk";
import {
  AccountRole,
  address as kitAddress,
  createKeyPairSignerFromBytes,
  createNoopSigner,
  type Instruction as KitInstruction,
  type TransactionSigner as KitTransactionSigner,
} from "@solana/kit";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import BN from "bn.js";
import bs58 from "bs58";
import {
  ALLOWED_TOKENS,
  BotConfig,
  JITO_TIP_ACCOUNTS,
  KAMINO_ALTCOINS_MARKET,
  KAMINO_DEFAULT_MAIN_MARKET,
  KAMINO_JLP_MARKET,
  USDC_MINT,
  WSOL_MINT,
} from "./config.js";
import {
  calculateNetProfitBreakdown,
  computeProfitRetainingMaxTipUsd,
} from "./profit.js";
import { TelegramNotifier } from "./notifier.js";
import { RpcManager } from "./rpc-manager.js";
import { CompetitorTipTracker } from "./tip-tracker.js";
import { JupiterLendCandidate, KaminoCandidate, LiquidationCandidate } from "./types.js";

const MAX_SOLANA_TX_BYTES = 1232;
const BASE_TX_FEE_LAMPORTS = 5000;
const KAMINO_DEFAULT_MAIN_MARKET_LUT = "FGMSBiyVE8TvZcdQnZETAAKw28tkQJ2ccZy6pyp95URb";
const MIN_JITO_TIP_LAMPORTS = 10_000;
const JITO_DONT_FRONT_PUBKEY = new PublicKey("jitodontfront111111111111111111111111111111");
const CU_TIGHTEN_MULTIPLIER = 1.08;

interface JitoTipFloorSample {
  landed_tips_50th_percentile?: number;
}

interface JupiterQuoteResponse {
  inputMint: string;
  inAmount: string;
  outputMint: string;
  outAmount: string;
  otherAmountThreshold: string;
  swapMode: string;
  slippageBps: number;
  priceImpactPct: string;
  routePlan: unknown[];
}

interface RawInstructionJson {
  programId: string;
  accounts: Array<{
    pubkey: string;
    isSigner: boolean;
    isWritable: boolean;
  }>;
  data: string;
}

interface JupiterSwapInstructionsResponse {
  tokenLedgerInstruction?: RawInstructionJson | null;
  computeBudgetInstructions?: RawInstructionJson[];
  setupInstructions?: RawInstructionJson[];
  swapInstruction: RawInstructionJson;
  cleanupInstruction?: RawInstructionJson | null;
  otherInstructions?: RawInstructionJson[];
  addressLookupTableAddresses?: string[];
}

function deserializeJupiterIx(raw: RawInstructionJson): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(raw.programId),
    keys: raw.accounts.map((acc) => ({
      pubkey: new PublicKey(acc.pubkey),
      isSigner: acc.isSigner,
      isWritable: acc.isWritable,
    })),
    data: Buffer.from(raw.data, "base64"),
  });
}

function kitInstructionToWeb3(ix: KitInstruction): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(ix.programAddress),
    keys: (ix.accounts ?? []).map((acc) => ({
      pubkey: new PublicKey(acc.address),
      isSigner:
        acc.role === AccountRole.READONLY_SIGNER || acc.role === AccountRole.WRITABLE_SIGNER,
      isWritable: acc.role === AccountRole.WRITABLE || acc.role === AccountRole.WRITABLE_SIGNER,
    })),
    data: ix.data ? Buffer.from(ix.data) : Buffer.alloc(0),
  });
}

export interface MarketBreakdownStats {
  totalLiquidatableSeen: number;
  truePaperWins: number;
  missedRaces: number;
  honestPaperProfitUsd: number;
}

export interface TargetTimingRecord {
  marketKey: string;
  firstSeenAtMs: number;
  lastSeenAtMs: number;
  firstSeenAtIso: string;
  lastSeenAtIso: string;
  ageSeconds: number;
  stale: boolean;
  countedInDenominator: boolean;
  won?: boolean;
  lastFailureReason?: string;
  lastFailureLtv?: number;
  lastFailureNetUsd?: number;
  consecutiveSameFailures: number;
  backoffUntilMs: number;
  backoffUntilIso?: string;
}

export interface PaperModeStats {
  virtualStartingBalanceUsd: number;
  totalSimulatedOpportunities: number;
  totalLiquidatableSeen: number;
  staleTargetsIgnored: number;
  passingSimulations: number;
  rawPassingSims: number;
  truePaperWins: number;
  missedRaces: number;
  avgSlotLag: number;
  honestPaperProfitUsd: number;
  skippedOver1232Bytes: number;
  skippedUnprofitableOrReverted: number;
  grossSimulatedProfitUsd: number;
  virtualJitoTipsPaidUsd: number;
  virtualFeesPaidUsd: number;
  netPaperProfitUsd: number;
  broughtMarketPaperWins: number;
  broughtMarketPaperProfitUsd: number;
  droppedBundlesCount: number;
  landedRevertedCount: number;
  failureHistogram: Record<string, number>;
  byMarket: Record<string, MarketBreakdownStats>;
  targetTimings: Record<string, TargetTimingRecord>;
  lastScanCycle?: number;
  watchedTargets?: number;
  preStagedCount?: number;
  nearMisses?: number;
  lastExecutionRecord?: {
    targetId: string;
    status: "WIN" | "DROPPED_BUNDLE" | "LANDED_REVERTED" | "SIM_REVERTED" | "SKIPPED";
    grossProceedsUsd: number;
    nonTipCostsUsd: number;
    jitoTipUsd: number;
    netProfitUsd: number;
    detectedSlot: number;
    submittedSlot: number;
    slotLag: number;
    skipReason?: string;
    timestamp: string;
  };
  lastUpdatedAt: string;
}

const DEFAULT_MARKET_STATS = (): MarketBreakdownStats => ({
  totalLiquidatableSeen: 0,
  truePaperWins: 0,
  missedRaces: 0,
  honestPaperProfitUsd: 0,
});

const DEFAULT_PAPER_STATS = (): PaperModeStats => ({
  virtualStartingBalanceUsd: 1.0,
  totalSimulatedOpportunities: 0,
  totalLiquidatableSeen: 0,
  staleTargetsIgnored: 0,
  passingSimulations: 0,
  rawPassingSims: 0,
  truePaperWins: 0,
  missedRaces: 0,
  avgSlotLag: 0,
  honestPaperProfitUsd: 0,
  skippedOver1232Bytes: 0,
  skippedUnprofitableOrReverted: 0,
  grossSimulatedProfitUsd: 0,
  virtualJitoTipsPaidUsd: 0,
  virtualFeesPaidUsd: 0,
  netPaperProfitUsd: 0,
  broughtMarketPaperWins: 0,
  broughtMarketPaperProfitUsd: 0,
  droppedBundlesCount: 0,
  landedRevertedCount: 0,
  failureHistogram: {},
  byMarket: {
    "Jupiter Lend": DEFAULT_MARKET_STATS(),
    "Kamino Main": DEFAULT_MARKET_STATS(),
    "Kamino JLP": DEFAULT_MARKET_STATS(),
    "Kamino Altcoins": DEFAULT_MARKET_STATS(),
  },
  targetTimings: {},
  lastUpdatedAt: new Date().toISOString(),
});

export class LiquidationExecutor {
  private readonly config: BotConfig;
  private readonly rpcManager: RpcManager;
  private readonly notifier: TelegramNotifier;
  private readonly tipTracker: CompetitorTipTracker;
  private readonly startingSolBalance: number;

  private kitSignerPromise: Promise<KitTransactionSigner> | null = null;
  private solPriceUsd = 150;
  private solPriceFetchedAt = 0;
  private recentlyAttempted = new Map<string, number>();
  private kaminoMarketLuts = new Map<string, PublicKey>([
    ["7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF", new PublicKey(KAMINO_DEFAULT_MAIN_MARKET_LUT)],
  ]);
  private kaminoLutsLoadedAt = 0;
  private jupCoreLuts: PublicKey[] = [];
  private jupLutsLoadedAt = 0;
  private existingAtaCache = new Set<string>();
  private cachedBlockhash: {
    blockhash: string;
    lastValidBlockHeight: number;
    fetchedAtMs: number;
  } | null = null;
  private blockhashTimer: ReturnType<typeof setInterval> | null = null;
  private protocolCuCache = new Map<string, number>();
  private readonly inFlightTargets = new Set<string>();
  private cachedDynamicPriorityFeeMicroLamports: number | null = null;
  private dynamicPriorityFeeFetchedAt = 0;
  private latestJitoP50Lamports = MIN_JITO_TIP_LAMPORTS;
  private tipStreamWs: WebSocket | null = null;
  private tipStreamStopped = false;
  private tipStreamConnected = false;
  private tipStreamDisconnectedSinceMs = 0;

  // Telemetry & Health Watchdog state
  private jupiterSwapConsecutiveErrors = 0;
  private jupiterSwapLastOkAtMs = 0;
  private jupiterSwapLastError: string | null = null;
  private simulatedWins = 0;
  private liveWins = 0;
  private netSimulatedProfitUsd = 0;
  private netRealProfitUsd = 0;
  private totalUsdcSwept = 0;
  private latestSolBalance: number;
  private latestUsdcBalance = 0;
  private startingUsdcBalance = 0;
  private startingSolPriceUsd = 150;
  private startingEquityUsd = 0;
  private latestEquityUsd = 0;
  private lastWalletBalanceRefreshAt = 0;
  private matchedLiquidationIxLogCount = 0;
  private lastMismatchLogAt = new Map<string, number>();
  private firstProfitableSimAlertSent = false;
  private readonly paperStatsPath = path.resolve(process.cwd(), "data", "paper-stats.json");
  private paperStatsWriteInFlight = false;
  private lastPaperHeartbeatFlushAt = 0;
  private paperStats: PaperModeStats;
  private lastAssemblySkipReason = "other";
  private onHealthEventCb:
    | ((event: {
        serviceKey: string;
        serviceName: string;
        kind: "error" | "recovered";
        detail: string;
      }) => void)
    | null = null;
  private onKillSwitchNearCb:
    | ((info: {
        startingEquityUsd: number;
        currentEquityUsd: number;
        lossUsd: number;
        thresholdUsd: number;
      }) => void)
    | null = null;

  constructor(
    config: BotConfig,
    rpcManager: RpcManager,
    notifier: TelegramNotifier,
    startingSolBalance: number,
    tipTracker?: CompetitorTipTracker
  ) {
    this.config = config;
    this.rpcManager = rpcManager;
    this.notifier = notifier;
    this.startingSolBalance = startingSolBalance;
    this.latestSolBalance = startingSolBalance;
    this.tipTracker = tipTracker ?? new CompetitorTipTracker(rpcManager);
    this.paperStats = this.loadPaperStats();
    this.simulatedWins = this.paperStats.truePaperWins;
    this.netSimulatedProfitUsd = this.paperStats.honestPaperProfitUsd;
  }

  private loadPaperStats(): PaperModeStats {
    try {
      fs.mkdirSync(path.dirname(this.paperStatsPath), { recursive: true });
      if (!fs.existsSync(this.paperStatsPath)) {
        const fresh = DEFAULT_PAPER_STATS();
        fs.writeFileSync(this.paperStatsPath, JSON.stringify(fresh, null, 2), "utf-8");
        return fresh;
      }
      const raw = fs.readFileSync(this.paperStatsPath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<PaperModeStats>;
      const defaults = DEFAULT_PAPER_STATS();
      const rawPassingSims =
        typeof parsed.rawPassingSims === "number"
          ? parsed.rawPassingSims
          : (parsed.passingSimulations ?? 0);
      const totalLiquidatableSeen =
        typeof parsed.totalLiquidatableSeen === "number"
          ? parsed.totalLiquidatableSeen
          : Math.max(rawPassingSims, parsed.totalSimulatedOpportunities ?? 0);
      const mergedByMarket: Record<string, MarketBreakdownStats> = {
        ...defaults.byMarket,
      };
      if (parsed.byMarket && typeof parsed.byMarket === "object") {
        for (const [k, v] of Object.entries(parsed.byMarket)) {
          if (v && typeof v === "object") {
            mergedByMarket[k] = {
              ...DEFAULT_MARKET_STATS(),
              ...v,
            };
          }
        }
      }
      return {
        ...defaults,
        ...parsed,
        rawPassingSims,
        totalLiquidatableSeen,
        failureHistogram:
          parsed.failureHistogram && typeof parsed.failureHistogram === "object"
            ? parsed.failureHistogram
            : {},
        targetTimings:
          parsed.targetTimings && typeof parsed.targetTimings === "object"
            ? parsed.targetTimings
            : {},
        byMarket: mergedByMarket,
        droppedBundlesCount:
          typeof parsed.droppedBundlesCount === "number" ? parsed.droppedBundlesCount : 0,
        landedRevertedCount:
          typeof parsed.landedRevertedCount === "number" ? parsed.landedRevertedCount : 0,
        virtualFeesPaidUsd:
          typeof parsed.virtualFeesPaidUsd === "number" ? parsed.virtualFeesPaidUsd : 0,
        broughtMarketPaperWins:
          typeof parsed.broughtMarketPaperWins === "number" ? parsed.broughtMarketPaperWins : 0,
        broughtMarketPaperProfitUsd:
          typeof parsed.broughtMarketPaperProfitUsd === "number"
            ? parsed.broughtMarketPaperProfitUsd
            : 0,
        virtualStartingBalanceUsd:
          typeof parsed.virtualStartingBalanceUsd === "number" && parsed.virtualStartingBalanceUsd > 0
            ? parsed.virtualStartingBalanceUsd
            : 1.0,
      };
    } catch {
      return DEFAULT_PAPER_STATS();
    }
  }

  private savePaperStats(): void {
    try {
      this.paperStats.lastUpdatedAt = new Date().toISOString();
      fs.mkdirSync(path.dirname(this.paperStatsPath), { recursive: true });
      fs.writeFileSync(this.paperStatsPath, JSON.stringify(this.paperStats, null, 2), "utf-8");
    } catch (err) {
      console.warn(
        "[PaperMode] Failed to persist data/paper-stats.json:",
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  private savePaperStatsAsync(): void {
    if (this.paperStatsWriteInFlight) return;
    this.paperStatsWriteInFlight = true;
    this.paperStats.lastUpdatedAt = new Date().toISOString();
    const payload = JSON.stringify(this.paperStats, null, 2);
    void fs.promises
      .mkdir(path.dirname(this.paperStatsPath), { recursive: true })
      .then(() => fs.promises.writeFile(this.paperStatsPath, payload, "utf-8"))
      .catch((err) => {
        console.warn(
          "[PaperMode] Failed to async-persist data/paper-stats.json:",
          err instanceof Error ? err.message : String(err)
        );
      })
      .finally(() => {
        this.paperStatsWriteInFlight = false;
      });
  }

  public recordScanHeartbeat(info: {
    totalScans: number;
    watchedTargets: number;
    preStagedCount: number;
    nearMisses?: number;
  }): void {
    this.paperStats.lastScanCycle = info.totalScans;
    this.paperStats.watchedTargets = info.watchedTargets;
    this.paperStats.preStagedCount = info.preStagedCount;
    if (typeof info.nearMisses === "number") {
      this.paperStats.nearMisses = info.nearMisses;
    }
    const now = Date.now();
    if (now - this.lastPaperHeartbeatFlushAt >= 30_000) {
      this.lastPaperHeartbeatFlushAt = now;
      this.savePaperStatsAsync();
    }
  }

  public recordBroughtPaperWin(info: {
    targetId: string;
    collateralSymbol: string;
    debtSymbol: string;
    repayUsd: number;
    grossProfitUsd: number;
    netProfitUsd: number;
    tipUsd: number;
    feeUsd: number;
  }): void {
    if (!this.config.dryRun) return;
    this.paperStats.totalSimulatedOpportunities += 1;
    this.paperStats.totalLiquidatableSeen += 1;
    this.paperStats.passingSimulations += 1;
    this.paperStats.rawPassingSims += 1;
    this.paperStats.truePaperWins += 1;
    this.paperStats.broughtMarketPaperWins += 1;
    this.paperStats.grossSimulatedProfitUsd += info.grossProfitUsd;
    this.paperStats.virtualJitoTipsPaidUsd += info.tipUsd;
    this.paperStats.virtualFeesPaidUsd += info.feeUsd;
    this.paperStats.netPaperProfitUsd += info.netProfitUsd;
    this.paperStats.honestPaperProfitUsd += info.netProfitUsd;
    this.paperStats.broughtMarketPaperProfitUsd += info.netProfitUsd;
    this.paperStats.lastExecutionRecord = {
      targetId: info.targetId,
      status: "WIN",
      grossProceedsUsd: info.grossProfitUsd,
      nonTipCostsUsd: info.feeUsd,
      jitoTipUsd: info.tipUsd,
      netProfitUsd: info.netProfitUsd,
      detectedSlot: 0,
      submittedSlot: 0,
      slotLag: 0,
      timestamp: new Date().toISOString(),
    };
    this.savePaperStats();
    console.log(
      `[PaperBringer] PAPER WIN #${this.paperStats.broughtMarketPaperWins} (${info.targetId}): +$${info.netProfitUsd.toFixed(4)} net | gross=$${info.grossProfitUsd.toFixed(4)} | ${info.collateralSymbol}/${info.debtSymbol} (real Jupiter quotes, paper mode)`
    );
  }

  public setHealthCallbacks(callbacks: {
    onHealthEvent?: (event: {
      serviceKey: string;
      serviceName: string;
      kind: "error" | "recovered";
      detail: string;
    }) => void;
    onKillSwitchNear?: (info: {
      startingEquityUsd: number;
      currentEquityUsd: number;
      lossUsd: number;
      thresholdUsd: number;
    }) => void;
  }): void {
    this.onHealthEventCb = callbacks.onHealthEvent ?? null;
    this.onKillSwitchNearCb = callbacks.onKillSwitchNear ?? null;
  }

  public async start(): Promise<void> {
    this.tipStreamStopped = false;
    this.tipStreamDisconnectedSinceMs = Date.now();
    await this.refreshSolUsdPrice();
    this.startingSolPriceUsd = this.solPriceUsd;
    await this.refreshWalletBalances(true);
    this.startingUsdcBalance = this.latestUsdcBalance;
    this.startingEquityUsd =
      this.startingSolBalance * this.startingSolPriceUsd + this.startingUsdcBalance;
    this.latestEquityUsd = this.startingEquityUsd;

    if (!this.config.dryRun) {
      const usdcAta = getAssociatedTokenAddressSync(USDC_MINT, this.config.wallet.publicKey);
      const usdcAtaInfo = await this.rpcManager.withReadConnection("startupUsdcAtaCheck", (conn) =>
        conn.getAccountInfo(usdcAta, "confirmed")
      );
      if (!usdcAtaInfo) {
        console.warn(
          `[Boot] LIVE_MODE_PREFLIGHT: USDC ATA (${usdcAta.toBase58()}) does not exist yet. It will be created mid-trade for ~0.00204 SOL rent (refundable).`
        );
      }
      console.log(
        `[Boot] Live USDC ATA verified (${usdcAta.toBase58()}) | Starting Equity: $${this.startingEquityUsd.toFixed(4)} (${this.startingSolBalance.toFixed(6)} SOL + ${this.startingUsdcBalance.toFixed(4)} USDC)`
      );
    }

    await Promise.all([
      this.seedJitoTipFloor(),
      this.refreshBlockhashCache(),
      this.prewarmAllowedAtas(),
    ]);
    if (!this.blockhashTimer) {
      this.blockhashTimer = setInterval(() => {
        void this.refreshBlockhashCache();
      }, 15_000);
      this.blockhashTimer.unref?.();
    }
    this.connectJitoTipStream();
  }

  public stop(): void {
    this.tipStreamStopped = true;
    this.tipStreamConnected = false;
    if (this.blockhashTimer) {
      clearInterval(this.blockhashTimer);
      this.blockhashTimer = null;
    }
    if (this.tipStreamWs) {
      try {
        this.tipStreamWs.close();
      } catch {
        // Ignore close errors
      }
      this.tipStreamWs = null;
    }
  }

  private async refreshBlockhashCache(): Promise<void> {
    try {
      const info = await this.rpcManager.getLatestBlockhash("confirmed");
      this.cachedBlockhash = {
        blockhash: info.blockhash,
        lastValidBlockHeight: info.lastValidBlockHeight,
        fetchedAtMs: Date.now(),
      };
    } catch {
      // Keep previous cached blockhash if still fresh; hot path falls back to RPC if stale
    }
  }

  private async getFastBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    if (this.cachedBlockhash && Date.now() - this.cachedBlockhash.fetchedAtMs < 25_000) {
      return {
        blockhash: this.cachedBlockhash.blockhash,
        lastValidBlockHeight: this.cachedBlockhash.lastValidBlockHeight,
      };
    }
    const fresh = await this.rpcManager.getLatestBlockhash("confirmed");
    this.cachedBlockhash = {
      blockhash: fresh.blockhash,
      lastValidBlockHeight: fresh.lastValidBlockHeight,
      fetchedAtMs: Date.now(),
    };
    return fresh;
  }

  private async prewarmAllowedAtas(): Promise<void> {
    const owner = this.getActiveSignerPubkey();
    const mints = Object.values(ALLOWED_TOKENS).map((t) => new PublicKey(t.mint));
    const atas = mints.map((m) => getAssociatedTokenAddressSync(m, owner));
    try {
      const infos = await this.rpcManager.withReadConnection("prewarmAtas", (conn) =>
        conn.getMultipleAccountsInfo(atas, "confirmed")
      );
      let found = 0;
      infos.forEach((info, idx) => {
        if (info) {
          this.existingAtaCache.add(atas[idx].toBase58());
          found += 1;
        }
      });
      console.log(`[Boot] Pre-warmed ATA cache: ${found}/${atas.length} allowlisted ATAs exist.`);
    } catch {
      // Non-fatal; ensureAtaExistsIfNeeded will check on demand
    }
  }

  private async seedJitoTipFloor(): Promise<void> {
    try {
      const res = await fetch("https://bundles.jito.wtf/api/v1/bundles/tip_floor");
      if (!res.ok) return;
      const payload = (await res.json()) as JitoTipFloorSample[];
      const p50Sol = payload?.[0]?.landed_tips_50th_percentile;
      if (typeof p50Sol === "number" && Number.isFinite(p50Sol) && p50Sol > 0) {
        this.latestJitoP50Lamports = Math.max(1, Math.ceil(p50Sol * 1e9));
        console.log(`[Jito] Initial 50th-percentile tip floor: ${this.latestJitoP50Lamports} lamports`);
      }
    } catch {
      // Non-fatal; WebSocket stream or MIN_JITO_TIP_LAMPORTS will provide floor
    }
  }

  private connectJitoTipStream(): void {
    if (this.tipStreamStopped) return;
    try {
      const ws = new WebSocket(this.config.jitoTipStreamUrl);
      this.tipStreamWs = ws;

      ws.addEventListener("open", () => {
        this.tipStreamConnected = true;
        this.tipStreamDisconnectedSinceMs = 0;
        console.log(`[Jito] Connected to tip_stream (${this.config.jitoTipStreamUrl})`);
      });

      ws.addEventListener("message", (event) => {
        try {
          const raw = typeof event.data === "string" ? event.data : String(event.data);
          const parsed = JSON.parse(raw) as JitoTipFloorSample | JitoTipFloorSample[];
          const sample = Array.isArray(parsed) ? parsed[0] : parsed;
          const p50Sol = sample?.landed_tips_50th_percentile;
          if (typeof p50Sol === "number" && Number.isFinite(p50Sol) && p50Sol > 0) {
            this.latestJitoP50Lamports = Math.max(1, Math.ceil(p50Sol * 1e9));
          }
        } catch {
          // Ignore malformed frame
        }
      });

      ws.addEventListener("close", () => {
        this.tipStreamConnected = false;
        if (this.tipStreamDisconnectedSinceMs === 0) {
          this.tipStreamDisconnectedSinceMs = Date.now();
        }
        this.tipStreamWs = null;
        if (!this.tipStreamStopped) {
          setTimeout(() => this.connectJitoTipStream(), 5000);
        }
      });

      ws.addEventListener("error", () => {
        // Error is followed by close event which handles reconnect
      });
    } catch {
      if (!this.tipStreamStopped) {
        setTimeout(() => this.connectJitoTipStream(), 5000);
      }
    }
  }

  /**
   * Fetches recent prioritization fees (cached 15s) so priority fee is accounted
   * separately from Jito tips and adapts to current slot congestion.
   */
  public async getDynamicPriorityFeeMicroLamports(): Promise<number> {
    const now = Date.now();
    if (
      this.cachedDynamicPriorityFeeMicroLamports !== null &&
      now - this.dynamicPriorityFeeFetchedAt < 15_000
    ) {
      return this.cachedDynamicPriorityFeeMicroLamports;
    }

    try {
      const fees = await this.rpcManager.withReadConnection("recentPriorityFees", (conn) =>
        conn.getRecentPrioritizationFees()
      );
      const nonZero = fees
        .map((f) => f.prioritizationFee)
        .filter((v) => Number.isFinite(v) && v > 0)
        .sort((a, b) => a - b);
      if (nonZero.length > 0) {
        const p75 = nonZero[Math.min(nonZero.length - 1, Math.floor(nonZero.length * 0.75))];
        const bounded = Math.min(200_000, Math.max(this.config.priorityFeeMicroLamports, p75));
        this.cachedDynamicPriorityFeeMicroLamports = bounded;
        this.dynamicPriorityFeeFetchedAt = now;
        return bounded;
      }
    } catch {
      // Fallback to configured priorityFeeMicroLamports
    }

    this.cachedDynamicPriorityFeeMicroLamports = this.config.priorityFeeMicroLamports;
    this.dynamicPriorityFeeFetchedAt = now;
    return this.config.priorityFeeMicroLamports;
  }

  /**
   * Profit-Retaining Dynamic Jito Bidding (T_max = G - C - M):
   * - G = estimated gross proceeds, C = non-tip costs, M = MIN_PROFIT_USD
   * - T_max = max(0, G - C - M), bounded by MAX_JITO_TIP_USD and wallet SOL reserve guard.
   * - Bids low (1.05x P50 floor) on uncontested niche markets; scales up within T_max when
   *   competitor history exists, and skips if required competitive tip exceeds T_max.
   */
  public computeJitoTipLamports(
    netProfitBeforeTipUsd: number,
    solUsd: number,
    profitFunded = true,
    options?: { isNicheMarket?: boolean; protocol?: "Kamino" | "JupiterLend" }
  ): number | null {
    if (netProfitBeforeTipUsd <= 0 || solUsd <= 0) return null;
    const isNiche = options?.isNicheMarket ?? false;

    // T_max = max(0, G - C - M), capped by MAX_JITO_TIP_USD for $10 bankroll protection
    const tMaxUsd = computeProfitRetainingMaxTipUsd({
      grossProceedsUsd: netProfitBeforeTipUsd,
      nonTipCostsUsd: 0, // netProfitBeforeTipUsd is already G - C
      minRetainedProfitUsd: this.config.minProfitUsd,
      maxSingleTipUsd: this.config.maxJitoTipUsd,
    });
    if (tMaxUsd <= 0) return null;

    const tMaxLamports = Math.floor((tMaxUsd / solUsd) * 1e9);

    // Wallet SOL reserve guard: never spend below MIN_WALLET_SOL_RESERVE on Jito tips
    const availableReserveSol = Math.max(0, this.latestSolBalance - this.config.minWalletSolReserve);
    const reserveCapLamports = this.config.dryRun
      ? tMaxLamports
      : Math.floor(availableReserveSol * 1e9);

    const effectiveMaxCap = profitFunded
      ? Math.min(tMaxLamports, reserveCapLamports > 0 ? Math.max(tMaxLamports, reserveCapLamports) : tMaxLamports)
      : Math.min(tMaxLamports, this.config.maxJitoTipLamports, reserveCapLamports);

    if (effectiveMaxCap < MIN_JITO_TIP_LAMPORTS) {
      return null;
    }

    // Compare Jito tip floor & observed competition against T_max
    const recommendedBps = this.tipTracker.getRecommendedTipBps(netProfitBeforeTipUsd);
    const competitorMatchedLamports =
      recommendedBps !== null
        ? Math.ceil(((netProfitBeforeTipUsd * (recommendedBps / 10_000)) / solUsd) * 1e9)
        : 0;

    // Skip opportunity if observed competitive tip exceeds T_max
    if (competitorMatchedLamports > effectiveMaxCap) {
      return null;
    }

    const baseFloorMultiplier = isNiche && competitorMatchedLamports === 0 ? 1.05 : 1.15;
    const p50WithMultiplier = Math.ceil(this.latestJitoP50Lamports * baseFloorMultiplier);
    if (p50WithMultiplier > effectiveMaxCap) {
      return null;
    }

    const desiredBid = Math.max(MIN_JITO_TIP_LAMPORTS, p50WithMultiplier, competitorMatchedLamports);
    return Math.min(desiredBid, effectiveMaxCap);
  }

  private appendDontFrontAccount(ix: TransactionInstruction): TransactionInstruction {
    const alreadyPresent = ix.keys.some((k) => k.pubkey.equals(JITO_DONT_FRONT_PUBKEY));
    if (alreadyPresent) return ix;
    return new TransactionInstruction({
      programId: ix.programId,
      keys: [
        ...ix.keys,
        {
          pubkey: JITO_DONT_FRONT_PUBKEY,
          isSigner: false,
          isWritable: false,
        },
      ],
      data: ix.data,
    });
  }

  private getActiveSignerPubkey(): PublicKey {
    return this.config.dryRun ? this.config.simulationPublicKey : this.config.wallet.publicKey;
  }

  private async getKitSigner(): Promise<KitTransactionSigner> {
    if (!this.kitSignerPromise) {
      if (this.config.dryRun && this.config.isEphemeralDryRunWallet) {
        this.kitSignerPromise = Promise.resolve(
          createNoopSigner(kitAddress(this.getActiveSignerPubkey().toBase58()))
        );
      } else {
        this.kitSignerPromise = createKeyPairSignerFromBytes(this.config.wallet.secretKey);
      }
    }
    return this.kitSignerPromise;
  }

  /**
   * Automated Total Equity Kill-Switch (SOL_USD + USDC_BALANCE):
   * Halts immediately if net wallet equity drops by >= MAX_EQUITY_LOSS_USD (default $0.15).
   */
  public async enforceKillSwitch(contextLabel: string): Promise<number> {
    if (this.config.isEphemeralDryRunWallet || this.config.dryRun) {
      return this.startingSolBalance;
    }

    let currentSol = this.latestSolBalance;
    try {
      currentSol = await this.rpcManager.getWalletSolBalance(this.config.wallet.publicKey);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[KillSwitch] SOL balance check failed, reusing cached balance (${currentSol.toFixed(6)} SOL): ${msg}`
      );
    }

    let usdcBal = this.latestUsdcBalance;
    try {
      const usdcRes = await this.rpcManager.withReadConnection("killSwitchUsdc", (conn) =>
        conn.getTokenAccountBalance(
          getAssociatedTokenAddressSync(USDC_MINT, this.config.wallet.publicKey),
          "confirmed"
        )
      );
      usdcBal = usdcRes.value.uiAmount ?? 0;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/could not find account/i.test(msg)) {
        usdcBal = 0;
      } else {
        usdcBal = this.latestUsdcBalance;
        console.warn(
          `[KillSwitch] USDC balance check failed, reusing cached balance ($${usdcBal.toFixed(4)}): ${msg}`
        );
      }
    }

    this.latestSolBalance = currentSol;
    this.latestUsdcBalance = usdcBal;

    const currentEquityUsd = currentSol * this.startingSolPriceUsd + usdcBal;
    this.latestEquityUsd = currentEquityUsd;
    const lossUsd = this.startingEquityUsd - currentEquityUsd;

    if (lossUsd >= this.config.maxEquityLossUsd) {
      await this.notifier.notifyKillSwitch({
        startingEquityUsd: this.startingEquityUsd,
        currentEquityUsd,
        lossUsd,
        thresholdUsd: this.config.maxEquityLossUsd,
        startingSol: this.startingSolBalance,
        currentSol,
        startingUsdc: this.startingUsdcBalance,
        currentUsdc: usdcBal,
        reason: `Total equity drop exceeded threshold during ${contextLabel}`,
      });
      throw new Error(
        `KILL_SWITCH_TRIGGERED: Total equity dropped by $${lossUsd.toFixed(4)} (limit $${this.config.maxEquityLossUsd.toFixed(2)})`
      );
    }

    if (lossUsd >= this.config.maxEquityLossUsd * 0.75) {
      this.onKillSwitchNearCb?.({
        startingEquityUsd: this.startingEquityUsd,
        currentEquityUsd,
        lossUsd,
        thresholdUsd: this.config.maxEquityLossUsd,
      });
    }

    return currentSol;
  }

  private recordJupiterSuccess(): void {
    const hadOutage = this.jupiterSwapConsecutiveErrors >= 3;
    this.jupiterSwapConsecutiveErrors = 0;
    this.jupiterSwapLastOkAtMs = Date.now();
    this.jupiterSwapLastError = null;
    if (hadOutage) {
      this.onHealthEventCb?.({
        serviceKey: "jup-swap",
        serviceName: "Jupiter Swap API",
        kind: "recovered",
        detail: "Jupiter Swap API quote/swap-instructions recovered.",
      });
    }
  }

  private recordJupiterFailure(errMsg: string): void {
    this.jupiterSwapConsecutiveErrors += 1;
    this.jupiterSwapLastError = errMsg.slice(0, 180);
    if (this.jupiterSwapConsecutiveErrors >= 3) {
      this.onHealthEventCb?.({
        serviceKey: "jup-swap",
        serviceName: "Jupiter Swap API",
        kind: "error",
        detail: `Jupiter Swap API failed ${this.jupiterSwapConsecutiveErrors} consecutive times: ${this.jupiterSwapLastError}`,
      });
    }
  }

  public async probeJupiterSwapApi(): Promise<{
    ok: boolean;
    latencyMs: number;
    solUsd?: number;
    error?: string;
  }> {
    const startedAt = Date.now();
    try {
      const params = new URLSearchParams({
        inputMint: WSOL_MINT.toBase58(),
        outputMint: USDC_MINT.toBase58(),
        amount: "1000000000",
        slippageBps: "50",
      });
      const headers: Record<string, string> = {};
      if (this.config.jupiterApiKey) {
        headers["x-api-key"] = this.config.jupiterApiKey;
      }
      const res = await fetch(`${this.config.jupiterSwapApiUrl}/quote?${params.toString()}`, {
        headers,
      });
      if (!res.ok) {
        const msg = `HTTP ${res.status} ${res.statusText}`;
        this.recordJupiterFailure(msg);
        return { ok: false, latencyMs: Date.now() - startedAt, error: msg };
      }
      const quote = (await res.json()) as JupiterQuoteResponse;
      const price = Number(quote.outAmount) / 1e6;
      if (Number.isFinite(price) && price > 1) {
        this.solPriceUsd = price;
        this.solPriceFetchedAt = Date.now();
      }
      this.recordJupiterSuccess();
      return { ok: true, latencyMs: Date.now() - startedAt, solUsd: this.solPriceUsd };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.recordJupiterFailure(msg);
      return { ok: false, latencyMs: Date.now() - startedAt, error: msg };
    }
  }

  public async refreshWalletBalances(force = false): Promise<{ sol: number; usdc: number }> {
    const now = Date.now();
    if (!force && now - this.lastWalletBalanceRefreshAt < 10_000) {
      return { sol: this.latestSolBalance, usdc: this.latestUsdcBalance };
    }

    if (this.config.isEphemeralDryRunWallet) {
      this.lastWalletBalanceRefreshAt = now;
      return { sol: this.latestSolBalance, usdc: this.latestUsdcBalance };
    }

    const targetPubkey = this.getActiveSignerPubkey();
    try {
      const sol = await this.rpcManager.getWalletSolBalance(targetPubkey);
      this.latestSolBalance = sol;
    } catch {
      // Keep last known SOL balance
    }

    try {
      const usdcAta = getAssociatedTokenAddressSync(USDC_MINT, targetPubkey);
      const tokenBal = await this.rpcManager.withReadConnection("walletUsdcBalance", (conn) =>
        conn.getTokenAccountBalance(usdcAta, "confirmed").catch(() => null)
      );
      this.latestUsdcBalance = tokenBal?.value?.uiAmount ?? 0;
    } catch {
      // Keep last known USDC balance
    }

    this.lastWalletBalanceRefreshAt = Date.now();
    return { sol: this.latestSolBalance, usdc: this.latestUsdcBalance };
  }

  public getStatsSnapshot() {
    const lossSol = Math.max(0, this.startingSolBalance - this.latestSolBalance);
    const refSolPrice =
      this.startingSolPriceUsd > 0 ? this.startingSolPriceUsd : this.solPriceUsd;
    const currentEquityUsd =
      this.latestEquityUsd > 0
        ? this.latestEquityUsd
        : this.latestSolBalance * refSolPrice + this.latestUsdcBalance;
    const startingEquityUsd =
      this.startingEquityUsd > 0
        ? this.startingEquityUsd
        : this.startingSolBalance * refSolPrice + this.startingUsdcBalance;
    const equityLossUsd = Math.max(0, startingEquityUsd - currentEquityUsd);

    return {
      startingSolBalance: this.startingSolBalance,
      latestSolBalance: this.latestSolBalance,
      latestUsdcBalance: this.latestUsdcBalance,
      startingEquityUsd,
      latestEquityUsd: currentEquityUsd,
      equityLossUsd,
      maxEquityLossUsd: this.config.maxEquityLossUsd,
      equityHeadroomUsd: Math.max(0, this.config.maxEquityLossUsd - equityLossUsd),
      lossSol,
      killSwitchMaxLossSol: this.config.killSwitchMaxLossSol,
      killSwitchHeadroomSol: Math.max(0, this.config.killSwitchMaxLossSol - lossSol),
      simulatedWins: this.simulatedWins,
      liveWins: this.liveWins,
      netSimulatedProfitUsd: this.netSimulatedProfitUsd,
      netRealProfitUsd: this.netRealProfitUsd,
      totalUsdcSwept: this.totalUsdcSwept,
      latestJitoP50Lamports: this.latestJitoP50Lamports,
      tipTrackerSamples: this.tipTracker.getSampleCount(),
      tipTrackerRecommendedBps: this.tipTracker.getRecommendedTipBps(10),
      solPriceUsd: this.solPriceUsd,
      paperStats: {
        ...this.paperStats,
        virtualCurrentBalanceUsd:
          this.paperStats.virtualStartingBalanceUsd + this.paperStats.honestPaperProfitUsd,
        realisticLiveLowUsd: this.paperStats.honestPaperProfitUsd * 0.25,
        realisticLiveHighUsd: this.paperStats.honestPaperProfitUsd * 0.4,
      },
    };
  }

  public getHealthSnapshot() {
    const now = Date.now();
    const jupiterStatus: "OK" | "DEGRADED" | "DOWN" =
      this.jupiterSwapConsecutiveErrors >= 3
        ? "DOWN"
        : this.jupiterSwapConsecutiveErrors > 0
          ? "DEGRADED"
          : "OK";
    return {
      jitoTipStreamConnected: this.tipStreamConnected,
      jitoTipStreamDisconnectedForMs:
        this.tipStreamConnected || this.tipStreamStopped || this.tipStreamDisconnectedSinceMs === 0
          ? 0
          : Math.max(0, now - this.tipStreamDisconnectedSinceMs),
      jupiterSwapStatus: jupiterStatus,
      jupiterSwapConsecutiveErrors: this.jupiterSwapConsecutiveErrors,
      jupiterSwapLastError: this.jupiterSwapLastError,
      jupiterSwapLastOkAtMs: this.jupiterSwapLastOkAtMs,
    };
  }

  public async refreshSolUsdPrice(): Promise<number> {
    const now = Date.now();
    if (now - this.solPriceFetchedAt < 60_000) {
      return this.solPriceUsd;
    }

    try {
      const params = new URLSearchParams({
        inputMint: WSOL_MINT.toBase58(),
        outputMint: USDC_MINT.toBase58(),
        amount: "1000000000", // 1 SOL
        slippageBps: "50",
      });
      const headers: Record<string, string> = {};
      if (this.config.jupiterApiKey) {
        headers["x-api-key"] = this.config.jupiterApiKey;
      }
      const res = await fetch(`${this.config.jupiterSwapApiUrl}/quote?${params.toString()}`, {
        headers,
      });
      if (res.ok) {
        const quote = (await res.json()) as JupiterQuoteResponse;
        const price = Number(quote.outAmount) / 1e6;
        if (Number.isFinite(price) && price > 1) {
          this.solPriceUsd = price;
          this.solPriceFetchedAt = now;
        }
        this.recordJupiterSuccess();
      } else {
        this.recordJupiterFailure(`Quote HTTP ${res.status}`);
      }
    } catch (err) {
      this.recordJupiterFailure(err instanceof Error ? err.message : String(err));
    }
    return this.solPriceUsd;
  }

  public async tryExecute(candidate: LiquidationCandidate): Promise<boolean> {
    if (candidate.status !== "LIQUIDATABLE") return false;
    if (this.inFlightTargets.has(candidate.targetId)) return false;

    const now = Date.now();
    // Capital protection: pause execution if candidate data is stale
    if (now - candidate.detectedAtMs > this.config.maxDataStaleMs) {
      if (this.config.dryRun) {
        this.paperStats.failureHistogram["stale_candidate_skipped"] =
          (this.paperStats.failureHistogram["stale_candidate_skipped"] ?? 0) + 1;
        this.savePaperStatsAsync();
      }
      return false;
    }

    const grossTheoreticalBonusUsd = candidate.expectedCollateralUsd - candidate.repayUsd;
    if (grossTheoreticalBonusUsd < this.config.minProfitUsd) {
      return false;
    }

    // 1) Centralized P_net local pre-check BEFORE recentlyAttempted.set and trackUniqueTargetAndStaleness
    const dynamicPriorityMicroLamports = await this.getDynamicPriorityFeeMicroLamports();
    const estCu = candidate.protocol === "JupiterLend" ? 500_000 : 700_000;
    const estBaseTxFeeUsd = (BASE_TX_FEE_LAMPORTS / 1e9) * this.solPriceUsd;
    const estPriorityFeeUsd =
      (((estCu * dynamicPriorityMicroLamports) / 1_000_000) / 1e9) * this.solPriceUsd;
    const estTipLamports = Math.max(
      MIN_JITO_TIP_LAMPORTS,
      Math.ceil(this.latestJitoP50Lamports * 1.15)
    );
    const estTipUsd = (estTipLamports / 1e9) * this.solPriceUsd;
    const sameMintPre = candidate.debtMint === candidate.collateralMint;
    const preCheckPNet = calculateNetProfitBreakdown({
      grossProceedsUsd: grossTheoreticalBonusUsd,
      protocolLiquidationFeeUsd:
        (grossTheoreticalBonusUsd * (candidate.protocolLiquidationFeePct ?? 0)) / 100,
      flashLoanFeeUsd: 0,
      dexSwapFeeUsd: sameMintPre ? 0 : candidate.expectedCollateralUsd * 0.0005,
      slippageUsd: sameMintPre ? 0 : candidate.expectedCollateralUsd * 0.001,
      baseTxFeeUsd: estBaseTxFeeUsd,
      priorityFeeUsd: estPriorityFeeUsd,
      jitoTipUsd: estTipUsd,
    });
    const estNetPreCheckUsd = preCheckPNet.netProfitUsd;
    if (estNetPreCheckUsd < this.config.minProfitUsd) {
      if (this.config.dryRun) {
        this.paperStats.failureHistogram["local_precheck_below_min"] =
          (this.paperStats.failureHistogram["local_precheck_below_min"] ?? 0) + 1;
        this.savePaperStatsAsync();
      }
      return true;
    }

    const currentLtv = candidate.protocol === "Kamino" ? candidate.kaminoLtv : undefined;
    const existingTiming = this.paperStats.targetTimings[candidate.targetId];
    if (existingTiming && existingTiming.backoffUntilMs > now) {
      const ltvRose =
        currentLtv !== undefined &&
        existingTiming.lastFailureLtv !== undefined &&
        currentLtv - existingTiming.lastFailureLtv >= 0.005;
      const netRose =
        existingTiming.lastFailureNetUsd !== undefined &&
        estNetPreCheckUsd - existingTiming.lastFailureNetUsd >= 0.25;
      if (ltvRose || netRose) {
        existingTiming.backoffUntilMs = 0;
        existingTiming.backoffUntilIso = undefined;
        existingTiming.consecutiveSameFailures = 0;
      } else {
        return false;
      }
    }

    const lastAttempt = this.recentlyAttempted.get(candidate.targetId) ?? 0;
    // 60s cooldown so skipped/unprofitable targets don't spam RPC calls every 3s
    if (now - lastAttempt < 60_000) return false;
    this.recentlyAttempted.set(candidate.targetId, now);
    this.inFlightTargets.add(candidate.targetId);

    const marketKey = this.getMarketBreakdownKey(candidate);
    if (this.config.dryRun) {
      this.paperStats.totalSimulatedOpportunities += 1;
      this.trackUniqueTargetAndStaleness(candidate.targetId, marketKey, now);
    }

    // Hot path: skip blocking pre-trade kill-switch RPCs (enforced on 3s heartbeat + post-trade)
    const solUsd = await this.refreshSolUsdPrice();

    try {
      // Single-Pass Atomic Assembly using cached protocol CU (eliminates Pass 2 latency)
      const cuCacheKey = `${candidate.protocol}:${marketKey}`;
      const defaultCu = candidate.protocol === "JupiterLend" ? 500_000 : 700_000;
      const targetCuLimit = Math.min(
        this.config.computeUnitLimit,
        this.protocolCuCache.get(cuCacheKey) ?? defaultCu
      );

      const built = await this.assembleAtomicTransaction(
        candidate,
        solUsd,
        targetCuLimit
      );
      if (!built) {
        if (this.config.dryRun) {
          if (this.lastAssemblySkipReason === "over_1232") {
            this.paperStats.skippedOver1232Bytes += 1;
          } else {
            this.paperStats.skippedUnprofitableOrReverted += 1;
          }
          this.recordTargetFailure(
            candidate.targetId,
            this.lastAssemblySkipReason,
            now,
            currentLtv,
            estNetPreCheckUsd
          );
        }
        return true;
      }

      // Single Mandatory Pre-Flight Simulation (returns unitsConsumed + context slot)
      const simRes = await this.rpcManager.simulateTransactionWithSlot(built.tx);
      const sim = simRes.value;
      if (sim.err) {
        const logsTail = (sim.logs ?? []).slice(-6).join(" | ");
        this.logScannerMismatchIfNeeded(candidate, logsTail, now);
        console.warn(
          `[Executor] Simulation reverted for ${candidate.targetId}: ${JSON.stringify(sim.err)} | logs: ${logsTail}`
        );
        if (this.config.dryRun) {
          this.paperStats.skippedUnprofitableOrReverted += 1;
          this.recordTargetFailure(
            candidate.targetId,
            this.extractSimRevertReason(sim.logs, sim.err),
            now,
            currentLtv,
            estNetPreCheckUsd
          );
        }
        return true;
      }

      const rawUnitsConsumed = sim.unitsConsumed ?? targetCuLimit;
      const learnedCuLimit = Math.min(
        1_400_000,
        Math.max(150_000, Math.ceil(rawUnitsConsumed * CU_TIGHTEN_MULTIPLIER))
      );
      this.protocolCuCache.set(cuCacheKey, learnedCuLimit);

      // Compute exact gas + dynamic priority fee & verify P_net after CU + profit-retaining Jito tip
      const baseFeeUsd = (BASE_TX_FEE_LAMPORTS / 1e9) * solUsd;
      const priorityFeeLamports = Math.ceil(
        (targetCuLimit * dynamicPriorityMicroLamports) / 1_000_000
      );
      const priorityFeeUsd = (priorityFeeLamports / 1e9) * solUsd;
      const estimatedFeeUsd = baseFeeUsd + priorityFeeUsd;
      const netProfitAfterTipUsd = built.netProfitAfterTipBeforeGasUsd - estimatedFeeUsd;
      const tipUsd = (built.tipLamports / 1e9) * solUsd;
      const profitable = netProfitAfterTipUsd >= this.config.minProfitUsd;

      if (!profitable) {
        if (this.config.dryRun) {
          this.paperStats.skippedUnprofitableOrReverted += 1;
          this.recordTargetFailure(
            candidate.targetId,
            "bonus_below_min_profit",
            now,
            currentLtv,
            estNetPreCheckUsd
          );
        }
        await this.notifier.notifySimulation({
          protocol: candidate.protocol,
          targetId: candidate.targetId,
          collateralSymbol: candidate.collateralSymbol,
          debtSymbol: candidate.debtSymbol,
          repayUsd: candidate.repayUsd,
          expectedNetProfitUsd: netProfitAfterTipUsd,
          unitsConsumed: rawUnitsConsumed,
          wouldBroadcast: false,
          reason: `net after tip $${netProfitAfterTipUsd.toFixed(4)} < min $${this.config.minProfitUsd.toFixed(2)}`,
        });
        return true;
      }

      if (this.config.dryRun) {
        const readySlot = simRes.slot;
        const detectedSlot =
          candidate.protocol === "Kamino" ? Number(candidate.currentSlot) : readySlot;
        const targetAccount =
          candidate.protocol === "Kamino"
            ? new PublicKey(candidate.obligation.obligationAddress)
            : candidate.vaultStatePubkey;

        this.paperStats.passingSimulations += 1;
        this.paperStats.rawPassingSims += 1;
        this.paperStats.grossSimulatedProfitUsd += netProfitAfterTipUsd + tipUsd + estimatedFeeUsd;
        this.paperStats.virtualJitoTipsPaidUsd += tipUsd;
        this.paperStats.virtualFeesPaidUsd += estimatedFeeUsd;
        this.paperStats.netPaperProfitUsd += netProfitAfterTipUsd;
        this.paperStats.lastExecutionRecord = {
          targetId: candidate.targetId,
          status: "WIN",
          grossProceedsUsd: netProfitAfterTipUsd + tipUsd + estimatedFeeUsd,
          nonTipCostsUsd: estimatedFeeUsd,
          jitoTipUsd: tipUsd,
          netProfitUsd: netProfitAfterTipUsd,
          detectedSlot,
          submittedSlot: readySlot,
          slotLag: Math.max(0, readySlot - detectedSlot),
          timestamp: new Date().toISOString(),
        };
        this.savePaperStats();

        console.log(
          `[Executor] PAPER SIM PASSED #${this.paperStats.rawPassingSims} (${candidate.targetId}): +$${netProfitAfterTipUsd.toFixed(4)} net | detectedSlot=${detectedSlot} readySlot=${readySlot} CU=${targetCuLimit} (used ${rawUnitsConsumed}) | Verifying race in 4s...`
        );

        if (!this.firstProfitableSimAlertSent) {
          this.firstProfitableSimAlertSent = true;
          await this.notifier.send("SIMULATION", "First Profitable Simulation Passed", [
            `Target: ${candidate.targetId}`,
            `Repay: $${candidate.repayUsd.toFixed(2)}`,
            `Net Profit: $${netProfitAfterTipUsd.toFixed(4)}`,
          ]);
        }

        this.scheduleHonestPaperVerification({
          protocol: candidate.protocol,
          marketKey,
          targetId: candidate.targetId,
          targetAccount,
          collateralSymbol: candidate.collateralSymbol,
          debtSymbol: candidate.debtSymbol,
          netProfitUsd: netProfitAfterTipUsd,
          estimatedProfitUsd: netProfitAfterTipUsd + tipUsd,
          solPriceUsd: solUsd,
          ourTipLamports: built.tipLamports,
          detectedSlot,
          readySlot,
        });
        return true;
      }

      // Small-bankroll guard: never broadcast unless the wallet can pay base fee,
      // priority fee and one ATA rent deposit. A bundle that does not land costs $0.
      const minAttemptLamports =
        BASE_TX_FEE_LAMPORTS + priorityFeeLamports + 2_039_280;
      if (!this.config.dryRun && this.latestSolBalance * 1e9 < minAttemptLamports) {
        console.warn(
          `[Guard] SOL ${this.latestSolBalance.toFixed(6)} is below the live attempt floor (~${(minAttemptLamports / 1e9).toFixed(6)} SOL). Holding: no bundle sent, $0 spent.`
        );
        return true;
      }

      // Strict Jito-Only Live Execution (single-tx bundle, never falls back to RPC sendTransaction)
      // Fire Jito bundle immediately before sending Telegram notification to save HTTP round-trip latency
      const preBalanceSol = this.latestSolBalance;
      const signature = await this.sendViaJitoBundle(built.tx, built.blockhashInfo, built.tipLamports);

      void this.notifier.notifySimulation({
        protocol: candidate.protocol,
        targetId: candidate.targetId,
        collateralSymbol: candidate.collateralSymbol,
        debtSymbol: candidate.debtSymbol,
        repayUsd: candidate.repayUsd,
        expectedNetProfitUsd: netProfitAfterTipUsd,
        unitsConsumed: rawUnitsConsumed,
        wouldBroadcast: true,
        reason: `1-pass CU=${targetCuLimit} (used ${rawUnitsConsumed}) | profit-funded tip ${built.tipLamports} lamports ($${tipUsd.toFixed(4)})`,
      });

      if (!signature) {
        console.log(
          `[Jito] Bundle for ${candidate.targetId} did not land in slot window ($0 gas & $0 tip spent).`
        );
        this.paperStats.droppedBundlesCount += 1;
        this.savePaperStatsAsync();
        const targetAccount =
          candidate.protocol === "Kamino"
            ? new PublicKey(candidate.obligation.obligationAddress)
            : candidate.vaultStatePubkey;
        this.tipTracker.recordMissedRaceAsync({
          protocol: candidate.protocol,
          targetId: candidate.targetId,
          targetAccount,
          estimatedProfitUsd: netProfitAfterTipUsd + tipUsd,
          solPriceUsd: solUsd,
          ourTipLamports: built.tipLamports,
        });
        return true;
      }

      const postBalanceSol = await this.enforceKillSwitch(`post-jito-bundle (${signature})`);
      this.liveWins += 1;
      this.netRealProfitUsd += netProfitAfterTipUsd;

      await this.notifier.notifyLiveWin({
        protocol: candidate.protocol,
        targetId: candidate.targetId,
        signature,
        collateralSymbol: candidate.collateralSymbol,
        debtSymbol: candidate.debtSymbol,
        repayUsd: candidate.repayUsd,
        estimatedNetProfitUsd: netProfitAfterTipUsd,
        actualSolDelta: postBalanceSol - preBalanceSol,
      });

      // Auto-sweep excess USDC profits above AUTO_SWEEP_THRESHOLD_USDC to MAIN_PHANTOM_PUBKEY
      await this.sweepExcessUsdcIfNeeded();
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith("KILL_SWITCH_TRIGGERED")) {
        throw err;
      }
      if (this.config.dryRun) {
        const errReason = /429|too many requests/i.test(message)
          ? "rpc_429"
          : `error:${message.slice(0, 60)}`;
        this.recordTargetFailure(
          candidate.targetId,
          errReason,
          now,
          currentLtv,
          estNetPreCheckUsd
        );
      }
      console.error(`[Executor] Error handling ${candidate.targetId}: ${message}`);
      await this.enforceKillSwitch(`error-recovery (${candidate.targetId})`);
      return true;
    } finally {
      this.inFlightTargets.delete(candidate.targetId);
    }
  }

  private trackUniqueTargetAndStaleness(
    targetId: string,
    marketKey: string,
    now: number
  ): void {
    const marketBucket = this.ensureMarketStats(marketKey);
    const existing = this.paperStats.targetTimings[targetId];
    if (!existing) {
      this.paperStats.targetTimings[targetId] = {
        marketKey,
        firstSeenAtMs: now,
        lastSeenAtMs: now,
        firstSeenAtIso: new Date(now).toISOString(),
        lastSeenAtIso: new Date(now).toISOString(),
        ageSeconds: 0,
        stale: false,
        countedInDenominator: true,
        consecutiveSameFailures: 0,
        backoffUntilMs: 0,
      };
      this.paperStats.totalLiquidatableSeen += 1;
      marketBucket.totalLiquidatableSeen += 1;
      this.savePaperStats();
      return;
    }

    existing.lastSeenAtMs = now;
    existing.lastSeenAtIso = new Date(now).toISOString();
    existing.ageSeconds = Math.max(0, Math.round((now - existing.firstSeenAtMs) / 1000));

    // Any target still liquidatable after 60s is stale (dust/bad debt/protocol mismatch),
    // not a real liquidation opportunity — keep it out of the win-rate denominator.
    if (!existing.won && now - existing.firstSeenAtMs > 60_000) {
      if (!existing.stale) {
        existing.stale = true;
        this.paperStats.staleTargetsIgnored += 1;
      }
      if (existing.countedInDenominator) {
        existing.countedInDenominator = false;
        this.paperStats.totalLiquidatableSeen = Math.max(
          0,
          this.paperStats.totalLiquidatableSeen - 1
        );
        marketBucket.totalLiquidatableSeen = Math.max(
          0,
          marketBucket.totalLiquidatableSeen - 1
        );
      }
    }
    this.savePaperStats();
  }

  private recordTargetFailure(
    targetId: string,
    reason: string,
    now: number,
    currentLtv?: number,
    currentNetUsd?: number
  ): void {
    this.paperStats.failureHistogram[reason] =
      (this.paperStats.failureHistogram[reason] ?? 0) + 1;

    const timing = this.paperStats.targetTimings[targetId];
    if (timing) {
      if (currentLtv !== undefined) timing.lastFailureLtv = currentLtv;
      if (currentNetUsd !== undefined) timing.lastFailureNetUsd = currentNetUsd;
      if (timing.lastFailureReason === reason) {
        timing.consecutiveSameFailures += 1;
      } else {
        timing.lastFailureReason = reason;
        timing.consecutiveSameFailures = 1;
      }

      if (timing.consecutiveSameFailures >= 3) {
        const exponent = timing.consecutiveSameFailures - 3;
        const backoffMs = Math.min(24 * 60 * 60_000, 30 * 60_000 * Math.pow(2, exponent));
        timing.backoffUntilMs = now + backoffMs;
        timing.backoffUntilIso = new Date(timing.backoffUntilMs).toISOString();
        console.log(
          `[Executor] Backing off ${targetId} for ${Math.round(backoffMs / 60_000)}m after ${timing.consecutiveSameFailures} consecutive "${reason}" failures.`
        );
      }
    }

    this.savePaperStats();
  }

  private logScannerMismatchIfNeeded(
    candidate: LiquidationCandidate,
    logsTail: string,
    now: number
  ): void {
    if (candidate.protocol !== "Kamino" || !logsTail.includes("ObligationHealthy")) {
      return;
    }
    const lastLog = this.lastMismatchLogAt.get(candidate.targetId) ?? 0;
    if (now - lastLog < 3_600_000) return;
    this.lastMismatchLogAt.set(candidate.targetId, now);
    console.warn(
      `SCANNER MISMATCH ${candidate.targetId} LTV=${(candidate.kaminoLtv ?? 0).toFixed(6)} unhealthyLTV=${(candidate.kaminoUnhealthyLtv ?? 0).toFixed(6)}`
    );
  }

  private extractSimRevertReason(logs: string[] | null | undefined, err: unknown): string {
    for (const line of logs ?? []) {
      const anchorMatch = line.match(/AnchorError occurred\. Error Code: ([^.]+)\./);
      if (anchorMatch) {
        return `sim_revert:${anchorMatch[1]}`;
      }
    }
    return `sim_revert:${JSON.stringify(err).slice(0, 60)}`;
  }

  private getMarketBreakdownKey(candidate: LiquidationCandidate): string {
    if (candidate.protocol === "JupiterLend") {
      return "Jupiter Lend";
    }
    const extraName = (candidate as unknown as { kaminoMarketName?: string }).kaminoMarketName;
    if (
      extraName &&
      candidate.kaminoMarketAddress !== KAMINO_DEFAULT_MAIN_MARKET &&
      candidate.kaminoMarketAddress !== KAMINO_JLP_MARKET
    ) {
      return extraName;
    }
    if (candidate.kaminoMarketAddress === KAMINO_DEFAULT_MAIN_MARKET) {
      return "Kamino Main";
    }
    if (candidate.kaminoMarketAddress === KAMINO_JLP_MARKET) {
      return "Kamino JLP";
    }
    if (candidate.kaminoMarketAddress === KAMINO_ALTCOINS_MARKET) {
      return "Kamino Altcoins";
    }
    return `Kamino (${candidate.kaminoMarketAddress.slice(0, 6)})`;
  }

  private ensureMarketStats(marketKey: string): MarketBreakdownStats {
    if (!this.paperStats.byMarket[marketKey]) {
      this.paperStats.byMarket[marketKey] = DEFAULT_MARKET_STATS();
    }
    return this.paperStats.byMarket[marketKey];
  }

  private isLiquidationTransaction(
    tx: NonNullable<
      Awaited<ReturnType<import("@solana/web3.js").Connection["getTransaction"]>>
    >
  ): boolean {
    const logs = tx.meta?.logMessages ?? [];
    for (const line of logs) {
      if (!line.startsWith("Program log: Instruction:")) continue;
      if (/liquidat/i.test(line)) {
        if (this.matchedLiquidationIxLogCount < 20) {
          this.matchedLiquidationIxLogCount += 1;
          const ixName = line.slice("Program log: Instruction:".length).trim();
          console.log(
            `[PaperMode] Matched liquidation instruction #${this.matchedLiquidationIxLogCount}: ${ixName}`
          );
        }
        return true;
      }
    }
    return false;
  }

  /**
   * Schedules a non-blocking 4-second (~10-slot) on-chain race check after a passing DRY_RUN
   * simulation to determine whether a faster bot already liquidated the target.
   */
  private scheduleHonestPaperVerification(params: {
    protocol: string;
    marketKey: string;
    targetId: string;
    targetAccount: PublicKey;
    collateralSymbol: string;
    debtSymbol: string;
    netProfitUsd: number;
    estimatedProfitUsd: number;
    solPriceUsd: number;
    ourTipLamports: number;
    detectedSlot: number;
    readySlot: number;
  }): void {
    void this.verifyHonestPaperRace(params).catch((err) => {
      console.warn(
        `[PaperMode] Race check failed for ${params.targetId}:`,
        err instanceof Error ? err.message : String(err)
      );
    });
  }

  private async verifyHonestPaperRace(params: {
    protocol: string;
    marketKey: string;
    targetId: string;
    targetAccount: PublicKey;
    collateralSymbol: string;
    debtSymbol: string;
    netProfitUsd: number;
    estimatedProfitUsd: number;
    solPriceUsd: number;
    ourTipLamports: number;
    detectedSlot: number;
    readySlot: number;
  }): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 4_000));

    const sigs = await this.rpcManager.withReadConnection("paperRaceCheck", (conn) =>
      conn.getSignaturesForAddress(params.targetAccount, { limit: 10 }, "confirmed")
    );

    const minRelevantSlot = Math.max(0, params.detectedSlot - 2);
    const relevantSigs = sigs
      .filter((s) => s.err === null && s.slot >= minRelevantSlot)
      .sort((a, b) => a.slot - b.slot);

    let competingLiq: {
      slot: number;
      signature: string;
      tx: NonNullable<
        Awaited<ReturnType<import("@solana/web3.js").Connection["getTransaction"]>>
      >;
    } | null = null;

    for (const sigInfo of relevantSigs) {
      if (sigInfo.slot > params.readySlot + 3) {
        break;
      }
      const tx = await this.rpcManager.withReadConnection("paperRaceTx", (conn) =>
        conn.getTransaction(sigInfo.signature, {
          maxSupportedTransactionVersion: 0,
          commitment: "confirmed",
        })
      );
      if (!tx || !tx.meta || tx.meta.err) continue;
      if (!this.isLiquidationTransaction(tx)) continue;
      competingLiq = { slot: sigInfo.slot, signature: sigInfo.signature, tx };
      break;
    }

    const marketBucket = this.ensureMarketStats(params.marketKey);

    if (competingLiq) {
      const winnerSlot = competingLiq.slot;
      const slotLag = Math.max(0, params.readySlot - winnerSlot);
      const prevMissed = this.paperStats.missedRaces;
      this.paperStats.missedRaces = prevMissed + 1;
      this.paperStats.droppedBundlesCount += 1;
      this.paperStats.avgSlotLag = Number(
        (((this.paperStats.avgSlotLag * prevMissed) + slotLag) / this.paperStats.missedRaces).toFixed(2)
      );
      marketBucket.missedRaces += 1;

      const { competitorTipLamports, competitorTipUsd } =
        this.tipTracker.recordCompetitorWinTransaction({
          protocol: params.protocol,
          targetId: params.targetId,
          targetAccount: params.targetAccount,
          winningSignature: competingLiq.signature,
          tx: competingLiq.tx,
          estimatedProfitUsd: params.estimatedProfitUsd,
          solPriceUsd: params.solPriceUsd,
          ourTipLamports: params.ourTipLamports,
        });

      this.savePaperStats();

      console.log(
        `[Executor] PAPER MISSED RACE (${params.marketKey} | ${params.targetId}): winnerSlot=${winnerSlot} <= readySlot+3 (${params.readySlot + 3}), late by ${slotLag} slot(s), competitorTip=${competitorTipLamports} lamports ($${competitorTipUsd.toFixed(4)}).`
      );

      await this.notifier.notifyHonestPaperResult({
        won: false,
        protocol: `${params.protocol} (${params.marketKey})`,
        targetId: params.targetId,
        collateralSymbol: params.collateralSymbol,
        debtSymbol: params.debtSymbol,
        netProfitUsd: params.netProfitUsd,
        slotLag,
        competitorTipUsd,
        honestWins: this.paperStats.truePaperWins,
        missedRaces: this.paperStats.missedRaces,
        totalLiquidatableSeen: this.paperStats.totalLiquidatableSeen,
        honestPaperProfitUsd: this.paperStats.honestPaperProfitUsd,
      });
      return;
    }

    this.paperStats.truePaperWins += 1;
    this.paperStats.honestPaperProfitUsd += params.netProfitUsd;
    marketBucket.truePaperWins += 1;
    marketBucket.honestPaperProfitUsd += params.netProfitUsd;
    const timing = this.paperStats.targetTimings[params.targetId];
    if (timing) {
      timing.won = true;
      timing.consecutiveSameFailures = 0;
    }
    this.simulatedWins = this.paperStats.truePaperWins;
    this.netSimulatedProfitUsd = this.paperStats.honestPaperProfitUsd;
    this.savePaperStats();

    console.log(
      `[Executor] PAPER HONEST WIN #${this.paperStats.truePaperWins} (${params.marketKey} | ${params.targetId}): +$${params.netProfitUsd.toFixed(4)} | Honest Total: $${this.paperStats.honestPaperProfitUsd.toFixed(4)}`
    );

    await this.notifier.notifyHonestPaperResult({
      won: true,
      protocol: `${params.protocol} (${params.marketKey})`,
      targetId: params.targetId,
      collateralSymbol: params.collateralSymbol,
      debtSymbol: params.debtSymbol,
      netProfitUsd: params.netProfitUsd,
      honestWins: this.paperStats.truePaperWins,
      missedRaces: this.paperStats.missedRaces,
      totalLiquidatableSeen: this.paperStats.totalLiquidatableSeen,
      honestPaperProfitUsd: this.paperStats.honestPaperProfitUsd,
    });
  }

  private async getMatchingJupiterLuts(ixs: TransactionInstruction[]): Promise<PublicKey[]> {
    const now = Date.now();
    if (now - this.jupLutsLoadedAt > 3_600_000 || this.jupCoreLuts.length === 0) {
      this.jupLutsLoadedAt = now;
      try {
        const metas = await this.rpcManager.withReadConnection("jupCoreLuts", async (conn) => {
          const prog = getVaultsProgram({
            connection: conn,
            signer: this.getActiveSignerPubkey(),
            market: this.config.jupiterLendMarket,
          });
          return prog.account.vaultMetadata.all();
        });
        const unique = new Map<string, PublicKey>();
        for (const m of metas) {
          const pk = m.account.lookupTable;
          if (!pk.equals(PublicKey.default)) {
            unique.set(pk.toBase58(), pk);
          }
        }
        this.jupCoreLuts = Array.from(unique.values());
        // Preload all Jupiter LUTs in 2 batched RPC calls so matching is purely in-memory
        if (this.jupCoreLuts.length > 0) {
          await this.rpcManager.fetchAddressLookupTables(this.jupCoreLuts);
        }
      } catch {
        // Ignore transient LUT fetch failures
      }
    }

    if (this.jupCoreLuts.length === 0) return [];

    // Pick the 1-2 LUTs that compress the most keys in the given flashloan/liquidation instructions
    const keySet = new Set<string>();
    for (const ix of ixs) {
      keySet.add(ix.programId.toBase58());
      for (const k of ix.keys) {
        keySet.add(k.pubkey.toBase58());
      }
    }

    const loaded = await this.rpcManager.fetchAddressLookupTables(this.jupCoreLuts);
    const scored = loaded
      .map((alt) => ({
        key: alt.key,
        hits: alt.state.addresses.reduce((acc, a) => acc + (keySet.has(a.toBase58()) ? 1 : 0), 0),
      }))
      .filter((x) => x.hits >= 3)
      .sort((a, b) => b.hits - a.hits);

    return scored.slice(0, 2).map((s) => s.key);
  }

  private async ensureAtaExistsIfNeeded(
    owner: PublicKey,
    mint: PublicKey
  ): Promise<TransactionInstruction | null> {
    const ata = getAssociatedTokenAddressSync(mint, owner);
    const key = ata.toBase58();
    if (this.existingAtaCache.has(key)) {
      return null;
    }
    const info = await this.rpcManager
      .withReadConnection("checkAta", (conn) => conn.getAccountInfo(ata, "confirmed"))
      .catch(() => null);
    if (info) {
      this.existingAtaCache.add(key);
      return null;
    }
    return createAssociatedTokenAccountIdempotentInstruction(owner, ata, owner, mint);
  }

  private deduplicateAtaInstructions(
    ixs: TransactionInstruction[]
  ): TransactionInstruction[] {
    const seenAtas = new Set<string>();
    return ixs.filter((ix) => {
      if (!ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
        return true;
      }
      const ataPubkey = ix.keys[1]?.pubkey?.toBase58();
      if (!ataPubkey) return true;
      if (this.existingAtaCache.has(ataPubkey) || seenAtas.has(ataPubkey)) {
        return false;
      }
      seenAtas.add(ataPubkey);
      return true;
    });
  }

  private async assembleAtomicTransaction(
    candidate: LiquidationCandidate,
    solUsd: number,
    computeUnitLimit: number,
    forcedTipLamports?: number
  ): Promise<{
    tx: VersionedTransaction;
    blockhashInfo: { blockhash: string; lastValidBlockHeight: number };
    netProfitAfterTipBeforeGasUsd: number;
    tipLamports: number;
  } | null> {
    this.lastAssemblySkipReason = "other";
    const signer = this.getActiveSignerPubkey();
    const execConn = this.rpcManager.getExecutionConnection();
    const wsolMintStr = WSOL_MINT.toBase58();
    const colIsWsol = candidate.collateralMint === wsolMintStr;
    const debtIsWsol = candidate.debtMint === wsolMintStr;
    const isProfitFundedTip = colIsWsol || debtIsWsol;

    // Flash-borrow the debt asset (USDC for USDC-debt positions; direct debtMint for non-USDC allowlisted debt)
    const flashAssetMint = new PublicKey(candidate.debtMint);
    const flashAmountBn = new BN(candidate.repayAmountRaw.toString());

    const [flash, maybeDebtAtaIx, maybeColAtaIx] = await Promise.all([
      getFlashloanIx({
        connection: execConn,
        signer,
        amount: flashAmountBn,
        asset: flashAssetMint,
        market: this.config.jupiterLendMarket,
        includeATASetup: false,
        includeWrapSol: false, // Flash borrow provides WSOL/tokens directly; never pull user SOL
      }),
      this.ensureAtaExistsIfNeeded(signer, flashAssetMint),
      this.ensureAtaExistsIfNeeded(signer, new PublicKey(candidate.collateralMint)),
    ]);

    const jupCoreLuts = await this.getMatchingJupiterLuts([flash.borrowIx, flash.paybackIx]);
    const requiredRepayRaw = BigInt(flashAmountBn.add(flash.feeAmount).toString());

    // Build liquidation instructions + collect ALTs (Kamino action luts + Market LUT + Jupiter Lend LUT)
    const baseAltAddresses: PublicKey[] = [...jupCoreLuts];
    let liquidateIxs: TransactionInstruction[] = [];

    if (candidate.protocol === "JupiterLend") {
      const built = await this.buildJupiterLiquidateIxs(candidate, signer);
      liquidateIxs = built.ixs;
      baseAltAddresses.push(...built.altAddresses);
    } else {
      const built = await this.buildKaminoLiquidateIxs(candidate, signer);
      liquidateIxs = built.ixs;
      baseAltAddresses.push(...built.altAddresses);
    }

    // Estimate dynamic profit-funded tip before slicing WSOL collateral for swap
    const estimatedGrossBonusUsd = candidate.expectedCollateralUsd - candidate.repayUsd;
    const maxPossibleFeeUsd =
      ((BASE_TX_FEE_LAMPORTS +
        (computeUnitLimit * this.config.priorityFeeMicroLamports) / 1_000_000) /
        1e9) *
      solUsd;
    const estProfitBeforeTipUsd = Math.max(0, estimatedGrossBonusUsd - maxPossibleFeeUsd);
    const isNicheMarket =
      candidate.protocol === "JupiterLend" ||
      (candidate.protocol === "Kamino" && Boolean(candidate.kaminoMarketName));
    const tipLamports =
      forcedTipLamports ??
      this.computeJitoTipLamports(estProfitBeforeTipUsd, solUsd, isProfitFundedTip, {
        isNicheMarket,
        protocol: candidate.protocol,
      });

    if (tipLamports === null) {
      this.lastAssemblySkipReason = "bonus_below_min";
      return null;
    }

    const sameMint = candidate.collateralMint === candidate.debtMint;
    // Full routing first (multi-hop / >10 accounts), tightening only to fit 1232 bytes.
    const routeProfiles: Array<Array<{ onlyDirectRoutes: string; maxAccounts: string }> | undefined> =
      sameMint
        ? [undefined]
        : [
            [{ onlyDirectRoutes: "false", maxAccounts: "20" }],
            [{ onlyDirectRoutes: "false", maxAccounts: "18" }],
            [{ onlyDirectRoutes: "true", maxAccounts: "14" }],
            [{ onlyDirectRoutes: "true", maxAccounts: "10" }],
          ];

    const tipAccountStr =
      JITO_TIP_ACCOUNTS[Math.floor(Math.random() * JITO_TIP_ACCOUNTS.length)];
    const tipAccount = new PublicKey(tipAccountStr);
    const wsolAta = getAssociatedTokenAddressSync(WSOL_MINT, signer);

    const postRepayTipIxs: TransactionInstruction[] = [];
    if (isProfitFundedTip) {
      // Closing WSOL ATA converts the captured WSOL tip (plus any SOL profit) to native lamports
      postRepayTipIxs.push(createCloseAccountInstruction(wsolAta, signer, signer));
    }
    postRepayTipIxs.push(
      SystemProgram.transfer({
        fromPubkey: signer,
        toPubkey: tipAccount,
        lamports: tipLamports,
      })
    );

    const blockhashInfo = await this.getFastBlockhash();
    const debtPriceUsd =
      candidate.repayUsd / (Number(candidate.repayAmountRaw) / 10 ** candidate.debtDecimals);
    const tipUsd = (tipLamports / 1e9) * solUsd;

    for (let attemptIdx = 0; attemptIdx < routeProfiles.length; attemptIdx++) {
      const profile = routeProfiles[attemptIdx];
      const altAddresses: PublicKey[] = [...baseAltAddresses];
      let swapSetupIxs: TransactionInstruction[] = [];
      let swapCoreIxs: TransactionInstruction[] = [];
      let swapCleanupIxs: TransactionInstruction[] = [];
      let expectedOutRaw = candidate.expectedCollateralRaw;

      if (!sameMint) {
        // Reserve tipLamports in WSOL ATA when collateral is SOL so we unwrap & pay tip atomically after swap
        const baseCollateralSwapIn = (candidate.expectedCollateralRaw * 997n) / 1000n;
        const reservedWsolForTip = colIsWsol ? BigInt(tipLamports) : 0n;
        const swapInAmount = baseCollateralSwapIn - reservedWsolForTip;

        if (swapInAmount <= 0n) {
          console.warn(
            `[Executor] ${candidate.targetId}: swap input rounds to zero raw (${candidate.expectedCollateralRaw.toString()} ${candidate.collateralSymbol}), skipping.`
          );
          this.lastAssemblySkipReason = "swap_amount_dust";
          return null;
        }

        let quote = await this.fetchJupiterQuote({
          inputMint: candidate.collateralMint,
          outputMint: candidate.debtMint,
          amountRaw: swapInAmount,
          slippageBps: this.config.maxSlippageBps,
          routeAttempts: profile,
        });

        // Retry once with relaxed slippage for illiquid collateral/debt pairs.
        if (!quote) {
          quote = await this.fetchJupiterQuote({
            inputMint: candidate.collateralMint,
            outputMint: candidate.debtMint,
            amountRaw: swapInAmount,
            slippageBps: Math.min(500, this.config.maxSlippageBps * 2),
            routeAttempts: [{ onlyDirectRoutes: "false", maxAccounts: "20" }],
          });
        }

        if (!quote) {
          if (attemptIdx === 0) {
            console.warn(
              `[Executor] No Jupiter swap route for ${candidate.collateralSymbol} -> ${candidate.debtSymbol}`
            );
          }
          this.lastAssemblySkipReason = "no_swap_route";
          continue;
        }

        const priceImpactPct = Math.abs(Number(quote.priceImpactPct || "0")) * 100;
        if (priceImpactPct > this.config.maxSlippageBps / 100) {
          console.warn(
            `[Executor] Skipping ${candidate.targetId}: swap price impact ${priceImpactPct.toFixed(2)}% exceeds ${(this.config.maxSlippageBps / 100).toFixed(2)}% cap.`
          );
          this.lastAssemblySkipReason = "slippage_cap";
          return null;
        }

        expectedOutRaw = BigInt(quote.outAmount);
        if (expectedOutRaw <= requiredRepayRaw) {
          console.log(
            `[Executor] Pre-sim skip ${candidate.targetId}: expected swap output (${expectedOutRaw}) <= flash repay+fee (${requiredRepayRaw}).`
          );
          this.lastAssemblySkipReason = "swap_unprofitable";
          return null;
        }

        const swapBundle = await this.fetchJupiterSwapInstructions(quote, signer);
        swapSetupIxs = swapBundle.setupIxs;
        swapCoreIxs = swapBundle.swapIxs;
        swapCleanupIxs = swapBundle.cleanupIxs;
        altAddresses.push(...swapBundle.altAddresses);
      }

      const remainingDebtSpreadUsd =
        (Number(expectedOutRaw - requiredRepayRaw) / 10 ** candidate.debtDecimals) * debtPriceUsd;

      if (debtIsWsol) {
        const surplusWsol = expectedOutRaw - requiredRepayRaw;
        if (surplusWsol < BigInt(tipLamports)) {
          return null;
        }
      }

      const netProfitAfterTipBeforeGasUsd = colIsWsol
        ? remainingDebtSpreadUsd
        : remainingDebtSpreadUsd - tipUsd;

      if (netProfitAfterTipBeforeGasUsd - maxPossibleFeeUsd < this.config.minProfitUsd * 0.5) {
        console.log(
          `[Executor] Pre-sim skip ${candidate.targetId}: est. net after tip $${netProfitAfterTipBeforeGasUsd.toFixed(4)} cannot clear minProfit $${this.config.minProfitUsd.toFixed(2)}.`
        );
        this.lastAssemblySkipReason = "bonus_below_min";
        return null;
      }

      // Attach read-only jitodontfront111... account to protect swap/liquidation from sandwiching
      const protectedSwapCoreIxs = [...swapCoreIxs];
      const protectedLiquidateIxs = [...liquidateIxs];
      if (protectedSwapCoreIxs.length > 0) {
        const lastIdx = protectedSwapCoreIxs.length - 1;
        protectedSwapCoreIxs[lastIdx] = this.appendDontFrontAccount(protectedSwapCoreIxs[lastIdx]);
      } else if (protectedLiquidateIxs.length > 0) {
        const lastIdx = protectedLiquidateIxs.length - 1;
        protectedLiquidateIxs[lastIdx] = this.appendDontFrontAccount(
          protectedLiquidateIxs[lastIdx]
        );
      }

      const rawInstructions: TransactionInstruction[] = [
        ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }),
        ComputeBudgetProgram.setComputeUnitPrice({
          microLamports: this.config.priorityFeeMicroLamports,
        }),
        ...flash.setupIxs,
        ...(maybeDebtAtaIx ? [maybeDebtAtaIx] : []),
        ...(maybeColAtaIx ? [maybeColAtaIx] : []),
        flash.borrowIx,
        ...protectedLiquidateIxs,
        ...swapSetupIxs,
        ...protectedSwapCoreIxs,
        ...swapCleanupIxs,
        flash.paybackIx,
        ...flash.cleanupIxs,
        ...postRepayTipIxs,
      ];

      const allInstructions = this.deduplicateAtaInstructions(rawInstructions);

      const uniqueAltMap = new Map<string, PublicKey>();
      for (const pk of altAddresses) {
        uniqueAltMap.set(pk.toBase58(), pk);
      }

      const fetchedAlts = await this.rpcManager.fetchAddressLookupTables(
        Array.from(uniqueAltMap.values())
      );
      const prunedAlts = this.pruneLookupTables(allInstructions, fetchedAlts, signer);

      const messageV0 = new TransactionMessage({
        payerKey: signer,
        recentBlockhash: blockhashInfo.blockhash,
        instructions: allInstructions,
      }).compileToV0Message(prunedAlts);

      const staticKeysCount = messageV0.staticAccountKeys.length;
      const tx = new VersionedTransaction(messageV0);
      let serializedLen = 0;
      let overran = false;

      try {
        serializedLen = tx.serialize().length;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("encoding overruns")) {
          overran = true;
        } else {
          throw err;
        }
      }

      if (!overran && serializedLen <= MAX_SOLANA_TX_BYTES) {
        if (attemptIdx > 0) {
          console.log(
            `[Executor] Compressed ${candidate.targetId} with maxAccounts=${profile?.[0]?.maxAccounts}: staticKeys=${staticKeysCount}, luts=${prunedAlts.length}/${fetchedAlts.length}, bytes=${serializedLen}/${MAX_SOLANA_TX_BYTES}.`
          );
        }
        return { tx, blockhashInfo, netProfitAfterTipBeforeGasUsd, tipLamports };
      }

      const sizeLabel = overran ? `>${MAX_SOLANA_TX_BYTES}` : `${serializedLen}`;
      const maxAccLabel = profile?.[0]?.maxAccounts ?? "default";
      if (attemptIdx < routeProfiles.length - 1) {
        console.log(
          `[Executor] ${candidate.targetId} exceeded packet limit (route=${maxAccLabel}, staticKeys=${staticKeysCount}, luts=${prunedAlts.length}/${fetchedAlts.length}, bytes=${sizeLabel}); retrying stricter Jupiter route...`
        );
      } else {
        this.lastAssemblySkipReason = "over_1232";
        console.warn(
          `[Executor] Skipping ${candidate.targetId}: v0 tx exceeded ${MAX_SOLANA_TX_BYTES} bytes after strictest route (route=${maxAccLabel}, staticKeys=${staticKeysCount}, luts=${prunedAlts.length}/${fetchedAlts.length}, bytes=${sizeLabel}).`
        );
      }
    }

    return null;
  }

  /**
   * Prunes any Address Lookup Table that compresses fewer than 2 non-signer, non-program accounts
   * in the compiled instruction set (each extra LUT header costs ~34 bytes).
   */
  private pruneLookupTables(
    instructions: TransactionInstruction[],
    altAccounts: AddressLookupTableAccount[],
    signer: PublicKey
  ): AddressLookupTableAccount[] {
    const programIds = new Set<string>();
    const nonCompressible = new Set<string>([signer.toBase58()]);

    for (const ix of instructions) {
      programIds.add(ix.programId.toBase58());
      for (const key of ix.keys) {
        if (key.isSigner) {
          nonCompressible.add(key.pubkey.toBase58());
        }
      }
    }

    const compressibleKeys = new Set<string>();
    for (const ix of instructions) {
      for (const key of ix.keys) {
        const b58 = key.pubkey.toBase58();
        if (!programIds.has(b58) && !nonCompressible.has(b58)) {
          compressibleKeys.add(b58);
        }
      }
    }

    const kept: AddressLookupTableAccount[] = [];
    for (const alt of altAccounts) {
      let matches = 0;
      const seenInAlt = new Set<string>();
      for (const addr of alt.state.addresses) {
        const b58 = addr.toBase58();
        if (compressibleKeys.has(b58) && !seenInAlt.has(b58)) {
          seenInAlt.add(b58);
          matches += 1;
        }
      }
      if (matches >= 2) {
        kept.push(alt);
      }
    }

    return kept;
  }

  private async buildJupiterLiquidateIxs(
    candidate: JupiterLendCandidate,
    signer: PublicKey
  ): Promise<{
    ixs: TransactionInstruction[];
    altAddresses: PublicKey[];
  }> {
    const res = await getLiquidateIx({
      vaultId: candidate.jupiterVaultId,
      debtAmount: new BN(candidate.repayAmountRaw.toString()),
      signer,
      to: signer,
      connection: this.rpcManager.getExecutionConnection(),
      market: candidate.jupiterMarket,
      includeATASetup: false,
    });

    return {
      ixs: res.ixs,
      altAddresses: [...candidate.lookupTableAddresses, ...res.addressLookupTableAddresses],
    };
  }

  private async getKaminoMarketLut(marketAddress: string): Promise<PublicKey | null> {
    const now = Date.now();
    if (now - this.kaminoLutsLoadedAt > 3_600_000) {
      this.kaminoLutsLoadedAt = now;
      try {
        const res = await fetch("https://api.kamino.finance/v2/kamino-market");
        if (res.ok) {
          const markets = (await res.json()) as Array<{
            lendingMarket?: string;
            lookupTable?: string;
          }>;
          for (const m of markets) {
            if (m.lendingMarket && m.lookupTable) {
              try {
                this.kaminoMarketLuts.set(m.lendingMarket, new PublicKey(m.lookupTable));
              } catch {
                // Ignore invalid pubkeys
              }
            }
          }
        }
      } catch {
        // Keep hardcoded/cached LUT map
      }
    }
    return this.kaminoMarketLuts.get(marketAddress) ?? null;
  }

  private async buildKaminoLiquidateIxs(
    candidate: KaminoCandidate,
    signer: PublicKey
  ): Promise<{
    ixs: TransactionInstruction[];
    altAddresses: PublicKey[];
  }> {
    const withdrawReserve = candidate.kaminoMarket.getReserveByAddress(
      candidate.withdrawReserveAddress
    );
    const cTokenMintPk = withdrawReserve
      ? new PublicKey(withdrawReserve.getCTokenMint())
      : null;

    const [kitSigner, marketLut, maybeCTokenAtaIx] = await Promise.all([
      this.getKitSigner(),
      this.getKaminoMarketLut(candidate.kaminoMarketAddress),
      cTokenMintPk ? this.ensureAtaExistsIfNeeded(signer, cTokenMintPk) : Promise.resolve(null),
    ]);

    const axn = await KaminoAction.buildLiquidateTxns({
      kaminoMarket: candidate.kaminoMarket,
      amount: new BN(candidate.repayAmountRaw.toString()),
      minCollateralReceiveAmount: candidate.minCollateralReceiveAmount,
      repayReserveAddress: candidate.repayReserveAddress,
      withdrawReserveAddress: candidate.withdrawReserveAddress,
      liquidator: kitSigner,
      obligationOwner: candidate.obligationOwner,
      obligation: candidate.obligation,
      useV2Ixs: true,
      extraComputeBudget: 0, // ComputeBudget is managed at tx index 0
      includeAtaIxs: false, // We handle only missing ATAs compactly without WSOL wrap/unwrap bloat
      requestElevationGroup: false,
      initUserMetadata: {
        skipInitialization: true,
        skipLutCreation: true,
      },
      currentLedgerInstant: {
        slot: candidate.currentSlot as never,
        blockTime: candidate.currentBlockTime as never,
      },
    });

    const kitIxs: KitInstruction[] = [
      ...axn.setupIxs,
      ...axn.inBetweenIxs,
      ...axn.lendingIxs,
      ...axn.postLendingIxs,
      ...axn.cleanupIxs,
    ];

    const altAddresses = axn.luts.map((lut) => new PublicKey(lut));
    if (marketLut) {
      altAddresses.push(marketLut);
    }

    return {
      ixs: [...(maybeCTokenAtaIx ? [maybeCTokenAtaIx] : []), ...kitIxs.map(kitInstructionToWeb3)],
      altAddresses,
    };
  }

  private async fetchJupiterQuote(params: {
    inputMint: string;
    outputMint: string;
    amountRaw: bigint;
    slippageBps: number;
    routeAttempts?: Array<{ onlyDirectRoutes: string; maxAccounts: string }>;
  }): Promise<JupiterQuoteResponse | null> {
    const headers: Record<string, string> = {};
    if (this.config.jupiterApiKey) {
      headers["x-api-key"] = this.config.jupiterApiKey;
    }

    // Default ladder: full routing first, then tighten only if the tx must fit 1232 bytes.
    const baseAttempts = params.routeAttempts ?? [
      { onlyDirectRoutes: "false", maxAccounts: "20" },
      { onlyDirectRoutes: "false", maxAccounts: "18" },
      { onlyDirectRoutes: "true", maxAccounts: "14" },
      { onlyDirectRoutes: "true", maxAccounts: "10" },
    ];

    // A missing route is usually not caused by the account budget, so give every profile
    // one retry with maxAccounts omitted (Jupiter picks its own budget) before giving up.
    const attempts: Array<{ onlyDirectRoutes: string; maxAccounts?: string }> = [];
    for (const opt of baseAttempts) {
      attempts.push({ onlyDirectRoutes: opt.onlyDirectRoutes, maxAccounts: opt.maxAccounts });
      if (opt.maxAccounts) {
        attempts.push({ onlyDirectRoutes: opt.onlyDirectRoutes });
      }
    }

    let lastHttpErr: string | null = null;
    const failures: string[] = [];
    for (const opt of attempts) {
      const qs = new URLSearchParams({
        inputMint: params.inputMint,
        outputMint: params.outputMint,
        amount: params.amountRaw.toString(),
        slippageBps: String(params.slippageBps),
        onlyDirectRoutes: opt.onlyDirectRoutes,
      });
      if (opt.maxAccounts) {
        qs.set("maxAccounts", opt.maxAccounts);
      }

      try {
        const res = await fetch(`${this.config.jupiterSwapApiUrl}/quote?${qs.toString()}`, {
          headers,
        });
        if (!res.ok) {
          lastHttpErr = `Quote HTTP ${res.status} ${res.statusText}`;
          failures.push(
            `direct=${opt.onlyDirectRoutes},maxAccounts=${opt.maxAccounts ?? "auto"}: ${lastHttpErr}`
          );
          continue;
        }

        const data = (await res.json()) as JupiterQuoteResponse & { error?: string };
        if (!data.error && data.outAmount) {
          this.recordJupiterSuccess();
          return data;
        }
        // Jupiter can answer HTTP 200 with an error body; keep it so the log explains why.
        lastHttpErr = `Quote body error: ${data.error ?? "empty outAmount"}`;
        failures.push(
          `direct=${opt.onlyDirectRoutes},maxAccounts=${opt.maxAccounts ?? "auto"}: ${lastHttpErr}`
        );
      } catch (err) {
        lastHttpErr = err instanceof Error ? err.message : String(err);
        failures.push(
          `direct=${opt.onlyDirectRoutes},maxAccounts=${opt.maxAccounts ?? "auto"}: ${lastHttpErr}`
        );
      }
    }

    if (lastHttpErr) {
      this.recordJupiterFailure(lastHttpErr);
      console.warn(
        `[Quote] No route: in=${params.inputMint} out=${params.outputMint} amountRaw=${params.amountRaw.toString()} slippageBps=${params.slippageBps} attempts=${attempts.length} | ${failures.join(" | ")}`
      );
    }
    return null;
  }

  private async fetchJupiterSwapInstructions(
    quoteResponse: JupiterQuoteResponse,
    userPublicKey: PublicKey
  ): Promise<{
    setupIxs: TransactionInstruction[];
    swapIxs: TransactionInstruction[];
    cleanupIxs: TransactionInstruction[];
    altAddresses: PublicKey[];
  }> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.config.jupiterApiKey) {
      headers["x-api-key"] = this.config.jupiterApiKey;
    }

    const res = await fetch(`${this.config.jupiterSwapApiUrl}/swap-instructions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        quoteResponse,
        userPublicKey: userPublicKey.toBase58(),
        // Never wrap native wallet SOL here; received collateral from liquidation is already SPL/WSOL
        wrapAndUnwrapSol: false,
        dynamicComputeUnitLimit: false,
        useSharedAccounts: true,
        skipUserAccountsRpcCalls: true,
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      const errMsg = `Jupiter /swap-instructions HTTP ${res.status}: ${errText}`;
      this.recordJupiterFailure(errMsg);
      throw new Error(errMsg);
    }

    const data = (await res.json()) as JupiterSwapInstructionsResponse;
    this.recordJupiterSuccess();

    const setupIxs = (data.setupInstructions ?? []).map(deserializeJupiterIx);
    const swapIxs: TransactionInstruction[] = [];
    if (data.tokenLedgerInstruction) {
      swapIxs.push(deserializeJupiterIx(data.tokenLedgerInstruction));
    }
    swapIxs.push(deserializeJupiterIx(data.swapInstruction));
    for (const extra of data.otherInstructions ?? []) {
      swapIxs.push(deserializeJupiterIx(extra));
    }
    const cleanupIxs = data.cleanupInstruction
      ? [deserializeJupiterIx(data.cleanupInstruction)]
      : [];
    const altAddresses = (data.addressLookupTableAddresses ?? []).map((a) => new PublicKey(a));

    return { setupIxs, swapIxs, cleanupIxs, altAddresses };
  }

  /**
   * Signs the single atomic v0 transaction (already containing the profit-funded Jito tip
   * and jitodontfront protection) and broadcasts it via Jito Block Engine sendBundle
   * concurrently to Frankfurt, Amsterdam, and NY endpoints.
   */
  private async sendViaJitoBundle(
    liqTx: VersionedTransaction,
    blockhashInfo: { blockhash: string; lastValidBlockHeight: number },
    tipLamports: number
  ): Promise<string | null> {
    liqTx.sign([this.config.wallet]);

    const liqSignature = bs58.encode(liqTx.signatures[0]);
    const bundlePayload = [Buffer.from(liqTx.serialize()).toString("base64")];

    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "sendBundle",
      params: [bundlePayload, { encoding: "base64" }],
    });

    const submissions = await Promise.allSettled(
      this.config.jitoEndpoints.map(async (endpoint) => {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
        });
        const json = (await res.json()) as { result?: string; error?: unknown };
        if (!res.ok || json.error || !json.result) {
          throw new Error(
            `${endpoint} -> ${JSON.stringify(json.error ?? res.statusText)}`
          );
        }
        return { endpoint, bundleId: json.result };
      })
    );

    const accepted = submissions
      .filter(
        (r): r is PromiseFulfilledResult<{ endpoint: string; bundleId: string }> =>
          r.status === "fulfilled"
      )
      .map((r) => r.value);

    if (accepted.length === 0) {
      const errors = submissions
        .filter((r): r is PromiseRejectedResult => r.status === "rejected")
        .map((r) => String(r.reason));
      throw new Error(`All Jito endpoints rejected bundle: ${errors.join(" | ")}`);
    }

    console.log(
      `[Jito] Broadcasted single-tx bundle (${tipLamports} lamports profit-funded tip) to ${accepted.length}/${this.config.jitoEndpoints.length} region(s). BundleId=${accepted[0].bundleId}`
    );

    // Poll Helius for transaction landing until blockhash expires
    const execConn = this.rpcManager.getExecutionConnection();
    for (let attempt = 0; attempt < 20; attempt++) {
      await new Promise((r) => setTimeout(r, 1500));
      const [statusRes, currentHeight] = await Promise.all([
        execConn.getSignatureStatuses([liqSignature], { searchTransactionHistory: false }),
        execConn.getBlockHeight("confirmed"),
      ]);
      const status = statusRes.value[0];
      if (status) {
        if (status.err) {
          throw new Error(
            `Jito bundle tx ${liqSignature} landed with error: ${JSON.stringify(status.err)}`
          );
        }
        if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") {
          return liqSignature;
        }
      }
      if (currentHeight > blockhashInfo.lastValidBlockHeight) {
        break;
      }
    }

    return null;
  }

  /**
   * Auto-sweeps excess USDC above AUTO_SWEEP_THRESHOLD_USDC to MAIN_PHANTOM_PUBKEY.
   */
  public async sweepExcessUsdcIfNeeded(): Promise<void> {
    if (this.config.dryRun || !this.config.mainPhantomPubkey) {
      return;
    }

    const owner = this.config.wallet.publicKey;
    const destOwner = this.config.mainPhantomPubkey;
    if (owner.equals(destOwner)) {
      return;
    }

    const execConn = this.rpcManager.getExecutionConnection();
    const burnerUsdcAta = getAssociatedTokenAddressSync(USDC_MINT, owner);

    const balanceInfo = await execConn.getTokenAccountBalance(burnerUsdcAta).catch(() => null);
    if (!balanceInfo) return;

    const balanceRaw = BigInt(balanceInfo.value.amount);
    const thresholdRaw = BigInt(Math.round(this.config.autoSweepThresholdUsdc * 1_000_000));
    if (balanceRaw <= thresholdRaw) {
      return;
    }

    const excessRaw = balanceRaw - thresholdRaw;
    if (excessRaw <= 0n) return;

    const destUsdcAta = getAssociatedTokenAddressSync(USDC_MINT, destOwner);
    const destAtaExists = await execConn.getAccountInfo(destUsdcAta, "confirmed").catch(() => null);

    const instructions: TransactionInstruction[] = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000 }),
      ...(destAtaExists
        ? []
        : [
            createAssociatedTokenAccountIdempotentInstruction(
              owner,
              destUsdcAta,
              destOwner,
              USDC_MINT
            ),
          ]),
      createTransferCheckedInstruction(burnerUsdcAta, USDC_MINT, destUsdcAta, owner, excessRaw, 6),
    ];

    const blockhashInfo = await this.rpcManager.getLatestBlockhash("confirmed");
    const msg = new TransactionMessage({
      payerKey: owner,
      recentBlockhash: blockhashInfo.blockhash,
      instructions,
    }).compileToV0Message();

    const sweepTx = new VersionedTransaction(msg);
    const sim = await this.rpcManager.simulateTransaction(sweepTx);
    if (sim.err) {
      console.warn(`[Sweep] Simulation failed, skipping sweep: ${JSON.stringify(sim.err)}`);
      return;
    }

    sweepTx.sign([this.config.wallet]);
    const signature =
      this.rpcManager.isHeliusSenderEnabled()
        ? await this.rpcManager.sendAndConfirmTransactionViaSender(sweepTx, blockhashInfo)
        : this.rpcManager.isBeamEnabled()
          ? await this.rpcManager.sendAndConfirmTransactionViaBeam(sweepTx, blockhashInfo)
          : await this.rpcManager.sendAndConfirmTransaction(sweepTx, blockhashInfo);
    const sweptUsdc = Number(excessRaw) / 1_000_000;
    this.totalUsdcSwept += sweptUsdc;

    await this.notifier.notifySweep({
      amountUsdc: sweptUsdc,
      destination: destOwner.toBase58(),
      signature,
    });
  }
}
