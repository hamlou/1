import fs from "node:fs";
import path from "node:path";
import { Client as JupiterLendApiClient } from "@jup-ag/lend/api";
import {
  getLiquidations,
  getRatioAtTick,
  getTickAtRatio,
  getVaultsProgram,
  INIT_TICK,
  isDexVault,
  readOraclePrice,
} from "@jup-ag/lend/borrow";
import {
  cacheOrGetPythPrices,
  DEFAULT_RECENT_SLOT_DURATION_MS,
  getCurrentLedgerInstant,
  KaminoMarket,
  KaminoObligation,
  KaminoReserve,
  Obligation,
  type AllOracleAccounts,
  type LedgerInstant,
  type PythPrices,
} from "@kamino-finance/klend-sdk";
import {
  address,
  createSolanaRpc,
  type Address,
  type Base58EncodedBytes,
  type GetProgramAccountsDatasizeFilter,
  type GetProgramAccountsMemcmpFilter,
} from "@solana/kit";
import { MintLayout } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import bs58 from "bs58";
import { Decimal } from "decimal.js";
import {
  ALLOWED_TOKENS,
  BotConfig,
  getAllowedToken,
  isAllowedTokenMint,
  KAMINO_DEFAULT_MAIN_MARKET,
  KAMINO_JLP_MARKET,
  USDC_MINT,
} from "./config.js";
import { calculateNetProfitBreakdown } from "./profit.js";
import { RpcManager } from "./rpc-manager.js";
import {
  JupiterLendCandidate,
  KaminoCandidate,
  LiquidationCandidate,
  ScanSummary,
} from "./types.js";

const JUPITER_Q48 = new Decimal(2).pow(48);
const JUPITER_ORACLE_SCALE = new Decimal(1e15);
const KAMINO_DISCOVERY_INTERVAL_MS = 3_600_000; // Re-index all market obligations at most once per hour
const KAMINO_MARKET_REFRESH_INTERVAL_MS = 45_000; // Refresh Kamino reserve prices/rates every 45s
const JUPITER_ORACLE_CACHE_MS = 30_000;
// A single provider cannot price every vault in one cycle; refresh the stalest few and let the
// rest use their cached price so the scan still finishes inside the interval.
const JUPITER_ORACLE_REFRESH_PER_SCAN = 6; // Refresh healthy vault oracles every 30s (3s if HF < 1.05)
const JUPITER_PRICE_CACHE_TTL_MS = 60_000;
const HOT_WATCHLIST_HF_THRESHOLD = 1 / 0.89; // Track anything within ~12% of liquidation threshold
const HOT_PROMOTE_HF = 1.05; // Hot tier: re-priced on every scan
const COLD_HYDRATE_PER_SCAN = 120; // Near tier: rotated across scans so the whole band stays warm
const HOT_EVAL_DEBOUNCE_MS = 1500;
const ACCRUAL_WATCH_MIN_HF = 1.0;
const ACCRUAL_WATCH_MAX_HF = 1.005;
const ACCRUAL_SNIPER_INTERVAL_MS = 500;
const SECONDS_PER_YEAR = 31_536_000;
const NULL_PUBKEY = "11111111111111111111111111111111";

interface CachedJupiterVaultMeta {
  vaultId: number;
  vaultType: number;
  supplyToken: PublicKey;
  borrowToken: PublicKey;
  supplyDecimals: number;
  borrowDecimals: number;
  liquidationThreshold: number;
  liquidationPenalty: number;
  oracle: PublicKey;
  lookupTable: PublicKey;
  cachedOraclePriceLiquidate?: BN;
  cachedOracleSources?: string[];
  cachedOracleFetchedAt?: number;
  lastObservedHf?: number;
  lastExchangeRatio?: number;
  lastExchangeRatioAt?: number;
  observedNetDriftApr?: number;
}

interface AccrualWatchItem {
  candidate: LiquidationCandidate;
  baselineMs: number;
  annualNetDriftRate: number;
  lastTriggeredMs: number;
}

interface KaminoMarketState {
  marketAddress: string;
  marketName: string;
  isExtraMarket: boolean;
  market: KaminoMarket;
  lastReloadMs: number;
  lastDiscoveryMs: number;
  nextDiscoveryAtMs: number;
  lastScannedSlot?: number;
  totalIndexedAccounts: number;
  isDiscovering: boolean;
  watchlistPubkeys: Set<Address>;
  coldWatchlistPubkeys: Set<Address>;
  coldCursor: number;
  hasCompletedFullSweep: boolean;
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

const STABLE_SYMBOLS = new Set([
  "USDC",
  "USDT",
  "CASH",
  "USDS",
  "PYUSD",
  "FDUSD",
  "USDG",
  "SYRUPUSDC",
  "SUSDAI",
  "EHYUSD",
  "REUSD",
  "UXD",
  "USD*",
  "EURC",
]);

function isStableSymbol(symbol: string): boolean {
  const norm = symbol.trim().toUpperCase();
  return STABLE_SYMBOLS.has(norm) || norm.includes("USD");
}

function isStableLoopPair(collateralSymbol: string, debtSymbol: string): boolean {
  return isStableSymbol(collateralSymbol) && isStableSymbol(debtSymbol);
}

function getNicheMarketPriorityScore(marketName: string): number {
  const lower = marketName.toLowerCase();
  if (lower.includes("figure") || lower.includes("maple")) return 300;
  if (lower.includes("jlp") || lower.includes("altcoin")) return 200;
  if (lower.includes("main")) return 100;
  return 50;
}

function getCandidatePriorityScore(c: LiquidationCandidate): number {
  let score = 0;
  if (c.protocol === "JupiterLend") score += 250;
  if (c.protocol === "Kamino" && c.kaminoMarketName) {
    score += getNicheMarketPriorityScore(c.kaminoMarketName);
  }
  if (!isStableLoopPair(c.collateralSymbol, c.debtSymbol)) {
    score += 150;
  }
  const estBonusUsd = Math.max(0, c.expectedCollateralUsd - c.repayUsd);
  score += Math.min(100, estBonusUsd * 5);
  return score;
}

// Pyth Hermes price feed IDs for major Solana collateral/debt assets (fallback when Helius WS is down)
const PYTH_HERMES_FEEDS: ReadonlyArray<{ symbol: string; feedId: string }> = [
  { symbol: "SOL", feedId: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d" },
  { symbol: "BTC", feedId: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43" },
  { symbol: "ETH", feedId: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace" },
  { symbol: "JLP", feedId: "c811abc82b4bad1f9bd711a2773ccaa935b03ecef974236942cec5e0eb845a3a" },
  { symbol: "JUP", feedId: "0a0408d619e9380abad35060f9192039ed5042fa6f82301d0e48bb52be830996" },
  { symbol: "BONK", feedId: "72b021217ca3fe68922a19aaf990109cb9d84e9ad004b4d2025ad6f529314419" },
  { symbol: "WIF", feedId: "4ca4beeca86f0d164160323817a4e42b10010a724c2217c6ee41b54cd4cc61fc" },
];

export class PositionScanner {
  private readonly config: BotConfig;
  private readonly rpcManager: RpcManager;
  private readonly jupApiClient: JupiterLendApiClient;

  private jupVaultMetaCache = new Map<number, CachedJupiterVaultMeta>();
  private jupVaultStatePubkeys = new Map<number, PublicKey>();
  private jupVaultMetaLoadedAt = 0;
  private jupLastConfigSlot = 0;
  private jupLastStateSlot = 0;
  private jupConfigDecodedCache = new Map<string, any>();
  private jupMetaDecodedCache = new Map<string, any>();
  private jupTokenPricesUsd = new Map<string, number>();
  private jupPricesLoadedAt = 0;
  private jupPriceWarnedAt = 0;

  private kaminoMarkets = new Map<string, KaminoMarketState>();
  private kaminoDiscoveryInFlight = false;
  private kaminoWatchlistLoaded = false;
  private kaminoWatchlistPersistedAtMs = 0;
  private hotReevalInFlight = false;
  private readonly hotMarketReloadInFlight = new Set<string>();
  private extraKaminoMarketAddresses: string[] = [];
  private extraKaminoMarketNames = new Map<string, string>();
  private extraKaminoStaggerMs = new Map<string, number>();
  private rpcMarketMetricsTimer: ReturnType<typeof setInterval> | null = null;

  // Hot Pyth/Oracle & Obligation WebSocket state for PRE_STAGED (HF < 1.025) accounts
  private hotWs: WebSocket | null = null;
  private hotWsStopped = true;
  private hotWsConnected = false;
  private hotWsDisconnectedSinceMs = 0;
  private hotWsReqId = 1;
  private hotWsPingTimer: ReturnType<typeof setInterval> | null = null;
  private hotWsConnectTimer: ReturnType<typeof setTimeout> | null = null;
  private hotWsLastActivityMs = 0;
  private hotWsSlotReqId: number | null = null;
  private hotWsSlotSubId: number | null = null;
  private hotWsReconnectAttempts = 0;
  private hotWsOutageAlerted = false;
  private hermesFallbackTimer: ReturnType<typeof setInterval> | null = null;
  private hermesFallbackActive = false;
  private hermesFallbackActivations = 0;
  private hermesFallbackStartedAtMs = 0;
  private hermesLastPrices = new Map<string, number>();
  private jupStartupPrinted = false;
  private pendingSubRequests = new Map<number, { pubkey: string; kind: "oracle" | "account" }>();
  private subscribedOracles = new Map<string, number>(); // oraclePubkey -> subscriptionId
  private subscribedAccounts = new Map<string, number>(); // obligation/vault pubkey -> subscriptionId
  private subIdToHotTarget = new Map<number, { pubkey: string; kind: "oracle" | "account" }>();
  private preStagedByOracle = new Map<string, LiquidationCandidate[]>();
  private preStagedByAccount = new Map<string, LiquidationCandidate[]>();
  private hotEvalDebounce = new Map<string, number>();
  private onHotLiquidationCb: ((candidate: LiquidationCandidate) => Promise<void>) | null = null;

  // 500ms Interest-Accrual Sniper state for 1.0000 <= HF <= 1.0015 targets
  private accrualWatchlist = new Map<string, AccrualWatchItem>();
  private accrualTimer: ReturnType<typeof setInterval> | null = null;
  private accrualTickBusy = false;
  private lastAccrualTickAtMs = 0;

  // Telemetry snapshots for Telegram Control App & Watchdog
  private totalScans = 0;
  private lastCompletedScanAtMs = 0;
  private lastPreStaged: LiquidationCandidate[] = [];
  private lastLiquidatable: LiquidationCandidate[] = [];

  constructor(config: BotConfig, rpcManager: RpcManager) {
    this.config = config;
    this.rpcManager = rpcManager;
    this.jupApiClient = new JupiterLendApiClient(
      config.jupiterApiKey ? { apiKey: config.jupiterApiKey } : undefined
    );
  }

  public startHotWatcher(
    onHotLiquidation: (candidate: LiquidationCandidate) => Promise<void>
  ): void {
    this.onHotLiquidationCb = onHotLiquidation;
    this.hotWsStopped = false;
    this.hotWsDisconnectedSinceMs = Date.now();
    this.lastAccrualTickAtMs = Date.now();
    this.connectHotWs();
    void this.qualifyAndEnableExtraKaminoMarkets().catch((err) => {
      console.warn(
        "[Boot:KaminoExtraMarkets] Qualification skipped:",
        err instanceof Error ? err.message : String(err)
      );
    });
    if (!this.rpcMarketMetricsTimer) {
      this.rpcMarketMetricsTimer = setInterval(() => {
        if (this.kaminoMarkets.size === 0) return;
        const summary = Array.from(this.kaminoMarkets.values())
          .map((s) => `${s.marketName}=${s.totalIndexedAccounts}(watch=${s.watchlistPubkeys.size})`)
          .join(", ");
        console.log(`[RPC:Metrics] MarketObligations: ${summary}`);
      }, 300_000);
      this.rpcMarketMetricsTimer.unref?.();
    }
    if (!this.accrualTimer) {
      this.accrualTimer = setInterval(() => {
        void this.runAccrualSniperTick();
      }, ACCRUAL_SNIPER_INTERVAL_MS);
      console.log(
        `[AccrualSniper] 500ms in-memory interest-accrual loop active for ${ACCRUAL_WATCH_MIN_HF.toFixed(4)} <= HF <= ${ACCRUAL_WATCH_MAX_HF.toFixed(4)}.`
      );
    }
  }

  private async qualifyAndEnableExtraKaminoMarkets(): Promise<void> {
    if (this.config.maxExtraMarkets <= 0) {
      console.log("[Boot:KaminoExtraMarkets] Disabled (MAX_EXTRA_MARKETS=0).");
      return;
    }

    const res = await fetch(
      "https://api.kamino.finance/v2/kamino-market?programId=KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD"
    );
    if (!res.ok) return;
    const markets = (await res.json()) as Array<{
      name?: string;
      lendingMarket?: string;
    }>;
    if (!Array.isArray(markets) || markets.length === 0) return;

    const alreadyScanned = new Set(this.config.kaminoMarketAddresses);
    const candidates = markets.filter(
      (m) => m.lendingMarket && !alreadyScanned.has(m.lendingMarket)
    );

    type ReserveMetric = {
      liquidityToken?: string;
      liquidityTokenMint?: string;
      totalSupply?: string | number;
      totalBorrowUsd?: string | number;
      totalSupplyUsd?: string | number;
    };

    const rejected: Array<{ name: string; reason: string }> = [];
    const passedTvlAndObs: Array<{
      name: string;
      address: string;
      borrowTvlUsd: number;
      obligations: number;
      reserveCount: number;
      reservesToCheck: Array<{
        symbol: string;
        mint: string;
        priceUsd: number;
      }>;
    }> = [];

    // Step 1: reserves/metrics -> borrowTVL >= $1M
    const tvlPassed: Array<{
      name: string;
      address: string;
      borrowTvlUsd: number;
      items: ReserveMetric[];
    }> = [];

    for (let i = 0; i < candidates.length; i += 8) {
      const batch = candidates.slice(i, i + 8);
      await Promise.all(
        batch.map(async (m) => {
          const addr = m.lendingMarket!;
          const name = (m.name ?? addr.slice(0, 8)).trim();
          try {
            const mr = await fetch(
              `https://api.kamino.finance/kamino-market/${addr}/reserves/metrics`
            );
            if (!mr.ok) {
              rejected.push({ name, reason: `metrics HTTP ${mr.status}` });
              return;
            }
            const items = (await mr.json()) as ReserveMetric[];
            let borrowTvlUsd = 0;
            for (const it of items) {
              const v = Number(it.totalBorrowUsd ?? 0);
              if (Number.isFinite(v)) borrowTvlUsd += v;
            }
            if (borrowTvlUsd < 1_000_000) {
              rejected.push({
                name,
                reason: `borrowTVL $${Math.round(borrowTvlUsd).toLocaleString("en-US")} < $1M`,
              });
              return;
            }
            tvlPassed.push({ name, address: addr, borrowTvlUsd, items });
          } catch {
            rejected.push({ name, reason: "metrics fetch error" });
          }
        })
      );
    }

    // Step 2: metrics/history -> latest obligations >= 20
    for (let i = 0; i < tvlPassed.length; i += 6) {
      const batch = tvlPassed.slice(i, i + 6);
      await Promise.all(
        batch.map(async (m) => {
          try {
            const hr = await fetch(
              `https://api.kamino.finance/kamino-market/${m.address}/metrics/history`
            );
            if (!hr.ok) {
              rejected.push({ name: m.name, reason: `history HTTP ${hr.status}` });
              return;
            }
            const hist = (await hr.json()) as Array<{
              metrics?: { obligations?: number };
            }>;
            const latest = Array.isArray(hist) && hist.length > 0 ? hist[hist.length - 1] : null;
            const obligations = Number(latest?.metrics?.obligations ?? 0);
            if (obligations < 20) {
              rejected.push({ name: m.name, reason: `obligations=${obligations} < 20` });
              return;
            }

            const reservesToCheck: Array<{ symbol: string; mint: string; priceUsd: number }> = [];
            for (const it of m.items) {
              const bUsd = Number(it.totalBorrowUsd ?? 0);
              const sUsd = Number(it.totalSupplyUsd ?? 0);
              const sup = Number(it.totalSupply ?? 0);
              if (bUsd < 100_000 && sUsd < 100_000) continue;
              const mint = it.liquidityTokenMint ?? "";
              if (!mint || mint === USDC_MINT.toBase58()) continue;
              const priceUsd = sup > 0 && sUsd > 0 ? sUsd / sup : 0;
              reservesToCheck.push({
                symbol: (it.liquidityToken ?? mint.slice(0, 6)).trim(),
                mint,
                priceUsd,
              });
            }

            passedTvlAndObs.push({
              name: m.name,
              address: m.address,
              borrowTvlUsd: m.borrowTvlUsd,
              obligations,
              reserveCount: m.items.length,
              reservesToCheck,
            });
          } catch {
            rejected.push({ name: m.name, reason: "history fetch error" });
          }
        })
      );
    }

    // Step 3: Batch-fetch mint decimals once, then check Jupiter $200->USDC quote (impact <= 1%)
    const uniqueMints = Array.from(
      new Set(passedTvlAndObs.flatMap((m) => m.reservesToCheck.map((r) => r.mint)))
    );
    const mintDecimals = new Map<string, number>();
    if (uniqueMints.length > 0) {
      try {
        const infos = await this.rpcManager.withReadConnection("qualifyMints", (conn) =>
          conn.getMultipleAccountsInfo(
            uniqueMints.map((k) => new PublicKey(k)),
            "confirmed"
          )
        );
        infos.forEach((info, idx) => {
          if (info?.data) {
            try {
              const decoded = MintLayout.decode(info.data);
              mintDecimals.set(uniqueMints[idx], decoded.decimals);
            } catch {
              // Ignore non-SPL mint
            }
          }
        });
      } catch {
        // Fallback to getAllowedToken decimals if available
      }
    }

    const jupHeaders: Record<string, string> = {};
    if (this.config.jupiterApiKey) {
      jupHeaders["x-api-key"] = this.config.jupiterApiKey;
    }

    const qualified: Array<{
      name: string;
      address: string;
      borrowTvlUsd: number;
      obligations: number;
      reserveCount: number;
    }> = [];

    for (const m of passedTvlAndObs) {
      let failReason: string | null = null;
      for (const r of m.reservesToCheck) {
        const dec = getAllowedToken(r.mint)?.decimals ?? mintDecimals.get(r.mint);
        if (dec === undefined || r.priceUsd <= 0) {
          failReason = `no price/decimals (${r.symbol})`;
          break;
        }
        const rawAmt = Math.max(1, Math.floor((200 / r.priceUsd) * 10 ** dec));
        try {
          const url = `${this.config.jupiterSwapApiUrl}/quote?inputMint=${r.mint}&outputMint=${USDC_MINT.toBase58()}&amount=${rawAmt}&slippageBps=100`;
          const qr = await fetch(url, { headers: jupHeaders });
          if (!qr.ok) {
            failReason = `no Jup route (${r.symbol})`;
            break;
          }
          const q = (await qr.json()) as { outAmount?: string; priceImpactPct?: string };
          const outAmt = Number(q.outAmount ?? 0);
          const impactPct = Math.abs(Number(q.priceImpactPct ?? "0")) * 100;
          if (outAmt <= 0) {
            failReason = `zero Jup output (${r.symbol})`;
            break;
          }
          if (impactPct > 1.0) {
            failReason = `Jup impact ${impactPct.toFixed(2)}% > 1% (${r.symbol})`;
            break;
          }
        } catch {
          failReason = `Jup quote err (${r.symbol})`;
          break;
        }
      }

      if (failReason) {
        rejected.push({ name: m.name, reason: failReason });
      } else {
        qualified.push({
          name: m.name,
          address: m.address,
          borrowTvlUsd: m.borrowTvlUsd,
          obligations: m.obligations,
          reserveCount: m.reserveCount,
        });
      }
    }

    qualified.sort((a, b) => {
      const pDiff = getNicheMarketPriorityScore(b.name) - getNicheMarketPriorityScore(a.name);
      if (pDiff !== 0) return pDiff;
      return b.borrowTvlUsd - a.borrowTvlUsd;
    });
    const enabled = qualified.slice(0, this.config.maxExtraMarkets);
    for (const extra of qualified.slice(this.config.maxExtraMarkets)) {
      rejected.push({
        name: extra.name,
        reason: `ranked outside top ${this.config.maxExtraMarkets}`,
      });
    }

    const baseNow = Date.now();
    enabled.forEach((m, idx) => {
      this.extraKaminoMarketAddresses.push(m.address);
      this.extraKaminoMarketNames.set(m.address, m.name);
      // Discovery is already sequenced one market at a time, so no long stagger is needed:
      // start indexing at boot and let each market finish before the next one starts.
      this.extraKaminoStaggerMs.set(m.address, baseNow + idx * 1000);
    });

    // Log single table (max 30 lines)
    const lines: string[] = [
      `[Boot:KaminoExtraMarkets] Enabled ${enabled.length}/${qualified.length} qualifying (rejected ${rejected.length}):`,
    ];
    for (const e of enabled) {
      lines.push(
        `  [ENABLED]  ${e.name} | ${e.address} | borrowTVL=$${Math.round(e.borrowTvlUsd).toLocaleString("en-US")} | ob=${e.obligations} | res=${e.reserveCount}`
      );
    }
    const maxRejectedLines = Math.max(0, 29 - lines.length);
    for (const r of rejected.slice(0, maxRejectedLines)) {
      lines.push(`  [REJECTED] ${r.name} | ${r.reason}`);
    }
    if (rejected.length > maxRejectedLines) {
      lines.push(`  ... +${rejected.length - maxRejectedLines} more rejected markets`);
    }
    console.log(lines.join("\n"));
  }

  public stopHotWatcher(): void {
    this.hotWsStopped = true;
    this.hotWsConnected = false;
    this.onHotLiquidationCb = null;
    this.subscribedOracles.clear();
    this.subscribedAccounts.clear();
    this.subIdToHotTarget.clear();
    this.pendingSubRequests.clear();
    this.hotWsSlotReqId = null;
    this.hotWsSlotSubId = null;
    this.stopHermesFallback();
    if (this.accrualTimer) {
      clearInterval(this.accrualTimer);
      this.accrualTimer = null;
    }
    if (this.rpcMarketMetricsTimer) {
      clearInterval(this.rpcMarketMetricsTimer);
      this.rpcMarketMetricsTimer = null;
    }
    this.accrualWatchlist.clear();
    if (this.hotWsConnectTimer) {
      clearTimeout(this.hotWsConnectTimer);
      this.hotWsConnectTimer = null;
    }
    if (this.hotWsPingTimer) {
      clearInterval(this.hotWsPingTimer);
      this.hotWsPingTimer = null;
    }
    if (this.hotWs) {
      try {
        this.hotWs.close();
      } catch {
        // Ignore close errors
      }
      this.hotWs = null;
    }
  }

  private scheduleHotWsReconnect(): void {
    if (this.hotWsStopped) return;
    if (
      this.hotWsDisconnectedSinceMs > 0 &&
      Date.now() - this.hotWsDisconnectedSinceMs >= 5_000
    ) {
      this.startHermesFallback();
    }
    const delayMs = Math.min(30_000, 1000 * Math.pow(2, this.hotWsReconnectAttempts++));
    setTimeout(() => this.connectHotWs(), delayMs);
  }

  private connectHotWs(): void {
    if (this.hotWsStopped) return;
    if (this.hotWsConnectTimer) {
      clearTimeout(this.hotWsConnectTimer);
      this.hotWsConnectTimer = null;
    }
    try {
      const ws = new WebSocket(this.config.heliusWsUrl);
      this.hotWs = ws;
      let settled = false;

      // Guard against half-open/stalled CONNECTING handshakes
      this.hotWsConnectTimer = setTimeout(() => {
        if (!settled && this.hotWs === ws && !this.hotWsConnected) {
          console.warn("[HotWS] Helius WebSocket connect timeout (15s); closing and retrying.");
          try {
            ws.close();
          } catch {
            // Ignore close error
          }
        }
      }, 15_000);

      ws.addEventListener("open", () => {
        settled = true;
        if (this.hotWsConnectTimer) {
          clearTimeout(this.hotWsConnectTimer);
          this.hotWsConnectTimer = null;
        }
        this.hotWsConnected = true;
        this.hotWsDisconnectedSinceMs = 0;
        this.hotWsReconnectAttempts = 0;
        this.hotWsOutageAlerted = false;
        this.hotWsLastActivityMs = Date.now();
        this.stopHermesFallback();
        console.log("[HotWS] Connected to Helius WebSocket for PRE_STAGED oracle & obligation triggers.");

        // Subscribe to slotSubscribe as a native Solana WS heartbeat so Helius never drops idle sockets
        this.hotWsSlotReqId = this.hotWsReqId++;
        try {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: this.hotWsSlotReqId,
              method: "slotSubscribe",
            })
          );
        } catch {
          // Ignore send errors
        }

        if (this.hotWsPingTimer) clearInterval(this.hotWsPingTimer);
        this.hotWsPingTimer = setInterval(() => {
          if (!this.hotWs || !this.hotWsConnected) return;
          const silentMs = Date.now() - this.hotWsLastActivityMs;
          if (silentMs > 45_000) {
            console.warn(
              `[HotWS] Zombie socket detected (no WS frames for ${Math.round(silentMs / 1000)}s); reconnecting.`
            );
            try {
              this.hotWs.close();
            } catch {
              // Ignore close error
            }
            return;
          }
          // Send lightweight getSlot keepalive every 25s
          try {
            this.hotWs.send(
              JSON.stringify({ jsonrpc: "2.0", id: this.hotWsReqId++, method: "getSlot" })
            );
          } catch {
            // Ignore ping send errors; close handler will reconnect
          }
        }, 25_000);

        // Re-subscribe any currently tracked PRE_STAGED oracles & top obligations after reconnect
        for (const oraclePk of this.preStagedByOracle.keys()) {
          this.sendAccountSubscribe(oraclePk, "oracle");
        }
        for (const accountPk of this.preStagedByAccount.keys()) {
          this.sendAccountSubscribe(accountPk, "account");
        }
      });

      ws.addEventListener("message", (event) => {
        this.hotWsLastActivityMs = Date.now();
        this.handleHotWsMessage(typeof event.data === "string" ? event.data : String(event.data));
      });

      ws.addEventListener("close", () => {
        settled = true;
        if (this.hotWsConnectTimer) {
          clearTimeout(this.hotWsConnectTimer);
          this.hotWsConnectTimer = null;
        }
        this.hotWsConnected = false;
        if (this.hotWsPingTimer) {
          clearInterval(this.hotWsPingTimer);
          this.hotWsPingTimer = null;
        }
        if (this.hotWsDisconnectedSinceMs === 0) {
          this.hotWsDisconnectedSinceMs = Date.now();
        }
        if (!this.hotWsOutageAlerted && !this.hotWsStopped) {
          this.hotWsOutageAlerted = true;
          console.warn("[HotWS] Disconnected from Helius WebSocket; reconnecting with backoff.");
        }
        this.hotWs = null;
        this.hotWsSlotReqId = null;
        this.hotWsSlotSubId = null;
        this.subscribedOracles.clear();
        this.subscribedAccounts.clear();
        this.subIdToHotTarget.clear();
        this.pendingSubRequests.clear();
        this.scheduleHotWsReconnect();
      });

      ws.addEventListener("error", () => {
        // Ensure stalled sockets actually close so the close handler schedules reconnect
        if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) {
          try {
            ws.close();
          } catch {
            // Ignore
          }
        }
      });
    } catch {
      if (this.hotWsDisconnectedSinceMs === 0) {
        this.hotWsDisconnectedSinceMs = Date.now();
      }
      this.scheduleHotWsReconnect();
    }
  }

  private startHermesFallback(): void {
    if (this.hermesFallbackTimer || this.hotWsStopped) return;
    this.hermesFallbackActive = true;
    this.hermesFallbackActivations += 1;
    this.hermesFallbackStartedAtMs = Date.now();
    const downSec =
      this.hotWsDisconnectedSinceMs > 0
        ? Math.round((Date.now() - this.hotWsDisconnectedSinceMs) / 1000)
        : 0;
    console.warn(
      `[HotWS:Fallback] ACTIVE (#${this.hermesFallbackActivations}) - Helius WS down ${downSec}s; polling Pyth Hermes for ${PYTH_HERMES_FEEDS.length} feed(s) every 3s.`
    );
    const idsQuery = PYTH_HERMES_FEEDS.map((f) => `ids[]=${f.feedId}`).join("&");
    const hermesUrl = `https://hermes.pyth.network/v2/updates/price/latest?${idsQuery}`;

    this.hermesFallbackTimer = setInterval(() => {
      if (this.hotWsConnected || this.hotWsStopped || this.lastPreStaged.length === 0) return;
      void fetch(hermesUrl)
        .then(async (res) => {
          if (!res.ok) return;
          const payload = (await res.json()) as {
            parsed?: Array<{
              id?: string;
              price?: { price?: string; expo?: number };
            }>;
          };
          if (!Array.isArray(payload.parsed)) return;
          for (const item of payload.parsed) {
            if (!item.id || !item.price?.price || typeof item.price.expo !== "number") continue;
            const feed = PYTH_HERMES_FEEDS.find((f) => f.feedId === item.id);
            if (!feed) continue;
            const priceUsd = Number(item.price.price) * Math.pow(10, item.price.expo);
            if (!Number.isFinite(priceUsd) || priceUsd <= 0) continue;
            const prev = this.hermesLastPrices.get(feed.symbol);
            this.hermesLastPrices.set(feed.symbol, priceUsd);
            if (prev !== undefined && Math.abs(priceUsd - prev) / prev >= 0.0008) {
              const affected = this.lastPreStaged.filter(
                (c) =>
                  c.collateralSymbol.toUpperCase().includes(feed.symbol) ||
                  c.debtSymbol.toUpperCase().includes(feed.symbol)
              );
              if (affected.length > 0) {
                void this.triggerHotReevaluation(`hermes:${feed.symbol}`, priceUsd, affected);
              }
            }
          }
        })
        .catch(() => {
          // Ignore transient Hermes HTTP errors
        });
    }, 3000);
  }

  private stopHermesFallback(): void {
    if (this.hermesFallbackTimer) {
      clearInterval(this.hermesFallbackTimer);
      this.hermesFallbackTimer = null;
    }
    if (this.hermesFallbackActive) {
      this.hermesFallbackActive = false;
      const activeSec =
        this.hermesFallbackStartedAtMs > 0
          ? Math.round((Date.now() - this.hermesFallbackStartedAtMs) / 1000)
          : 0;
      this.hermesFallbackStartedAtMs = 0;
      console.log(
        `[HotWS:Fallback] DEACTIVATED - Helius WS restored after ${activeSec}s of Hermes fallback (total activations: ${this.hermesFallbackActivations}).`
      );
    }
  }

  private sendAccountSubscribe(pubkey: string, kind: "oracle" | "account"): void {
    if (!this.hotWs || !this.hotWsConnected) return;
    const activeMap = kind === "oracle" ? this.subscribedOracles : this.subscribedAccounts;
    if (activeMap.has(pubkey)) return;
    for (const pending of this.pendingSubRequests.values()) {
      if (pending.pubkey === pubkey && pending.kind === kind) return;
    }

    const id = this.hotWsReqId++;
    this.pendingSubRequests.set(id, { pubkey, kind });
    try {
      this.hotWs.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "accountSubscribe",
          params: [
            pubkey,
            {
              encoding: "base64",
              commitment: "processed",
            },
          ],
        })
      );
    } catch {
      this.pendingSubRequests.delete(id);
    }
  }

  private sendAccountUnsubscribe(pubkey: string, kind: "oracle" | "account"): void {
    if (!this.hotWs || !this.hotWsConnected) return;
    const activeMap = kind === "oracle" ? this.subscribedOracles : this.subscribedAccounts;
    const subId = activeMap.get(pubkey);
    if (subId === undefined) return;

    activeMap.delete(pubkey);
    this.subIdToHotTarget.delete(subId);
    const id = this.hotWsReqId++;
    try {
      this.hotWs.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "accountUnsubscribe",
          params: [subId],
        })
      );
    } catch {
      // Ignore send error
    }
  }

  private syncHotOracleSubscriptions(preStaged: LiquidationCandidate[]): void {
    const nextOracleMap = new Map<string, LiquidationCandidate[]>();
    const nextAccountMap = new Map<string, LiquidationCandidate[]>();

    // Prioritize top ~15-25 pre-staged obligations (HF < 1.025) by niche/volatile priority then lowest HF
    const hotTopCandidates = preStaged
      .filter((c) => c.healthFactor < 1.025)
      .sort((a, b) => {
        const pDiff = getCandidatePriorityScore(b) - getCandidatePriorityScore(a);
        if (pDiff !== 0) return pDiff;
        return a.healthFactor - b.healthFactor;
      })
      .slice(0, this.config.hotAccountSubLimit);

    for (const candidate of hotTopCandidates) {
      const oracles = this.extractOraclePubkeysForCandidate(candidate);
      for (const oraclePk of oracles) {
        const list = nextOracleMap.get(oraclePk) ?? [];
        list.push(candidate);
        nextOracleMap.set(oraclePk, list);
      }

      const accountPk =
        candidate.protocol === "Kamino"
          ? candidate.obligation.obligationAddress.toString()
          : candidate.vaultStatePubkey.toBase58();
      const accList = nextAccountMap.get(accountPk) ?? [];
      accList.push(candidate);
      nextAccountMap.set(accountPk, accList);
    }

    this.preStagedByOracle = nextOracleMap;
    this.preStagedByAccount = nextAccountMap;
    if (!this.hotWsConnected) return;

    for (const existingOracle of Array.from(this.subscribedOracles.keys())) {
      if (!nextOracleMap.has(existingOracle)) {
        this.sendAccountUnsubscribe(existingOracle, "oracle");
      }
    }
    for (const existingAcc of Array.from(this.subscribedAccounts.keys())) {
      if (!nextAccountMap.has(existingAcc)) {
        this.sendAccountUnsubscribe(existingAcc, "account");
      }
    }

    for (const desiredOracle of nextOracleMap.keys()) {
      if (!this.subscribedOracles.has(desiredOracle)) {
        this.sendAccountSubscribe(desiredOracle, "oracle");
      }
    }
    for (const desiredAcc of nextAccountMap.keys()) {
      if (!this.subscribedAccounts.has(desiredAcc)) {
        this.sendAccountSubscribe(desiredAcc, "account");
      }
    }
  }

  private extractOraclePubkeysForCandidate(candidate: LiquidationCandidate): string[] {
    const keys = new Set<string>();

    if (candidate.protocol === "JupiterLend") {
      const meta = this.jupVaultMetaCache.get(candidate.jupiterVaultId);
      if (meta?.cachedOracleSources && meta.cachedOracleSources.length > 0) {
        for (const src of meta.cachedOracleSources) {
          if (src !== NULL_PUBKEY) keys.add(src);
        }
      } else if (meta) {
        keys.add(meta.oracle.toBase58());
      }
      return Array.from(keys);
    }

    // Kamino: collect Pyth, Switchboard, and Scope oracle pubkeys for both collateral & debt reserves
    const reserves = [
      candidate.kaminoMarket.getReserveByAddress(candidate.repayReserveAddress),
      candidate.kaminoMarket.getReserveByAddress(candidate.withdrawReserveAddress),
    ];
    for (const reserve of reserves) {
      if (!reserve) continue;
      const ti = reserve.state.config.tokenInfo;
      const pythPk = ti.pythConfiguration.price.toString();
      const sbPk = ti.switchboardConfiguration.priceAggregator.toString();
      const scopePk = ti.scopeConfiguration.priceFeed.toString();
      if (pythPk !== NULL_PUBKEY) keys.add(pythPk);
      if (sbPk !== NULL_PUBKEY) keys.add(sbPk);
      if (scopePk !== NULL_PUBKEY) keys.add(scopePk);
    }

    return Array.from(keys);
  }

  private handleHotWsMessage(raw: string): void {
    let msg: {
      id?: number;
      result?: number | boolean;
      method?: string;
      params?: {
        subscription?: number;
        result?: {
          value?: {
            owner?: string;
            data?: [string, string];
          };
        };
      };
    };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    // Slot heartbeat ACK
    if (typeof msg.id === "number" && msg.id === this.hotWsSlotReqId) {
      if (typeof msg.result === "number") {
        this.hotWsSlotSubId = msg.result;
      }
      this.hotWsSlotReqId = null;
      return;
    }

    // Subscription ACK
    if (typeof msg.id === "number" && this.pendingSubRequests.has(msg.id)) {
      const pending = this.pendingSubRequests.get(msg.id)!;
      this.pendingSubRequests.delete(msg.id);
      if (typeof msg.result === "number") {
        if (pending.kind === "oracle") {
          this.subscribedOracles.set(pending.pubkey, msg.result);
        } else {
          this.subscribedAccounts.set(pending.pubkey, msg.result);
        }
        this.subIdToHotTarget.set(msg.result, pending);
      }
      return;
    }

    if (msg.method !== "accountNotification" || !msg.params?.subscription) {
      return;
    }

    const target = this.subIdToHotTarget.get(msg.params.subscription);
    if (!target) return;

    if (target.kind === "account") {
      const affectedAccounts = this.preStagedByAccount.get(target.pubkey);
      if (!affectedAccounts || affectedAccounts.length === 0) return;
      void this.triggerHotReevaluation(target.pubkey, null, affectedAccounts);
      return;
    }

    const oraclePk = target.pubkey;
    const affected = this.preStagedByOracle.get(oraclePk);
    if (!affected || affected.length === 0) return;

    // Decode Pyth V2 spot price in-memory ONLY when owned by Pyth Receiver program
    const dataTuple = msg.params.result?.value?.data;
    const ownerPk = msg.params.result?.value?.owner ?? "";
    let decodedPythPrice: number | null = null;
    if (
      ownerPk === "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ" &&
      dataTuple &&
      Array.isArray(dataTuple) &&
      typeof dataTuple[0] === "string"
    ) {
      try {
        const oracleAddr = address(oraclePk);
        const fakeMap = new Map([
          [
            oracleAddr,
            {
              data: dataTuple as [string, "base64"],
              executable: false,
              lamports: 0n,
              programAddress: address(msg.params.result?.value?.owner ?? NULL_PUBKEY),
              space: 0n,
              address: oracleAddr,
            },
          ],
        ]) as unknown as AllOracleAccounts;
        const parsed = cacheOrGetPythPrices(oracleAddr, new Map<Address, PythPrices>(), fakeMap);
        if (parsed?.spot?.valid && parsed.spot.price.gt(0)) {
          decodedPythPrice = parsed.spot.price.toNumber();
        }
      } catch {
        // Non-Pyth oracle (e.g. Scope/Switchboard); still re-evaluate affected PRE_STAGED targets
      }
    }

    void this.triggerHotReevaluation(oraclePk, decodedPythPrice, affected);
  }

  private async triggerHotReevaluation(
    oraclePk: string,
    decodedPythPrice: number | null,
    affected: LiquidationCandidate[]
  ): Promise<void> {
    if (!this.onHotLiquidationCb || this.hotReevalInFlight) return;
    this.hotReevalInFlight = true;
    try {
      const now = Date.now();
      let evalCount = 0;

      for (const staged of affected) {
        const lastEval = this.hotEvalDebounce.get(staged.targetId) ?? 0;
        if (now - lastEval < HOT_EVAL_DEBOUNCE_MS) continue;
        this.hotEvalDebounce.set(staged.targetId, now);

        try {
          if (staged.protocol === "Kamino" && decodedPythPrice !== null) {
            const projectedLtv = this.computeInMemoryKaminoLtvOnOracleTick(
              staged,
              oraclePk,
              decodedPythPrice
            );
            const unhealthyLtv = staged.kaminoUnhealthyLtv ?? 0;
            if (projectedLtv !== null && unhealthyLtv > 0 && projectedLtv < unhealthyLtv * 0.995) {
              continue;
            }
          }

          if (evalCount > 0) {
            await new Promise((r) => setTimeout(r, 150));
          }
          evalCount += 1;

          const ready = await this.reevaluatePreStagedCandidate(staged);
          if (ready) {
            console.log(
              `[HotWS] Instant trigger on ${oraclePk.slice(0, 8)}...${
                decodedPythPrice !== null ? ` (Pyth=$${decodedPythPrice.toFixed(4)})` : ""
              } -> ${ready.targetId} crossed HF=${ready.healthFactor.toFixed(4)} < ${this.config.liquidatableHf}`
            );
            await this.onHotLiquidationCb(ready);
          }
        } catch (err) {
          console.warn(
            `[HotWS] Re-evaluation failed for ${staged.targetId}:`,
            err instanceof Error ? err.message : String(err)
          );
        }
      }
    } finally {
      this.hotReevalInFlight = false;
    }
  }

  private computeInMemoryKaminoLtvOnOracleTick(
    staged: KaminoCandidate,
    oraclePk: string,
    newPriceUsd: number
  ): number | null {
    const depVal = staged.obligation.getDepositedValue().toNumber();
    const borVal = staged.obligation.getBorrowedMarketValue().toNumber();
    if (depVal <= 0 || borVal <= 0 || newPriceUsd <= 0) return null;

    let nextDepVal = depVal;
    let nextBorVal = borVal;

    const withdrawReserve = staged.kaminoMarket.getReserveByAddress(staged.withdrawReserveAddress);
    const repayReserve = staged.kaminoMarket.getReserveByAddress(staged.repayReserveAddress);

    if (withdrawReserve) {
      const ti = withdrawReserve.state.config.tokenInfo;
      const isColOracle =
        ti.pythConfiguration.price.toString() === oraclePk ||
        ti.switchboardConfiguration.priceAggregator.toString() === oraclePk ||
        ti.scopeConfiguration.priceFeed.toString() === oraclePk;
      if (isColOracle) {
        const oldPrice = withdrawReserve.getOracleMarketPrice().toNumber();
        const colDep = staged.obligation
          .getDeposits()
          .find((d) => d.reserveAddress.toString() === staged.withdrawReserveAddress.toString());
        const colUsd = colDep?.marketValueRefreshed.toNumber() ?? 0;
        if (oldPrice > 0 && colUsd > 0) {
          nextDepVal = Math.max(0.01, depVal - colUsd + colUsd * (newPriceUsd / oldPrice));
        }
      }
    }

    if (repayReserve) {
      const ti = repayReserve.state.config.tokenInfo;
      const isDebtOracle =
        ti.pythConfiguration.price.toString() === oraclePk ||
        ti.switchboardConfiguration.priceAggregator.toString() === oraclePk ||
        ti.scopeConfiguration.priceFeed.toString() === oraclePk;
      if (isDebtOracle) {
        const oldPrice = repayReserve.getOracleMarketPrice().toNumber();
        const debtBor = staged.obligation
          .getBorrows()
          .find((b) => b.reserveAddress.toString() === staged.repayReserveAddress.toString());
        const debtUsd = debtBor?.marketValueRefreshed.toNumber() ?? 0;
        if (oldPrice > 0 && debtUsd > 0) {
          nextBorVal = Math.max(0, borVal - debtUsd + debtUsd * (newPriceUsd / oldPrice));
        }
      }
    }

    return nextBorVal / nextDepVal;
  }

  private async reevaluatePreStagedCandidate(
    staged: LiquidationCandidate
  ): Promise<LiquidationCandidate | null> {
    if (staged.protocol === "JupiterLend") {
      const meta = this.jupVaultMetaCache.get(staged.jupiterVaultId);
      if (!meta) return null;

      const oracleData = await this.rpcManager
        .withReadConnection(`hotJupOracle-${meta.vaultId}`, (connection) =>
          readOraclePrice({
            connection,
            signer: this.config.wallet.publicKey,
            oracle: meta.oracle,
          })
        )
        .catch(() => null);
      if (!oracleData) return null;

      meta.cachedOraclePriceLiquidate = oracleData.oraclePriceLiquidate;
      meta.cachedOracleSources = oracleData.oracleSources.map((s) => s.source.toBase58());
      meta.cachedOracleFetchedAt = Date.now();

      const liquidationRatio = new Decimal(oracleData.oraclePriceLiquidate.toString())
        .mul(JUPITER_Q48)
        .div(JUPITER_ORACLE_SCALE);
      const liquidationThresholdRatio = liquidationRatio
        .mul(meta.liquidationThreshold)
        .div(1000);
      const liquidationTick = getTickAtRatio(
        new BN(liquidationThresholdRatio.floor().toFixed(0))
      );
      const topmostRatio = new Decimal(getRatioAtTick(staged.topTick).toString());
      if (topmostRatio.lte(0)) return null;

      const hf = liquidationThresholdRatio.div(topmostRatio).toNumber();
      if (hf >= this.config.liquidatableHf && staged.topTick < liquidationTick) {
        return null;
      }

      const simLiquidations = await this.rpcManager
        .withReadConnection(`hotJupSimLiq-${meta.vaultId}`, (connection) =>
          getLiquidations({
            vaultId: meta.vaultId,
            connection,
            signer: this.config.wallet.publicKey,
            market: this.config.jupiterLendMarket,
          })
        )
        .catch(() => []);

      if (simLiquidations.length === 0) return null;

      const supplyInfo = this.resolveJupVaultTokenInfo(
        meta.supplyToken.toBase58(),
        meta.supplyDecimals
      );
      const borrowInfo = getAllowedToken(meta.borrowToken.toBase58());
      if (!supplyInfo || !borrowInfo) return null;
      const debtPriceUsd = this.estimateTokenUsdPrice(borrowInfo.mint, borrowInfo.isStableUsd);
      const colPriceUsd = this.estimateTokenUsdPrice(supplyInfo.mint, supplyInfo.isStableUsd);
      if (debtPriceUsd <= 0) return null;

      let totalAmtIn = 0n;
      let totalAmtOut = 0n;
      for (const item of simLiquidations) {
        totalAmtIn += BigInt(item.amtIn);
        totalAmtOut += BigInt(item.amtOut);
      }
      if (totalAmtIn === 0n || totalAmtOut === 0n) return null;

      const totalRepayUsd = (Number(totalAmtIn) / 10 ** meta.borrowDecimals) * debtPriceUsd;
      if (totalRepayUsd < this.config.minDebtUsd) return null;

      let repayAmountRaw = totalAmtIn;
      let expectedCollateralRaw = totalAmtOut;
      let repayUsd = totalRepayUsd;
      if (totalRepayUsd > this.config.maxDebtUsd) {
        const scale = this.config.maxDebtUsd / totalRepayUsd;
        repayAmountRaw = BigInt(Math.floor(Number(totalAmtIn) * scale));
        expectedCollateralRaw = BigInt(Math.floor(Number(totalAmtOut) * scale));
        repayUsd = this.config.maxDebtUsd;
      }

      const bonusPct = meta.liquidationPenalty / 10;
      const expectedCollateralUsd =
        colPriceUsd > 0
          ? (Number(expectedCollateralRaw) / 10 ** meta.supplyDecimals) * colPriceUsd
          : repayUsd * (1 + bonusPct / 100);

      return {
        ...staged,
        status: "LIQUIDATABLE",
        healthFactor: hf,
        repayAmountRaw,
        repayUsd,
        expectedCollateralRaw,
        expectedCollateralUsd,
        liquidationTick,
        detectedAtMs: Date.now(),
      };
    }

    // Kamino PRE_STAGED hot re-evaluation: only reload reserves if > 15s stale (prevents getProgramAccounts storms)
    const state = this.kaminoMarkets.get(staged.kaminoMarketAddress);
    if (!state) return null;

    const needsReload =
      Date.now() - state.lastReloadMs > 15_000 &&
      !this.hotMarketReloadInFlight.has(state.marketAddress);

    const instant = await this.rpcManager.withReadKitRpc("hotKaminoInstant", async (rpc) => {
      if (needsReload) {
        this.hotMarketReloadInFlight.add(state.marketAddress);
        try {
          await state.market.reload();
          state.lastReloadMs = Date.now();
        } finally {
          this.hotMarketReloadInFlight.delete(state.marketAddress);
        }
      }
      return getCurrentLedgerInstant(rpc, "confirmed");
    });

    const hydrated = await this.fetchAndHydrateObligations(
      state.market,
      [staged.obligation.obligationAddress],
      instant
    );
    if (hydrated.length === 0) return null;

    const updated = this.evaluateKaminoObligation(state, hydrated[0], instant);
    return updated && updated.status === "LIQUIDATABLE" ? updated : null;
  }

  public async scanAll(): Promise<ScanSummary> {
    const startMs = Date.now();
    const preStaged: LiquidationCandidate[] = [];
    const liquidatable: LiquidationCandidate[] = [];

    let jupiterVaultsScanned = 0;
    let kaminoObligationsTracked = 0;
    let lowestJupiterHf: number | null = null;
    let lowestKaminoHf: number | null = null;

    const tasks: Promise<void>[] = [];

    if (this.config.enableJupiterLend) {
      tasks.push(
        this.scanJupiterLend()
          .then((res) => {
            jupiterVaultsScanned = res.vaultsScanned;
            lowestJupiterHf = res.lowestHf;
            preStaged.push(...res.preStaged);
            liquidatable.push(...res.liquidatable);
          })
          .catch((err) => {
            console.warn(
              "[Scanner:JupiterLend] Scan error:",
              err instanceof Error ? err.message : String(err)
            );
          })
      );
    }

    if (this.config.enableKamino) {
      tasks.push(
        this.scanKamino()
          .then((res) => {
            kaminoObligationsTracked = res.obligationsTracked;
            lowestKaminoHf = res.lowestHf;
            preStaged.push(...res.preStaged);
            liquidatable.push(...res.liquidatable);
          })
          .catch((err) => {
            console.warn(
              "[Scanner:Kamino] Scan error:",
              err instanceof Error ? err.message : String(err)
            );
          })
      );
    }

    await Promise.all(tasks);

    // Sort liquidatable opportunities by expected net profit (P_net) descending, then USDC debt tie-breaker
    liquidatable.sort((a, b) => {
      const aNet = a.estimatedNetProfitUsd ?? a.expectedCollateralUsd - a.repayUsd;
      const bNet = b.estimatedNetProfitUsd ?? b.expectedCollateralUsd - b.repayUsd;
      if (Math.abs(bNet - aNet) > 0.01) return bNet - aNet;
      const aUsdc = a.debtMint === USDC_MINT.toBase58() ? 1 : 0;
      const bUsdc = b.debtMint === USDC_MINT.toBase58() ? 1 : 0;
      return bUsdc - aUsdc;
    });

    // Sync Helius WebSocket subscriptions for PRE_STAGED (HF < 1.02) accounts
    // and populate the 500ms Ultra-Hot Accrual Watchlist (1.0000 <= HF <= 1.0015)
    this.syncHotOracleSubscriptions(preStaged);
    this.syncAccrualWatchlist(preStaged);

    this.totalScans += 1;
    this.lastCompletedScanAtMs = Date.now();
    this.lastPreStaged = [...preStaged].sort((a, b) => a.healthFactor - b.healthFactor);
    this.lastLiquidatable = [...liquidatable].sort((a, b) => a.healthFactor - b.healthFactor);

    return {
      jupiterVaultsScanned,
      kaminoObligationsTracked,
      lowestJupiterHf,
      lowestKaminoHf,
      preStaged,
      liquidatable,
      durationMs: Date.now() - startMs,
    };
  }

  public getSystemHealthSnapshot() {
    const now = Date.now();
    return {
      hotPythWsConnected: this.hotWsConnected,
      hotPythWsDisconnectedForMs:
        this.hotWsConnected || this.hotWsStopped || this.hotWsDisconnectedSinceMs === 0
          ? 0
          : Math.max(0, now - this.hotWsDisconnectedSinceMs),
      subscribedOracleCount: this.subscribedOracles.size,
      accrualSniperActive: this.accrualTimer !== null && !this.hotWsStopped,
      accrualSniperAgeMs: this.lastAccrualTickAtMs > 0 ? Math.max(0, now - this.lastAccrualTickAtMs) : 0,
      accrualWatchlistCount: this.accrualWatchlist.size,
      lastScanAtMs: this.lastCompletedScanAtMs,
      totalScans: this.totalScans,
      kaminoMarketsLoaded: this.kaminoMarkets.size,
      kaminoMarketsTotal: this.config.kaminoMarketAddresses.length,
    };
  }

  public getActiveTargetsSnapshot() {
    const now = Date.now();
    const topPreStaged = this.lastPreStaged.slice(0, 5).map((c) => ({
      protocol: c.protocol,
      marketLabel: c.protocol === "Kamino" ? c.kaminoMarket.getName() : `Vault #${c.jupiterVaultId}`,
      targetId: c.targetId,
      hf: c.healthFactor,
      debtUsd: c.repayUsd,
      collateralSymbol: c.collateralSymbol,
      debtSymbol: c.debtSymbol,
    }));

    const topAccrual = Array.from(this.accrualWatchlist.values())
      .map((item) => {
        const elapsedSec = Math.max(0, (now - item.baselineMs) / 1000);
        const accrualFactor = 1 + item.annualNetDriftRate * (elapsedSec / SECONDS_PER_YEAR);
        const projectedHf = item.candidate.healthFactor / accrualFactor;
        const c = item.candidate;
        return {
          protocol: c.protocol,
          marketLabel: c.protocol === "Kamino" ? c.kaminoMarket.getName() : `Vault #${c.jupiterVaultId}`,
          targetId: c.targetId,
          hf: c.healthFactor,
          projectedHf,
          debtUsd: c.repayUsd,
          collateralSymbol: c.collateralSymbol,
          debtSymbol: c.debtSymbol,
        };
      })
      .sort((a, b) => a.projectedHf - b.projectedHf)
      .slice(0, 5);

    return {
      preStagedCount: this.lastPreStaged.length,
      liquidatableCount: this.lastLiquidatable.length,
      accrualWatchlistCount: this.accrualWatchlist.size,
      topPreStaged,
      topAccrual,
    };
  }

  // ---------------------------------------------------------------------------
  // Jupiter Lend Scanner
  // ---------------------------------------------------------------------------

  /**
   * Resolve display/price metadata for a Jupiter Lend vault leg. Allowlisted tokens carry a
   * symbol and stablecoin flag; any other mint is still usable if the vault metadata gives its
   * decimals, so non-allowlisted collateral no longer hides the whole vault.
   */
  private resolveJupVaultTokenInfo(
    mint: string,
    decimals?: number
  ): ReturnType<typeof getAllowedToken> {
    const known = getAllowedToken(mint);
    if (known) return known;
    if (decimals === undefined || decimals === null) return undefined;
    return {
      mint,
      symbol: mint.slice(0, 12) as unknown as NonNullable<ReturnType<typeof getAllowedToken>>["symbol"],
      decimals,
      isStableUsd: false,
    };
  }

  private async refreshJupiterPricesAndMeta(): Promise<void> {
    const now = Date.now();

    if (now - this.jupPricesLoadedAt > JUPITER_PRICE_CACHE_TTL_MS) {
      if (this.config.jupiterApiKey) {
        try {
          const vaults = await this.jupApiClient.borrow.getVaults();
          for (const v of vaults) {
            if (v.supplyToken?.address && v.supplyToken?.price) {
              const p = Number(v.supplyToken.price);
              if (Number.isFinite(p) && p > 0) {
                this.jupTokenPricesUsd.set(v.supplyToken.address, p);
              }
            }
            if (v.borrowToken?.address && v.borrowToken?.price) {
              const p = Number(v.borrowToken.price);
              if (Number.isFinite(p) && p > 0) {
                this.jupTokenPricesUsd.set(v.borrowToken.address, p);
              }
            }
          }
          this.jupPricesLoadedAt = now;
        } catch (err) {
          // Throttle failed refreshes: without this the TTL never advances and
          // every scan re-hits the API, which turns one 429 into thousands.
          this.jupPricesLoadedAt = now;
          const msg = err instanceof Error ? err.message : String(err);
          if (now - this.jupPriceWarnedAt > 60_000) {
            this.jupPriceWarnedAt = now;
            console.warn(
              "[Scanner:JupiterLend] API price cache skipped (using on-chain/swap quotes):",
              msg,
              "(retrying in 60s)"
            );
          }
        }
      } else {
        await this.refreshAllowlistPricesFromJupiterQuote();
        this.jupPricesLoadedAt = now;
      }
    }

    if (now - this.jupVaultMetaLoadedAt < 120_000 && this.jupVaultMetaCache.size > 0) {
      return;
    }

    const program = getVaultsProgram({
      connection: this.rpcManager.getReadConnection(),
      signer: this.config.wallet.publicKey,
      market: this.config.jupiterLendMarket,
    });
    const programIdStr = program.programId.toBase58();

    const [cfgRes, metaRes, stateRes] = await Promise.all([
      this.rpcManager.getProgramAccountsV2({
        programId: programIdStr,
        filters: [{ dataSize: program.account.vaultConfig.size }],
        changedSinceSlot: this.jupLastConfigSlot > 0 ? this.jupLastConfigSlot : undefined,
        limit: 2500,
      }),
      this.rpcManager.getProgramAccountsV2({
        programId: programIdStr,
        filters: [{ dataSize: program.account.vaultMetadata.size }],
        changedSinceSlot: this.jupLastConfigSlot > 0 ? this.jupLastConfigSlot : undefined,
        limit: 2500,
      }),
      this.rpcManager.getProgramAccountsV2({
        programId: programIdStr,
        filters: [{ dataSize: program.account.vaultState.size }],
        changedSinceSlot: this.jupLastStateSlot > 0 ? this.jupLastStateSlot : undefined,
        limit: 2500,
      }),
    ]);

    for (const item of cfgRes.accounts) {
      try {
        const decoded = program.coder.accounts.decode(
          "vaultConfig",
          Buffer.from(item.dataBase64, "base64")
        );
        this.jupConfigDecodedCache.set(item.pubkey, decoded);
      } catch {
        // Ignore non-matching accounts sharing dataSize
      }
    }

    for (const item of metaRes.accounts) {
      try {
        const decoded = program.coder.accounts.decode(
          "vaultMetadata",
          Buffer.from(item.dataBase64, "base64")
        );
        this.jupMetaDecodedCache.set(item.pubkey, decoded);
      } catch {
        // Ignore non-matching accounts sharing dataSize
      }
    }

    this.jupLastConfigSlot = Math.max(this.jupLastConfigSlot, cfgRes.slot, metaRes.slot);
    this.jupLastStateSlot = Math.max(this.jupLastStateSlot, stateRes.slot);

    const metaByVaultId = new Map<number, any>();
    for (const m of this.jupMetaDecodedCache.values()) {
      metaByVaultId.set(m.vaultId, m);
    }

    const nextCache = new Map<number, CachedJupiterVaultMeta>();
    for (const acc of this.jupConfigDecodedCache.values()) {
      const supplyMintStr = acc.supplyToken.toBase58();
      const borrowMintStr = acc.borrowToken.toBase58();

      // ATA Rent Protection + T1 check (skip DEX smart vaults & non-allowlisted meme tokens)
      if (isDexVault(acc.vaultType)) continue;
      // The borrow leg must stay on the allowlist (we have to repay it); collateral only needs
      // known decimals, so unfamiliar vaults are discovered instead of silently skipped.
      if (!isAllowedTokenMint(borrowMintStr)) continue;

      const meta = metaByVaultId.get(acc.vaultId);
      const supplyTokenInfo = this.resolveJupVaultTokenInfo(supplyMintStr, meta?.supplyMintDecimals);
      const borrowTokenInfo = getAllowedToken(borrowMintStr);
      if (!supplyTokenInfo || !borrowTokenInfo) continue;

      nextCache.set(acc.vaultId, {
        vaultId: acc.vaultId,
        vaultType: acc.vaultType,
        supplyToken: acc.supplyToken,
        borrowToken: acc.borrowToken,
        supplyDecimals: meta?.supplyMintDecimals ?? supplyTokenInfo.decimals,
        borrowDecimals: meta?.borrowMintDecimals ?? borrowTokenInfo.decimals,
        liquidationThreshold: acc.liquidationThreshold,
        liquidationPenalty: acc.liquidationPenalty,
        oracle: acc.oracle,
        lookupTable: meta?.lookupTable ?? PublicKey.default,
      });
    }

    for (const item of stateRes.accounts) {
      try {
        const decoded = program.coder.accounts.decode(
          "vaultState",
          Buffer.from(item.dataBase64, "base64")
        ) as { vaultId: number };
        if (nextCache.has(decoded.vaultId)) {
          this.jupVaultStatePubkeys.set(decoded.vaultId, new PublicKey(item.pubkey));
        }
      } catch {
        // Ignore non-matching accounts sharing dataSize
      }
    }

    this.jupVaultMetaCache = nextCache;
    this.jupVaultMetaLoadedAt = now;

    if (!this.jupStartupPrinted && nextCache.size > 0) {
      this.jupStartupPrinted = true;
      const estTipUsd = 0.001;
      for (const m of nextCache.values()) {
        const supplySym = getAllowedToken(m.supplyToken.toBase58())?.symbol ?? m.supplyToken.toBase58().slice(0, 12);
        const borrowSym = getAllowedToken(m.borrowToken.toBase58())?.symbol ?? m.borrowToken.toBase58().slice(0, 12);
        const penaltyFrac = m.liquidationPenalty / 1000;
        const swapCostFrac = m.supplyToken.equals(m.borrowToken) ? 0 : 0.0005;
        const netMarginFrac = penaltyFrac - swapCostFrac;
        const minRepayUsd =
          netMarginFrac > 0 ? (this.config.minProfitUsd + estTipUsd) / netMarginFrac : Infinity;
        const minDebtUsd = minRepayUsd / 0.2;
        console.log(
          `[Boot:JupVault] vault=${m.vaultId} (${supplySym}/${borrowSym}) penalty=${(penaltyFrac * 100).toFixed(2)}% | minDebtUsd=$${minDebtUsd.toFixed(2)} (minRepay=$${minRepayUsd.toFixed(2)}) for net>=$${this.config.minProfitUsd.toFixed(2)}`
        );
      }
    }
  }

  /**
   * Load Jupiter vault states in provider-sized batches. Broadening vault discovery made the
   * single getMultipleAccounts call exceed small provider caps ("max 5"), which failed the whole
   * scan, so start from the learned cap and halve any batch the provider still rejects.
   */
  private async fetchJupVaultStatesChunked(
    pubkeys: PublicKey[]
  ): Promise<Array<{ data: Buffer } | null>> {
    const label = "jupLoadVaultStatesBatch";
    const results: Array<{ data: Buffer } | null> = new Array(pubkeys.length).fill(null);
    const indexByKey = new Map<string, number>();
    pubkeys.forEach((pk, idx) => indexByKey.set(pk.toBase58(), idx));

    let size = Math.max(1, Math.min(25, this.rpcManager.getLearnedAccountCap(label) ?? 25));
    const queue: PublicKey[][] = [];
    for (let i = 0; i < pubkeys.length; i += size) {
      queue.push(pubkeys.slice(i, i + size));
    }

    while (queue.length > 0) {
      const part = queue.shift()!;
      let infos: Array<{ data: Buffer } | null> | null = null;
      try {
        infos = await this.rpcManager.withReadConnection(label, (connection) =>
          connection.getMultipleAccountsInfo(part, "confirmed")
        );
      } catch {
        infos = null;
      }
      if (!infos) {
        if (part.length === 1) continue;
        size = Math.ceil(part.length / 2);
        queue.unshift(part.slice(0, size), part.slice(size));
        continue;
      }
      part.forEach((pk, idx) => {
        const target = indexByKey.get(pk.toBase58());
        if (target !== undefined) results[target] = infos![idx] ?? null;
      });
    }

    return results;
  }

  private async scanJupiterLend(): Promise<{
    vaultsScanned: number;
    lowestHf: number | null;
    preStaged: JupiterLendCandidate[];
    liquidatable: JupiterLendCandidate[];
  }> {
    await this.refreshJupiterPricesAndMeta();
    if (this.jupVaultMetaCache.size === 0 || this.jupVaultStatePubkeys.size === 0) {
      return { vaultsScanned: 0, lowestHf: null, preStaged: [], liquidatable: [] };
    }

    const program = getVaultsProgram({
      connection: this.rpcManager.getReadConnection(),
      signer: this.config.wallet.publicKey,
      market: this.config.jupiterLendMarket,
    });
    const statePubkeys = Array.from(this.jupVaultStatePubkeys.values());
    const accountInfos = await this.fetchJupVaultStatesChunked(statePubkeys);

    const states: Array<{ publicKey: PublicKey; account: any }> = [];
    accountInfos.forEach((info, idx) => {
      if (!info) return;
      try {
        const decoded = program.coder.accounts.decode("vaultState", info.data);
        states.push({ publicKey: statePubkeys[idx], account: decoded });
      } catch {
        // Skip invalid account
      }
    });

    const preStaged: JupiterLendCandidate[] = [];
    const liquidatable: JupiterLendCandidate[] = [];
    let vaultsScanned = 0;
    let lowestHf: number | null = null;
    const now = Date.now();

    // Stalest first, so a capped refresh budget still cycles through every vault.
    const orderedStates = states.slice().sort((a, b) => {
      const ta = this.jupVaultMetaCache.get(a.account.vaultId)?.cachedOracleFetchedAt ?? 0;
      const tb = this.jupVaultMetaCache.get(b.account.vaultId)?.cachedOracleFetchedAt ?? 0;
      return ta - tb;
    });
    let oracleRefreshBudget = JUPITER_ORACLE_REFRESH_PER_SCAN;

    for (const s of orderedStates) {
      const state = s.account;
      const meta = this.jupVaultMetaCache.get(state.vaultId);
      if (!meta) continue;
      vaultsScanned += 1;

      if (state.topmostTick === INIT_TICK || state.totalBorrow.isZero()) {
        continue;
      }

      // Track live borrow/supply exchange price drift rate for the 500ms accrual sniper
      const supplyEx = Number(state.vaultSupplyExchangePrice.toString());
      const borrowEx = Number(state.vaultBorrowExchangePrice.toString());
      if (supplyEx > 0 && borrowEx > 0) {
        const currentRatio = borrowEx / supplyEx;
        if (meta.lastExchangeRatio && meta.lastExchangeRatioAt && now > meta.lastExchangeRatioAt) {
          const dtYears = (now - meta.lastExchangeRatioAt) / 1000 / SECONDS_PER_YEAR;
          if (dtYears > 0) {
            const relDrift = (currentRatio - meta.lastExchangeRatio) / meta.lastExchangeRatio / dtYears;
            if (Number.isFinite(relDrift) && relDrift > 0) {
              meta.observedNetDriftApr = Math.min(2.0, Math.max(0.02, relDrift));
            }
          }
        }
        meta.lastExchangeRatio = currentRatio;
        meta.lastExchangeRatioAt = now;
      }

      const isHotVault = (meta.lastObservedHf ?? 99) < 1.05;
      const cacheFresh =
        meta.cachedOraclePriceLiquidate !== undefined &&
        meta.cachedOracleFetchedAt !== undefined &&
        now - meta.cachedOracleFetchedAt < JUPITER_ORACLE_CACHE_MS;

      let oraclePriceLiquidate = meta.cachedOraclePriceLiquidate;
      const wantsOracleRefresh = !cacheFresh || isHotVault;
      if (wantsOracleRefresh && (isHotVault || oracleRefreshBudget > 0)) {
        if (!isHotVault) oracleRefreshBudget -= 1;
        const oracleData = await this.rpcManager
          .withReadConnection(`jupOracle-${meta.vaultId}`, (connection) =>
            readOraclePrice({
              connection,
              signer: this.config.wallet.publicKey,
              oracle: meta.oracle,
            })
          )
          .catch(() => null);
        if (oracleData) {
          oraclePriceLiquidate = oracleData.oraclePriceLiquidate;
          meta.cachedOraclePriceLiquidate = oraclePriceLiquidate;
          meta.cachedOracleSources = oracleData.oracleSources.map((s) => s.source.toBase58());
          meta.cachedOracleFetchedAt = now;
        }
      }

      if (!oraclePriceLiquidate) continue;

      const liquidationRatio = new Decimal(oraclePriceLiquidate.toString())
        .mul(JUPITER_Q48)
        .div(JUPITER_ORACLE_SCALE);
      const liquidationThresholdRatio = liquidationRatio
        .mul(meta.liquidationThreshold)
        .div(1000);
      if (liquidationThresholdRatio.lte(0)) continue;

      const liquidationTick = getTickAtRatio(
        new BN(liquidationThresholdRatio.floor().toFixed(0))
      );
      const topmostRatio = new Decimal(getRatioAtTick(state.topmostTick).toString());
      if (topmostRatio.lte(0)) continue;

      // Jupiter tick ratio = debt / collateral (higher tick = higher LTV = unhealthier).
      // Health factor = liquidationThresholdRatio / topmostRatio.
      const healthFactor = liquidationThresholdRatio.div(topmostRatio).toNumber();
      meta.lastObservedHf = healthFactor;
      if (lowestHf === null || healthFactor < lowestHf) {
        lowestHf = healthFactor;
      }
      if (healthFactor >= this.config.nearLiquidationHf) {
        continue;
      }

      const supplyInfo = this.resolveJupVaultTokenInfo(
        meta.supplyToken.toBase58(),
        meta.supplyDecimals
      );
      const borrowInfo = getAllowedToken(meta.borrowToken.toBase58());
      if (!supplyInfo || !borrowInfo) continue;
      const bonusPct = meta.liquidationPenalty / 10; // e.g. 50 -> 5.0%
      const lookupTableAddresses = meta.lookupTable.equals(PublicKey.default)
        ? []
        : [meta.lookupTable];

      const isReady =
        healthFactor < this.config.liquidatableHf || state.topmostTick >= liquidationTick;

      if (!isReady) {
        preStaged.push({
          protocol: "JupiterLend",
          targetId: `jup-vault-${meta.vaultId}-tick-${state.topmostTick}`,
          status: "PRE_STAGED",
          healthFactor,
          debtMint: borrowInfo.mint,
          debtSymbol: borrowInfo.symbol,
          debtDecimals: meta.borrowDecimals,
          collateralMint: supplyInfo.mint,
          collateralSymbol: supplyInfo.symbol,
          collateralDecimals: meta.supplyDecimals,
          repayAmountRaw: 0n,
          repayUsd: 0,
          expectedCollateralRaw: 0n,
          expectedCollateralUsd: 0,
          liquidationBonusPct: bonusPct,
          detectedAtMs: Date.now(),
          jupiterVaultId: meta.vaultId,
          jupiterMarket: this.config.jupiterLendMarket,
          vaultStatePubkey: s.publicKey,
          topTick: state.topmostTick,
          liquidationTick,
          lookupTableAddresses,
        });
        continue;
      }

      // Query exact liquidatable size via simulateLiquidate
      const simLiquidations = await this.rpcManager
        .withReadConnection(`jupSimLiq-${meta.vaultId}`, (connection) =>
          getLiquidations({
            vaultId: meta.vaultId,
            connection,
            signer: this.config.wallet.publicKey,
            market: this.config.jupiterLendMarket,
          })
        )
        .catch(() => []);

      if (simLiquidations.length === 0) continue;

      const debtPriceUsd = this.estimateTokenUsdPrice(borrowInfo.mint, borrowInfo.isStableUsd);
      const colPriceUsd = this.estimateTokenUsdPrice(supplyInfo.mint, supplyInfo.isStableUsd);
      if (debtPriceUsd <= 0) continue;

      // Sum total liquidatable debt across ticks returned by the vault liquidation simulation
      let totalAmtIn = 0n;
      let totalAmtOut = 0n;
      for (const item of simLiquidations) {
        totalAmtIn += BigInt(item.amtIn);
        totalAmtOut += BigInt(item.amtOut);
      }
      if (totalAmtIn === 0n || totalAmtOut === 0n) continue;

      const totalRepayHuman = Number(totalAmtIn) / 10 ** meta.borrowDecimals;
      const totalRepayUsd = totalRepayHuman * debtPriceUsd;
      if (totalRepayUsd < this.config.minDebtUsd) continue;

      // Cap partial liquidation to MAX_DEBT_USD if vault liquidatable chunk is larger
      let repayAmountRaw = totalAmtIn;
      let expectedCollateralRaw = totalAmtOut;
      let repayUsd = totalRepayUsd;

      if (totalRepayUsd > this.config.maxDebtUsd) {
        const scale = this.config.maxDebtUsd / totalRepayUsd;
        repayAmountRaw = BigInt(Math.floor(Number(totalAmtIn) * scale));
        expectedCollateralRaw = BigInt(Math.floor(Number(totalAmtOut) * scale));
        repayUsd = this.config.maxDebtUsd;
      }

      const expectedCollateralHuman = Number(expectedCollateralRaw) / 10 ** meta.supplyDecimals;
      const expectedCollateralUsd =
        colPriceUsd > 0 ? expectedCollateralHuman * colPriceUsd : repayUsd * (1 + bonusPct / 100);

      liquidatable.push({
        protocol: "JupiterLend",
        targetId: `jup-vault-${meta.vaultId}-tick-${state.topmostTick}`,
        status: "LIQUIDATABLE",
        healthFactor,
        debtMint: borrowInfo.mint,
        debtSymbol: borrowInfo.symbol,
        debtDecimals: meta.borrowDecimals,
        collateralMint: supplyInfo.mint,
        collateralSymbol: supplyInfo.symbol,
        collateralDecimals: meta.supplyDecimals,
        repayAmountRaw,
        repayUsd,
        expectedCollateralRaw,
        expectedCollateralUsd,
        liquidationBonusPct: bonusPct,
        detectedAtMs: Date.now(),
        jupiterVaultId: meta.vaultId,
        jupiterMarket: this.config.jupiterLendMarket,
        vaultStatePubkey: s.publicKey,
        topTick: state.topmostTick,
        liquidationTick,
        lookupTableAddresses,
      });
    }

    return { vaultsScanned, lowestHf, preStaged, liquidatable };
  }

  private async refreshAllowlistPricesFromJupiterQuote(): Promise<void> {
    const usdcMint = USDC_MINT.toBase58();
    await Promise.all(
      Object.values(ALLOWED_TOKENS).map(async (token) => {
        if (token.isStableUsd) {
          this.jupTokenPricesUsd.set(token.mint, 1.0);
          return;
        }
        try {
          const oneUnit = BigInt(10 ** token.decimals).toString();
          const qs = new URLSearchParams({
            inputMint: token.mint,
            outputMint: usdcMint,
            amount: oneUnit,
            slippageBps: "50",
          });
          const res = await fetch(`${this.config.jupiterSwapApiUrl}/quote?${qs.toString()}`);
          if (!res.ok) return;
          const data = (await res.json()) as { outAmount?: string };
          if (data.outAmount) {
            const usd = Number(data.outAmount) / 1e6;
            if (Number.isFinite(usd) && usd > 0) {
              this.jupTokenPricesUsd.set(token.mint, usd);
            }
          }
        } catch {
          // Fallback to Kamino reserve oracle price
        }
      })
    );
  }

  private estimateTokenUsdPrice(mint: string, isStableUsd: boolean): number {
    const cached = this.jupTokenPricesUsd.get(mint);
    if (cached && cached > 0) return cached;
    if (isStableUsd) return 1.0;

    // Fallback check across loaded Kamino markets if available
    for (const state of this.kaminoMarkets.values()) {
      const reserve = state.market.getFloatRateReserveByMint(address(mint));
      if (reserve && reserve.hasValidOraclePrice()) {
        return reserve.getOracleMarketPrice().toNumber();
      }
    }
    return 0;
  }

  // ---------------------------------------------------------------------------
  // Kamino Scanner (Two-Tier: Periodic Discovery + 3s Hot-Watchlist Poll)
  // ---------------------------------------------------------------------------

  private async ensureKaminoMarket(marketAddr: string): Promise<KaminoMarketState | null> {
    const now = Date.now();
    const existing = this.kaminoMarkets.get(marketAddr);

    if (!existing) {
      const readKitRpc = createSolanaRpc(this.rpcManager.getReadRpcUrl());
      const market = await KaminoMarket.load(
        readKitRpc,
        address(marketAddr),
        DEFAULT_RECENT_SLOT_DURATION_MS
      );
      if (!market) {
        console.warn(`[Scanner:Kamino] Market not found: ${marketAddr}`);
        return null;
      }
      const isExtra = this.extraKaminoMarketNames.has(marketAddr);
      const defaultName =
        marketAddr === KAMINO_DEFAULT_MAIN_MARKET
          ? "Kamino Main"
          : marketAddr === KAMINO_JLP_MARKET
            ? "Kamino JLP"
            : `Kamino (${marketAddr.slice(0, 6)})`;
      const created: KaminoMarketState = {
        marketAddress: marketAddr,
        marketName: this.extraKaminoMarketNames.get(marketAddr) ?? defaultName,
        isExtraMarket: isExtra,
        market,
        lastReloadMs: now,
        lastDiscoveryMs: 0,
        nextDiscoveryAtMs: this.extraKaminoStaggerMs.get(marketAddr) ?? 0,
        totalIndexedAccounts: 0,
        isDiscovering: false,
        watchlistPubkeys: new Set<Address>(),
        coldWatchlistPubkeys: new Set<Address>(),
        coldCursor: 0,
        hasCompletedFullSweep: false,
      };
      this.kaminoMarkets.set(marketAddr, created);
      return created;
    }

    if (now - existing.lastReloadMs > KAMINO_MARKET_REFRESH_INTERVAL_MS && !existing.isDiscovering) {
      let reloaded = false;
      for (let attempt = 1; attempt <= 2 && !reloaded; attempt++) {
        try {
          if (existing.market.reserves.size > 0) {
            // Targeted getMultipleAccounts on known reserve addresses (avoids deprioritized getProgramAccounts on large markets like CqAoLu)
            await this.rpcManager.withReadKitRpc(
              `kaminoLoadReserves-${marketAddr.slice(0, 6)}`,
              async () => {
                await existing.market.loadReserves();
              }
            );
            reloaded = true;
          } else {
            // Fallback: paginated getProgramAccountsV2 for Reserve accounts belonging to this market
            const reserveRes = await this.rpcManager.getProgramAccountsV2({
              programId: existing.market.programId.toString(),
              dataSlice: { offset: 0, length: 0 },
              filters: [
                { memcmp: { offset: 32, bytes: marketAddr, encoding: "base58" } },
              ],
            });
            for (const acc of reserveRes.accounts) {
              await existing.market.reloadSingleReserve(address(acc.pubkey));
            }
            reloaded = true;
          }
        } catch (err) {
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 750));
          } else {
            console.warn(
              `[Scanner:Kamino] Market reload skipped for ${marketAddr.slice(0, 6)} (keeping cached reserves):`,
              err instanceof Error ? err.message : String(err)
            );
          }
        }
      }
      existing.lastReloadMs = now;
    }

    return existing;
  }

  private async scanKamino(): Promise<{
    obligationsTracked: number;
    lowestHf: number | null;
    preStaged: KaminoCandidate[];
    liquidatable: KaminoCandidate[];
  }> {
    const preStaged: KaminoCandidate[] = [];
    const liquidatable: KaminoCandidate[] = [];
    let obligationsTracked = 0;
    let lowestHf: number | null = null;
    let latestInstant: LedgerInstant | null = null;
    const loadedStates: KaminoMarketState[] = [];

    const allMarketAddresses = [
      ...this.config.kaminoMarketAddresses,
      ...this.extraKaminoMarketAddresses,
    ];
    for (const marketAddr of allMarketAddresses) {
      const state = await this.ensureKaminoMarket(marketAddr);
      if (!state) continue;
      loadedStates.push(state);
    }

    if (loadedStates.length === 0) {
      return { obligationsTracked: 0, lowestHf: null, preStaged: [], liquidatable: [] };
    }
    this.loadKaminoWatchlistFromDisk();

    const now = Date.now();
    latestInstant = await this.rpcManager.withReadKitRpc("kaminoLedgerInstant", async (rpc) => {
      try {
        return await getCurrentLedgerInstant(rpc, "confirmed");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("Block not available for slot")) {
          await new Promise((r) => setTimeout(r, 500));
          return await getCurrentLedgerInstant(rpc, "confirmed");
        }
        throw err;
      }
    });

    // Sequence background discovery one market at a time (starting with smaller isolated markets)
    // so multi-market indexing never triggers 429 bursts.
    if (!this.kaminoDiscoveryInFlight) {
      const pendingMarkets = loadedStates
        .filter(
          (s) =>
            !s.isDiscovering &&
            now >= s.nextDiscoveryAtMs &&
            now - s.lastDiscoveryMs > KAMINO_DISCOVERY_INTERVAL_MS
        )
        .sort((a, b) => {
          // Seed the biggest market first: it holds most of the near-liquidation band.
          if (a.lastDiscoveryMs === 0 && b.lastDiscoveryMs === 0) {
            const aMain = a.marketAddress === "7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF" ? 1 : 0;
            const bMain = b.marketAddress === "7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF" ? 1 : 0;
            if (aMain !== bMain) return bMain - aMain;
            const aJlp = a.marketAddress === "DxXdAyU3kCjnyggvHmY5nAwg5cRbbmdyX3npfDMjjMek" ? 1 : 0;
            const bJlp = b.marketAddress === "DxXdAyU3kCjnyggvHmY5nAwg5cRbbmdyX3npfDMjjMek" ? 1 : 0;
            return bJlp - aJlp;
          }
          return a.lastDiscoveryMs - b.lastDiscoveryMs;
        });

      const nextToDiscover = pendingMarkets[0];
      if (nextToDiscover) {
        this.kaminoDiscoveryInFlight = true;
        nextToDiscover.isDiscovering = true;
        const instantSnapshot = latestInstant;
        void this.discoverKaminoWatchlist(nextToDiscover, instantSnapshot)
          .then(() => {
            nextToDiscover.lastDiscoveryMs = Date.now();
          })
          .catch((err) => {
            // Retry a failed sweep in 2 minutes instead of waiting a full hour.
            nextToDiscover.nextDiscoveryAtMs = Date.now() + 120_000;
            console.warn(
              `[Scanner:Kamino] Background discovery error (${nextToDiscover.marketAddress.slice(0, 8)}), retry in 2m:`,
              err instanceof Error ? err.message : String(err)
            );
          })
          .finally(() => {
            nextToDiscover.isDiscovering = false;
            this.kaminoDiscoveryInFlight = false;
            this.persistKaminoWatchlist(true);
          });
      }
    }

    for (const state of loadedStates) {
      const hot = Array.from(state.watchlistPubkeys);
      const cold = Array.from(state.coldWatchlistPubkeys);
      obligationsTracked += hot.length + cold.length;

      // Re-price the hot tier fully on every scan, plus a rotating slice of the near tier.
      const coldSlice: Address[] = [];
      if (cold.length > 0) {
        const take = Math.min(COLD_HYDRATE_PER_SCAN, cold.length);
        for (let i = 0; i < take; i++) {
          coldSlice.push(cold[(state.coldCursor + i) % cold.length]);
        }
        state.coldCursor = (state.coldCursor + take) % cold.length;
      }
      const watchlist = [...hot, ...coldSlice];
      if (watchlist.length === 0) continue;

      for (const batch of chunks(watchlist, 100)) {
        const hydrated = await this.fetchAndHydrateObligations(state.market, batch, latestInstant);
        for (const obligation of hydrated) {
          const ltv = obligation.noBfLoanToValue().toNumber();
          const unhealthyLtv = obligation.liquidationLtv().toNumber();
          const totalDebtUsd = obligation.getBorrowedMarketValue().toNumber();
          const hf = ltv > 0 && unhealthyLtv > 0 ? unhealthyLtv / ltv : 99;
          const obKey = obligation.obligationAddress;
          if (totalDebtUsd >= this.config.minDebtUsd && (lowestHf === null || hf < lowestHf)) {
            lowestHf = hf;
          }

          const candidate = this.evaluateKaminoObligation(state, obligation, latestInstant);
          if (candidate) {
            if (candidate.status === "LIQUIDATABLE") {
              liquidatable.push(candidate);
            } else {
              preStaged.push(candidate);
            }
          }

          // Tier maintenance: promote on approach, demote as it drifts away, forget beyond the band.
          if (totalDebtUsd < this.config.minDebtUsd * 0.5 || hf >= HOT_WATCHLIST_HF_THRESHOLD) {
            state.watchlistPubkeys.delete(obKey);
            state.coldWatchlistPubkeys.delete(obKey);
          } else if (hf < HOT_PROMOTE_HF) {
            state.watchlistPubkeys.add(obKey);
            state.coldWatchlistPubkeys.delete(obKey);
          } else {
            state.watchlistPubkeys.delete(obKey);
            state.coldWatchlistPubkeys.add(obKey);
          }
        }
      }
    }

    this.persistKaminoWatchlist();
    // Hot-watch subscriptions and ALT pre-warm only need the closest few.
    preStaged.sort((a, b) => a.healthFactor - b.healthFactor);
    return {
      obligationsTracked,
      lowestHf,
      preStaged: preStaged.slice(0, 40),
      liquidatable,
    };
  }

  // ---------------------------------------------------------------------------
  // Interest-Accrual Liquidation Sniper (500ms in-memory projection loop)
  // ---------------------------------------------------------------------------

  private syncAccrualWatchlist(preStaged: LiquidationCandidate[]): void {
    const next = new Map<string, AccrualWatchItem>();
    const now = Date.now();

    for (const candidate of preStaged) {
      if (
        candidate.healthFactor < ACCRUAL_WATCH_MIN_HF ||
        candidate.healthFactor > ACCRUAL_WATCH_MAX_HF
      ) {
        continue;
      }

      const annualNetDriftRate = this.estimateAnnualDriftRate(candidate);
      const prev = this.accrualWatchlist.get(candidate.targetId);

      next.set(candidate.targetId, {
        candidate,
        baselineMs: now,
        annualNetDriftRate,
        lastTriggeredMs: prev?.lastTriggeredMs ?? 0,
      });
    }

    this.accrualWatchlist = next;
  }

  private estimateAnnualDriftRate(candidate: LiquidationCandidate): number {
    if (candidate.protocol === "JupiterLend") {
      const meta = this.jupVaultMetaCache.get(candidate.jupiterVaultId);
      return meta?.observedNetDriftApr ?? 0.08;
    }

    // Kamino: compute BF-weighted annual borrow APR across active borrows
    const instant = {
      slot: candidate.currentSlot as never,
      blockTime: candidate.currentBlockTime as never,
    };
    let totalBfUsd = 0;
    let weightedApr = 0;

    for (const b of candidate.obligation.getBorrows()) {
      const reserve = candidate.kaminoMarket.getReserveByAddress(b.reserveAddress);
      if (!reserve) continue;
      const bf = reserve.getBorrowFactor().toNumber();
      const bfUsd = b.marketValueRefreshed.toNumber() * bf;
      if (bfUsd <= 0) continue;

      let apr = 0.08;
      try {
        apr = Math.max(0.01, reserve.calculateBorrowAPR(instant, 0));
      } catch {
        apr = 0.08;
      }
      totalBfUsd += bfUsd;
      weightedApr += bfUsd * apr;
    }

    return totalBfUsd > 0 ? weightedApr / totalBfUsd : 0.08;
  }

  private async runAccrualSniperTick(): Promise<void> {
    this.lastAccrualTickAtMs = Date.now();
    if (this.accrualTickBusy || !this.onHotLiquidationCb || this.accrualWatchlist.size === 0) {
      return;
    }
    this.accrualTickBusy = true;

    try {
      const now = Date.now();
      for (const item of this.accrualWatchlist.values()) {
        if (now - item.lastTriggeredMs < 2000) continue;

        const elapsedSec = Math.max(0, (now - item.baselineMs) / 1000);
        const accrualFactor = 1 + item.annualNetDriftRate * (elapsedSec / SECONDS_PER_YEAR);
        const projectedHf = item.candidate.healthFactor / accrualFactor;

        if (projectedHf < this.config.liquidatableHf) {
          item.lastTriggeredMs = now;
          const ready = await this.reevaluatePreStagedCandidate(item.candidate).catch(() => null);
          if (ready) {
            console.log(
              `[AccrualSniper] ${ready.targetId} crossed HF=${ready.healthFactor.toFixed(5)} < ${this.config.liquidatableHf} via accrued interest (proj=${projectedHf.toFixed(5)}) -> executing!`
            );
            await this.onHotLiquidationCb(ready);
          }
        }
      }
    } finally {
      this.accrualTickBusy = false;
    }
  }

  private kaminoWatchlistFile(): string {
    return path.join(process.cwd(), "kamino-watchlist.json");
  }

  /**
   * A warm Kamino index used to die with the process: every restart re-scanned ~50k obligations
   * blind for 10-30 minutes. Reload the saved watchlist and slot so discovery resumes with an
   * incremental `changedSinceSlot` sweep instead.
   */
  private loadKaminoWatchlistFromDisk(): void {
    if (this.kaminoWatchlistLoaded) return;
    this.kaminoWatchlistLoaded = true;
    const file = this.kaminoWatchlistFile();

    let parsed: any;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return;
    }
    if (!parsed || parsed.version !== 1 || !parsed.markets || typeof parsed.markets !== "object") {
      return;
    }

    // A saved slot older than 15 minutes would make the "changed since" sweep blind to
    // everything that moved meanwhile, so force a full re-index instead.
    const savedAtMs = typeof parsed.savedAtMs === "number" ? parsed.savedAtMs : 0;
    const slotStillFresh = savedAtMs > 0 && Date.now() - savedAtMs < 900_000;

    let restored = 0;
    for (const [addr, entry] of Object.entries<any>(parsed.markets)) {
      const state = this.kaminoMarkets.get(addr);
      if (!state || !entry) continue;
      if (
        slotStillFresh &&
        typeof entry.lastScannedSlot === "number" &&
        entry.lastScannedSlot > 0
      ) {
        state.lastScannedSlot = entry.lastScannedSlot;
        state.hasCompletedFullSweep = true;
      }
      if (typeof entry.totalIndexedAccounts === "number") {
        state.totalIndexedAccounts = entry.totalIndexedAccounts;
      }
      if (Array.isArray(entry.pubkeys)) {
        for (const pk of entry.pubkeys) {
          if (typeof pk === "string" && pk.length > 0) {
            state.watchlistPubkeys.add(address(pk));
          }
        }
      }
      if (Array.isArray(entry.coldPubkeys)) {
        for (const pk of entry.coldPubkeys) {
          if (typeof pk === "string" && pk.length > 0) {
            state.coldWatchlistPubkeys.add(address(pk));
          }
        }
      }
      restored += state.watchlistPubkeys.size + state.coldWatchlistPubkeys.size;
    }

    if (restored > 0) {
      console.log(
        `[Scanner:Kamino] Restored ${restored} watchlist target(s) from ${file}; discovery resumes incrementally.`
      );
    }
  }

  private persistKaminoWatchlist(force = false): void {
    const now = Date.now();
    if (!force && now - this.kaminoWatchlistPersistedAtMs < 30_000) return;
    this.kaminoWatchlistPersistedAtMs = now;

    const markets: Record<
      string,
      {
        lastScannedSlot?: number;
        totalIndexedAccounts: number;
        pubkeys: string[];
        coldPubkeys: string[];
      }
    > = {};
    for (const [addr, state] of this.kaminoMarkets.entries()) {
      if (
        state.watchlistPubkeys.size === 0 &&
        state.coldWatchlistPubkeys.size === 0 &&
        state.totalIndexedAccounts === 0
      ) {
        continue;
      }
      markets[addr] = {
        lastScannedSlot: state.lastScannedSlot,
        totalIndexedAccounts: state.totalIndexedAccounts,
        pubkeys: Array.from(state.watchlistPubkeys),
        coldPubkeys: Array.from(state.coldWatchlistPubkeys),
      };
    }

    const file = this.kaminoWatchlistFile();
    try {
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, savedAtMs: now, markets }));
      fs.renameSync(tmp, file);
    } catch (err) {
      console.warn(
        `[Scanner:Kamino] Watchlist persist failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async discoverKaminoWatchlist(
    state: KaminoMarketState,
    instant: LedgerInstant
  ): Promise<void> {
    const market = state.market;
    const hasDebtOffset = Obligation.layout.offsetOf("hasDebt");
    const filters: Array<
      | { dataSize: number }
      | { memcmp: { offset: number; bytes: string; encoding?: "base58" | "base64" } }
    > = [
      { dataSize: Obligation.layout.span + 8 },
      {
        memcmp: {
          offset: 32,
          bytes: market.address.toString(),
          encoding: "base58",
        },
      },
      ...(hasDebtOffset !== undefined
        ? [
            {
              memcmp: {
                offset: 8 + hasDebtOffset,
                bytes: bs58.encode(Uint8Array.from([1])),
                encoding: "base58" as const,
              },
            },
          ]
        : []),
    ];

    // The first sweep of a process must read every obligation: an incremental sweep from a
    // restored slot returns a handful of accounts and leaves the near-liquidation band empty.
    const isIncremental =
      state.hasCompletedFullSweep && state.lastScannedSlot !== undefined && state.lastScannedSlot > 0;
    const v2Res = await this.rpcManager.getProgramAccountsV2({
      programId: market.programId.toString(),
      filters,
      dataSlice: { offset: 0, length: 0 },
      changedSinceSlot: isIncremental ? state.lastScannedSlot : undefined,
      limit: 2500,
    });
    state.lastScannedSlot = v2Res.slot;

    const allPubkeys = v2Res.accounts.map((entry) => address(entry.pubkey));
    if (allPubkeys.length === 0) {
      if (isIncremental) {
        console.log(
          `[Scanner:Kamino] Incremental refresh (${state.market.getName()}): 0 modified obligations since slot ${state.lastScannedSlot}.`
        );
      }
      return;
    }

    const batches = chunks(allPubkeys, 50);
    if (!isIncremental) {
      state.totalIndexedAccounts = allPubkeys.length;
    } else if (state.totalIndexedAccounts === 0) {
      state.totalIndexedAccounts = allPubkeys.length;
    }
    const privatePoolCount = Math.max(1, this.rpcManager.getPrivateReadPoolSize());
    const batchDelayMs =
      privatePoolCount === 1 ? 1000 : Math.max(350, Math.floor(1000 / privatePoolCount));
    console.log(
      `[Scanner:Kamino] ${isIncremental ? "Incremental indexing" : "Indexing"} ${allPubkeys.length} active-debt obligations in ${state.market.getName()} (${state.marketAddress.slice(0, 6)}..., ${batches.length} batches, ${batchDelayMs}ms pacing across ${privatePoolCount} private RPC(s))...`
    );

    // Process in batches of 100 rotated across the free RPC pool; add hot targets incrementally
    for (let b = 0; b < batches.length; b++) {
      const batch = batches[b];
      // Never drop a batch on the first error: retry, then park it in the near
      // tier so the next cold rotation re-prices it instead of waiting for a
      // full re-sweep.
      let obligations: KaminoObligation[] = [];
      let batchIndexed = false;
      for (let attempt = 0; attempt < 3 && !batchIndexed; attempt++) {
        if (attempt > 0) {
          await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
        }
        try {
          obligations = await this.fetchAndHydrateObligations(market, batch, instant);
          batchIndexed = true;
        } catch (err) {
          console.warn(
            `[Scanner:Kamino] Discovery batch retry ${attempt + 1}/3:`,
            err instanceof Error ? err.message : String(err)
          );
        }
      }
      if (!batchIndexed) {
        for (const pk of batch) state.coldWatchlistPubkeys.add(pk);
        console.warn(
          `[Scanner:Kamino] Discovery batch parked in near tier (${batch.length} accounts).`
        );
      }

      for (const ob of obligations) {
        const totalBorrowUsd = ob.getBorrowedMarketValue().toNumber();
        if (totalBorrowUsd < this.config.minDebtUsd * 0.7 || totalBorrowUsd > this.config.maxDebtUsd * 1.4) {
          continue;
        }
        const ltv = ob.noBfLoanToValue().toNumber();
        const unhealthyLtv = ob.liquidationLtv().toNumber();
        if (ltv <= 0 || unhealthyLtv <= 0) continue;

        const hf = unhealthyLtv / ltv;
        if (hf >= HOT_WATCHLIST_HF_THRESHOLD) continue;

        // Only track obligations that have at least one eligible collateral + debt pair
        if (this.findBestAllowedKaminoPair(market, ob, this.config.allowExtraMarketTokens && state.isExtraMarket)) {
          if (hf < HOT_PROMOTE_HF) {
            state.watchlistPubkeys.add(ob.obligationAddress);
          } else {
            state.coldWatchlistPubkeys.add(ob.obligationAddress);
          }
        }
      }

      if ((b + 1) % 50 === 0 || b === batches.length - 1) {
        console.log(
          `[Scanner:Kamino] Discovery progress ${b + 1}/${batches.length} batches | Hot watchlist: ${state.watchlistPubkeys.size}`
        );
      }
      // Adaptive pacing so free-tier RPCs never hit 429 rate-limit loops
      await new Promise((resolve) => setTimeout(resolve, batchDelayMs));
    }

    if (!isIncremental) state.hasCompletedFullSweep = true;
    console.log(
      `[Scanner:Kamino] Discovery complete for ${state.marketAddress.slice(0, 8)}...: ${allPubkeys.length} total accounts, ${state.watchlistPubkeys.size} hot + ${state.coldWatchlistPubkeys.size} near watchlist targets (HF < ${HOT_WATCHLIST_HF_THRESHOLD}).`
    );
  }

  public getAccrualWatchlistSize(): number {
    return this.accrualWatchlist.size;
  }

  private async fetchAndHydrateObligations(
    market: KaminoMarket,
    pubkeys: Address[],
    instant: LedgerInstant
  ): Promise<KaminoObligation[]> {
    // Start at or below any provider cap already learned, so a rejected
    // 50-account request is not re-sent on every discovery pass.
    const learnedCap = this.rpcManager.getLearnedAccountCap("kaminoFetchObligations");
    if (learnedCap !== null && pubkeys.length > learnedCap) {
      const merged: KaminoObligation[] = [];
      for (const part of chunks(pubkeys, Math.max(1, learnedCap))) {
        for (const ob of await this.fetchAndHydrateObligations(market, part, instant)) {
          merged.push(ob);
        }
      }
      return merged;
    }

    try {
      return await this.hydrateObligationsStrict(market, pubkeys, instant);
    } catch (err) {
      return this.recoverHydrationBatch(market, pubkeys, instant, err);
    }
  }

  /**
   * A failed hydration batch used to be dropped entirely, which lost those
   * obligations on cold start when a provider rejects large
   * getMultipleAccounts calls. Split into smaller chunks and retry once with
   * backoff so discovery still indexes every active obligation.
   */
  private async recoverHydrationBatch(
    market: KaminoMarket,
    pubkeys: Address[],
    instant: LedgerInstant,
    firstErr: unknown
  ): Promise<KaminoObligation[]> {
    const splitAccounts = 25;
    const minSplitAccounts = 5;
    if (pubkeys.length <= 1) throw firstErr;

    const reason = firstErr instanceof Error ? firstErr.message : String(firstErr);
    // Some providers cap getMultipleAccounts inputs ("max 5"); honour that cap
    // directly instead of halving repeatedly, which costs extra round-trips.
    const reportedCap = Number(/max\s+(\d+)/i.exec(reason)?.[1]);
    const size =
      Number.isFinite(reportedCap) && reportedCap >= 1
        ? Math.min(splitAccounts, Math.floor(reportedCap))
        : Math.min(
            splitAccounts,
            Math.max(minSplitAccounts, Math.ceil(pubkeys.length / 2))
          );
    if (size >= pubkeys.length) throw firstErr;
    const parts = chunks(pubkeys, size);
    const merged: KaminoObligation[] = [];
    let recovered = 0;
    let failed = 0;
    let lastErr: unknown = firstErr;

    for (const part of parts) {
      let hydrated: KaminoObligation[] | null = null;
      for (let attempt = 0; attempt < 2 && hydrated === null; attempt++) {
        if (attempt > 0) {
          await new Promise((resolve) =>
            setTimeout(resolve, 200 + Math.floor(Math.random() * 150))
          );
        }
        try {
          hydrated = await this.fetchAndHydrateObligations(market, part, instant);
        } catch (err) {
          lastErr = err;
        }
      }
      if (hydrated) {
        recovered += part.length;
        for (const ob of hydrated) merged.push(ob);
      } else {
        failed += part.length;
      }
    }

    console.warn(
      `[Scanner:Kamino] Hydration split ${pubkeys.length} -> ${parts.length}x${size} after "${reason}" | recovered=${recovered} failed=${failed}${
        failed > 0 && lastErr instanceof Error ? ` | lastErr="${lastErr.message}"` : ""
      }`
    );
    return merged;
  }

  private async hydrateObligationsStrict(
    market: KaminoMarket,
    pubkeys: Address[],
    instant: LedgerInstant
  ): Promise<KaminoObligation[]> {
    const accountsRes = await this.rpcManager.withReadKitRpc("kaminoFetchObligations", (rpc) =>
      rpc.getMultipleAccounts(pubkeys, { encoding: "base64" }).send()
    );

    const collateralExchangeRates = new Map<Address, Decimal>();
    const cumulativeBorrowRates = new Map<Address, Decimal>();
    const out: KaminoObligation[] = [];

    for (let i = 0; i < accountsRes.value.length; i++) {
      const raw = accountsRes.value[i];
      if (!raw) continue;
      try {
        const dataBuf = Buffer.from(raw.data[0], "base64");
        const decoded = Obligation.decode(dataBuf);
        if (decoded.hasDebt === 0) continue;

        KaminoObligation.addRatesForObligation(
          market,
          decoded.deposits,
          decoded.borrows,
          collateralExchangeRates,
          cumulativeBorrowRates,
          instant
        );

        const hydrated = new KaminoObligation(
          market,
          pubkeys[i],
          decoded,
          collateralExchangeRates,
          cumulativeBorrowRates
        );
        out.push(hydrated);
      } catch {
        // Ignore malformed or obsolete obligation accounts
      }
    }

    return out;
  }

  /** Throttled one-line reason for why a near-threshold Kamino target was dropped. */
  private readonly kaminoDropLogAt = new Map<string, number>();

  private noteKaminoDrop(obligationAddress: string, healthFactor: number, reason: string): void {
    if (healthFactor > 1.05) return;
    const key = `${obligationAddress}|${reason}`;
    const now = Date.now();
    const last = this.kaminoDropLogAt.get(key);
    if (last !== undefined && now - last < 60_000) return;
    if (this.kaminoDropLogAt.size > 5000) this.kaminoDropLogAt.clear();
    this.kaminoDropLogAt.set(key, now);
    console.log(
      `[Filter:Kamino] drop ${obligationAddress.slice(0, 8)}... hf=${healthFactor.toFixed(4)} reason=${reason}`
    );
  }

  private findBestAllowedKaminoPair(
    market: KaminoMarket,
    obligation: KaminoObligation,
    allowUnlisted = false
  ): {
    borrowReserve: KaminoReserve;
    depositReserve: KaminoReserve;
    borrowAmountLamports: Decimal;
    borrowUsd: number;
    depositUsd: number;
  } | null {
    const usdcAddr = USDC_MINT.toBase58();
    const borrows = obligation.getBorrows();
    const deposits = obligation.getDeposits();
    if (borrows.length === 0 || deposits.length === 0) return null;

    let bestBorrow: { reserve: KaminoReserve; amount: Decimal; usd: number } | null = null;
    for (const b of borrows) {
      const mintStr = b.mintAddress.toString();
      if (!allowUnlisted && !isAllowedTokenMint(mintStr)) continue;
      const reserve = market.getReserveByAddress(b.reserveAddress);
      if (!reserve || !reserve.hasValidOraclePrice()) continue;
      const usd = b.marketValueRefreshed.toNumber();
      if (usd <= 0) continue;

      const isUsdc = mintStr === usdcAddr;
      const bestIsUsdc = bestBorrow?.reserve.getLiquidityMint().toString() === usdcAddr;
      if (!bestBorrow || (isUsdc && !bestIsUsdc) || (isUsdc === bestIsUsdc && usd > bestBorrow.usd)) {
        bestBorrow = { reserve, amount: b.amount, usd };
      }
    }

    if (!bestBorrow) return null;

    let bestDeposit: { reserve: KaminoReserve; usd: number } | null = null;
    for (const d of deposits) {
      // Collateral is intentionally not allowlist-filtered: flash loans only need
      // the debt mint to be liquid, and any collateral with a live oracle price is
      // sold to the debt mint via Jupiter at liquidation time.
      const mintStr = d.mintAddress.toString();
      const reserve = market.getReserveByAddress(d.reserveAddress);
      if (!reserve || !reserve.hasValidOraclePrice()) continue;
      const usd = d.marketValueRefreshed.toNumber();
      if (usd <= 0) continue;

      if (!bestDeposit || usd > bestDeposit.usd) {
        bestDeposit = { reserve, usd };
      }
    }

    if (!bestDeposit) return null;

    return {
      borrowReserve: bestBorrow.reserve,
      depositReserve: bestDeposit.reserve,
      borrowAmountLamports: bestBorrow.amount,
      borrowUsd: bestBorrow.usd,
      depositUsd: bestDeposit.usd,
    };
  }

  private evaluateKaminoObligation(
    state: KaminoMarketState,
    obligation: KaminoObligation,
    instant: LedgerInstant
  ): KaminoCandidate | null {
    const totalBorrowUsd = obligation.getBorrowedMarketValue().toNumber();
    const ltv = obligation.noBfLoanToValue().toNumber();
    const unhealthyLtv = obligation.liquidationLtv().toNumber();
    if (ltv <= 0 || unhealthyLtv <= 0) return null;

    const healthFactor = unhealthyLtv / ltv;
    const isNearLiquidation = healthFactor <= this.config.nearLiquidationHf;
    const isReady = ltv >= unhealthyLtv;

    if (!isNearLiquidation && !isReady) return null;

    // Enforce $50 - $1,500 target debt window
    if (totalBorrowUsd < this.config.minDebtUsd || totalBorrowUsd > this.config.maxDebtUsd) {
      this.noteKaminoDrop(
        obligation.obligationAddress.toString(),
        healthFactor,
        `debt_${totalBorrowUsd.toFixed(0)}_outside_${this.config.minDebtUsd}-${this.config.maxDebtUsd}`
      );
      return null;
    }

    const allowUnlisted = this.config.allowExtraMarketTokens && state.isExtraMarket;
    const pair = this.findBestAllowedKaminoPair(state.market, obligation, allowUnlisted);
    if (!pair) {
      this.noteKaminoDrop(obligation.obligationAddress.toString(), healthFactor, "no_allowed_pair");
      return null;
    }

    const debtMintStr = pair.borrowReserve.getLiquidityMint().toString();
    const colMintStr = pair.depositReserve.getLiquidityMint().toString();
    const debtToken = getAllowedToken(debtMintStr) ?? {
      symbol: pair.borrowReserve.symbol || debtMintStr.slice(0, 6),
      decimals: Number(pair.borrowReserve.state.liquidity.mintDecimals),
    };
    const colToken = getAllowedToken(colMintStr) ?? {
      symbol: pair.depositReserve.symbol || colMintStr.slice(0, 6),
      decimals: Number(pair.depositReserve.state.liquidity.mintDecimals),
    };
    const bonusFraction = pair.depositReserve.stats.minLiquidationBonus; // e.g., 0.05 = 5%
    const bonusPct = bonusFraction * 100;

    // Kamino's standard close factor is 20% for healthy liquidation band, up to 100% for severe bad debt.
    const closeFactor = healthFactor < 0.9 ? 1.0 : 0.2;
    const targetRepayUsd = Math.min(
      pair.borrowUsd * closeFactor,
      pair.depositUsd / (1 + bonusFraction),
      this.config.maxDebtUsd
    );

    // Ensure the actual single liquidation leg is worthwhile (at least $10 so bonus can clear $0.75)
    // Keep the leg above the point where the bonus can clear fees, but below the
    // old $10 floor so small near-threshold positions still pre-stage.
    const minLegUsd = Math.max(1, this.config.minProfitUsd * 2);
    if (targetRepayUsd < minLegUsd) {
      this.noteKaminoDrop(
        obligation.obligationAddress.toString(),
        healthFactor,
        `leg_${targetRepayUsd.toFixed(2)}_under_${minLegUsd.toFixed(2)}`
      );
      return null;
    }

    const repayRatio = targetRepayUsd / pair.borrowUsd;
    const repayAmountLamports = pair.borrowAmountLamports.mul(repayRatio).floor();
    const repayAmountRaw = BigInt(repayAmountLamports.toFixed(0));
    if (repayAmountRaw <= 0n) {
      this.noteKaminoDrop(obligation.obligationAddress.toString(), healthFactor, "repay_raw_zero");
      return null;
    }

    const colPriceUsd = pair.depositReserve.getOracleMarketPrice().toNumber();
    if (colPriceUsd <= 0) {
      this.noteKaminoDrop(
        obligation.obligationAddress.toString(),
        healthFactor,
        `no_collateral_price_${colToken.symbol}`
      );
      return null;
    }

    const expectedCollateralUsd = targetRepayUsd * (1 + bonusFraction);
    const protocolLiquidationFeePct =
      pair.depositReserve.state.config.protocolLiquidationFeePct ?? 0;

    // Centralized P_net check: subtract protocol fee, swap fee, conservative slippage, tx/priority fee, and base tip
    const grossBonusUsd = expectedCollateralUsd - targetRepayUsd;
    const sameMint = colMintStr === debtMintStr;
    const protocolLiquidationFeeUsd = (grossBonusUsd * protocolLiquidationFeePct) / 100;
    const pNet = calculateNetProfitBreakdown({
      grossProceedsUsd: grossBonusUsd,
      protocolLiquidationFeeUsd,
      flashLoanFeeUsd: 0,
      dexSwapFeeUsd: sameMint ? 0 : expectedCollateralUsd * 0.0005,
      slippageUsd: sameMint ? 0 : expectedCollateralUsd * 0.0015,
      baseTxFeeUsd: 0.001,
      priorityFeeUsd: 0.007,
      jitoTipUsd: 0.002,
    });

    if (isReady && pNet.netProfitUsd < this.config.minProfitUsd) {
      this.noteKaminoDrop(
        obligation.obligationAddress.toString(),
        healthFactor,
        `net_${pNet.netProfitUsd.toFixed(2)}_under_${this.config.minProfitUsd}`
      );
      return null;
    }

    // Smart pair filter: prevent low-upside same-peg stablecoin loops (USDC/USDC, syrupUSDC/CASH, syrupUSDC/USDS)
    // from clogging the top PRE_STAGED hot WebSocket slots
    if (
      !isReady &&
      this.config.filterStableLoops &&
      isStableLoopPair(colToken.symbol, debtToken.symbol) &&
      pNet.netProfitUsd < this.config.stableLoopMinProfitUsd
    ) {
      this.noteKaminoDrop(
        obligation.obligationAddress.toString(),
        healthFactor,
        `stable_loop_${colToken.symbol}_${debtToken.symbol}_net_${pNet.netProfitUsd.toFixed(2)}_under_${this.config.stableLoopMinProfitUsd}`
      );
      return null;
    }

    const expectedCollateralHuman = expectedCollateralUsd / colPriceUsd;
    const expectedCollateralRaw = BigInt(
      Math.floor(expectedCollateralHuman * 10 ** colToken.decimals)
    );

    const minCollateralHuman =
      (expectedCollateralHuman * (10_000 - this.config.maxSlippageBps)) / 10_000;
    const minCollateralReceiveAmount = new BN(
      Math.max(1, Math.floor(minCollateralHuman * 10 ** colToken.decimals))
    );

    return {
      protocol: "Kamino",
      targetId: `kamino-${obligation.obligationAddress.toString()}`,
      status: isReady ? "LIQUIDATABLE" : "PRE_STAGED",
      healthFactor,
      debtMint: debtMintStr,
      debtSymbol: debtToken.symbol,
      debtDecimals: debtToken.decimals,
      collateralMint: colMintStr,
      collateralSymbol: colToken.symbol,
      collateralDecimals: colToken.decimals,
      repayAmountRaw,
      repayUsd: targetRepayUsd,
      expectedCollateralRaw,
      expectedCollateralUsd,
      liquidationBonusPct: bonusPct,
      protocolLiquidationFeePct,
      estimatedNetProfitUsd: pNet.netProfitUsd,
      detectedAtMs: Date.now(),
      kaminoMarketAddress: state.marketAddress,
      kaminoMarket: state.market,
      obligation,
      obligationOwner: obligation.state.owner,
      repayReserveAddress: pair.borrowReserve.address,
      withdrawReserveAddress: pair.depositReserve.address,
      minCollateralReceiveAmount,
      currentSlot: instant.slot,
      currentBlockTime: instant.blockTime,
      kaminoLtv: ltv,
      kaminoUnhealthyLtv: unhealthyLtv,
      ...(state.isExtraMarket ? { kaminoMarketName: state.marketName } : {}),
    } as KaminoCandidate;
  }
}
