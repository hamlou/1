import { BotConfig } from "./config.js";
import { RpcEndpointHealth } from "./rpc-manager.js";
import { PaperModeStats } from "./executor.js";

export type AlertSeverity = "INFO" | "SIMULATION" | "WIN" | "WARN" | "CRITICAL";

export interface TelegramScannerHealthSnapshot {
  hotPythWsConnected: boolean;
  hotPythWsDisconnectedForMs: number;
  subscribedOracleCount: number;
  accrualSniperActive: boolean;
  accrualSniperAgeMs: number;
  accrualWatchlistCount: number;
  lastScanAtMs: number;
  totalScans: number;
  kaminoMarketsLoaded: number;
  kaminoMarketsTotal: number;
}

export interface TelegramActiveTargetsSnapshot {
  preStagedCount: number;
  liquidatableCount: number;
  accrualWatchlistCount: number;
  topPreStaged: Array<{
    protocol: string;
    marketLabel: string;
    targetId: string;
    hf: number;
    debtUsd: number;
    collateralSymbol: string;
    debtSymbol: string;
  }>;
  topAccrual: Array<{
    protocol: string;
    marketLabel: string;
    targetId: string;
    hf: number;
    projectedHf: number;
    debtUsd: number;
    collateralSymbol: string;
    debtSymbol: string;
  }>;
}

export interface TelegramExecutorStatsSnapshot {
  startingSolBalance: number;
  latestSolBalance: number;
  latestUsdcBalance: number;
  startingEquityUsd: number;
  latestEquityUsd: number;
  equityLossUsd: number;
  maxEquityLossUsd: number;
  equityHeadroomUsd: number;
  lossSol: number;
  killSwitchMaxLossSol: number;
  killSwitchHeadroomSol: number;
  simulatedWins: number;
  liveWins: number;
  netSimulatedProfitUsd: number;
  netRealProfitUsd: number;
  totalUsdcSwept: number;
  latestJitoP50Lamports: number;
  tipTrackerSamples: number;
  tipTrackerRecommendedBps: number | null;
  solPriceUsd: number;
  paperStats?: PaperModeStats & {
    virtualCurrentBalanceUsd: number;
    realisticLiveLowUsd: number;
    realisticLiveHighUsd: number;
  };
}

export interface TelegramExecutorHealthSnapshot {
  jitoTipStreamConnected: boolean;
  jitoTipStreamDisconnectedForMs: number;
  jupiterSwapStatus: "OK" | "DEGRADED" | "DOWN";
  jupiterSwapConsecutiveErrors: number;
  jupiterSwapLastError: string | null;
  jupiterSwapLastOkAtMs: number;
}

export interface TelegramManualProbeResult {
  checkedAtIso: string;
  helius: { ok: boolean; latencyMs: number; slot?: number; error?: string };
  alchemy: { ok: boolean; latencyMs: number; slot?: number; error?: string };
  jupiterSwap: { ok: boolean; latencyMs: number; solUsd?: number; error?: string };
}

export interface TelegramControlAppHooks {
  startedAtMs: number;
  walletAddress: string;
  isPaused: () => boolean;
  setPaused: (paused: boolean) => void;
  requestEmergencyStop: () => void;
  refreshBalances: (force?: boolean) => Promise<{ sol: number; usdc: number }>;
  getRpcHealth: () => {
    helius: RpcEndpointHealth;
    alchemy: RpcEndpointHealth;
    all: RpcEndpointHealth[];
  };
  pingRpcEndpoint: (kind: "helius" | "alchemy") => Promise<{
    ok: boolean;
    latencyMs: number;
    slot?: number;
    error?: string;
    httpStatus?: number | null;
  }>;
  probeJupiterSwapApi: () => Promise<{
    ok: boolean;
    latencyMs: number;
    solUsd?: number;
    error?: string;
  }>;
  getScannerHealth: () => TelegramScannerHealthSnapshot;
  getActiveTargets: () => TelegramActiveTargetsSnapshot;
  getExecutorStats: () => TelegramExecutorStatsSnapshot;
  getExecutorHealth: () => TelegramExecutorHealthSnapshot;
}

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number; type: string };
    from?: { id: number; username?: string };
    text?: string;
  };
  callback_query?: {
    id: string;
    from: { id: number; username?: string };
    message?: {
      message_id: number;
      chat: { id: number; type: string };
    };
    data?: string;
  };
}

type MenuScreen = "main" | "dashboard" | "health" | "targets" | "profits" | "controls";

const HEALTH_ALERT_COOLDOWN_MS = 10 * 60_000;
const WATCHDOG_INTERVAL_MS = 60_000;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3_600);
  const mins = Math.floor((totalSec % 3_600) / 60);
  const secs = totalSec % 60;
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

function shortTarget(id: string): string {
  if (id.length <= 20) return id;
  return `${id.slice(0, 10)}...${id.slice(-6)}`;
}

function statusBadge(status: "OK" | "DEGRADED" | "DOWN"): string {
  switch (status) {
    case "OK":
      return "🟢 OK";
    case "DEGRADED":
      return "🟡 DEGRADED";
    case "DOWN":
      return "🔴 DOWN";
  }
}

export class TelegramNotifier {
  private readonly botToken: string;
  private chatId: string;
  private readonly dryRun: boolean;

  private hooks: TelegramControlAppHooks | null = null;
  private pollingActive = false;
  private pollAbortController: AbortController | null = null;
  private pollOffset = 0;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;

  private readonly alertCooldowns = new Map<string, number>();
  private readonly recoveryCooldowns = new Map<string, number>();
  private readonly activeOutages = new Map<string, string>();
  private lastManualProbe: TelegramManualProbeResult | null = null;

  constructor(config: Pick<BotConfig, "telegramBotToken" | "telegramChatId" | "dryRun">) {
    this.botToken = config.telegramBotToken.trim();
    this.chatId = config.telegramChatId.trim();
    this.dryRun = config.dryRun;

    if (!this.botToken) {
      console.warn("[Notifier] TELEGRAM_BOT_TOKEN is not set. Telegram alerts & control app disabled.");
    } else if (!this.chatId) {
      console.warn(
        "[Notifier] TELEGRAM_CHAT_ID is empty — send /start to your Telegram bot to auto-lock onto your chat_id."
      );
    }
  }

  public isEnabled(): boolean {
    return Boolean(this.botToken && this.chatId);
  }

  public isPollingConfigured(): boolean {
    return Boolean(this.botToken);
  }

  public getLockedChatId(): string {
    return this.chatId;
  }

  // ---------------------------------------------------------------------------
  // Standard Push Alerts (Backward-Compatible API)
  // ---------------------------------------------------------------------------

  public async send(
    severity: AlertSeverity,
    title: string,
    lines: string[],
    opts?: { rawHtmlLines?: string[] }
  ): Promise<void> {
    const modeTag = this.dryRun ? "DRY_RUN" : "LIVE";
    const icon = this.iconFor(severity);
    const consoleBody = [`${icon} [${modeTag}] ${title}`, ...lines].join("\n");

    if (severity === "CRITICAL" || severity === "WARN") {
      console.error(`\n${consoleBody}\n`);
    } else {
      console.log(`\n${consoleBody}\n`);
    }

    if (!this.botToken || !this.chatId) return;

    const htmlBody = [
      `${icon} <b>[${escapeHtml(modeTag)}] ${escapeHtml(title)}</b>`,
      ...(opts?.rawHtmlLines ?? []),
      ...lines.map((l) => escapeHtml(l)),
    ].join("\n");

    await this.callTelegramApi("sendMessage", {
      chat_id: this.chatId,
      text: htmlBody,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
  }

  public async notifyStartup(params: {
    walletAddress: string;
    startingSol: number;
    readPoolSize: number;
    minProfitUsd: number;
    maxSlippageBps: number;
    maxEquityLossUsd: number;
    mode: "LIVE" | "DRY_RUN";
  }): Promise<void> {
    await this.send(
      "INFO",
      `Solana Flash Liquidator Started — ${params.mode}`,
      [
      `Wallet: ${params.walletAddress}`,
      `Starting SOL: ${params.startingSol.toFixed(6)} SOL`,
      `Read RPC Pool: ${params.readPoolSize} endpoint(s)`,
      `Min Profit: ${params.minProfitUsd.toFixed(2)} | Max Slippage: ${(params.maxSlippageBps / 100).toFixed(2)}%`,
      `Equity Kill-Switch: -${params.maxEquityLossUsd.toFixed(2)} USD`,
      "Send /start or /menu to open the Interactive Control App.",
      ],
      {
        rawHtmlLines: [
          params.mode === "LIVE"
            ? "<b>⚠️ MODE: LIVE — REAL FUNDS AT RISK ⚠️</b>"
            : "<b>🧪 MODE: DRY_RUN — no funds at risk</b>",
        ],
      }
    );
  }

  public async notifySimulation(params: {
    protocol: string;
    targetId: string;
    collateralSymbol: string;
    debtSymbol: string;
    repayUsd: number;
    expectedNetProfitUsd: number;
    unitsConsumed: number;
    wouldBroadcast: boolean;
    reason?: string;
    paperTotalNetUsd?: number;
    paperVirtualBalanceUsd?: number;
    paperPassingCount?: number;
  }): Promise<void> {
    if (params.wouldBroadcast && params.paperPassingCount !== undefined) {
      await this.send("SIMULATION", `PAPER WIN #${params.paperPassingCount} — ${params.protocol}`, [
        `Target: ${params.targetId}`,
        `Pair: ${params.collateralSymbol} / ${params.debtSymbol}`,
        `Repay: $${params.repayUsd.toFixed(2)} | Net Profit: +$${params.expectedNetProfitUsd.toFixed(4)}`,
        `CU Used: ${params.unitsConsumed.toLocaleString("en-US")}`,
        `Paper Total: $${(params.paperTotalNetUsd ?? 0).toFixed(4)} | Virtual Balance: $${(params.paperVirtualBalanceUsd ?? 1).toFixed(2)}`,
      ]);
      return;
    }

    await this.send("SIMULATION", `${params.protocol} Simulation`, [
      `Target: ${params.targetId}`,
      `Pair: ${params.collateralSymbol} collateral / ${params.debtSymbol} debt`,
      `Repay Size: $${params.repayUsd.toFixed(2)}`,
      `Est. Net Profit: $${params.expectedNetProfitUsd.toFixed(4)}`,
      `Compute Units: ${params.unitsConsumed}`,
      `Action: ${params.wouldBroadcast ? "PROFITABLE — Ready to Broadcast" : `SKIPPED (${params.reason ?? "below threshold"})`}`,
    ]);
  }

  public async notifyHonestPaperResult(params: {
    won: boolean;
    protocol: string;
    targetId: string;
    collateralSymbol: string;
    debtSymbol: string;
    netProfitUsd: number;
    slotLag?: number;
    competitorTipUsd?: number;
    honestWins: number;
    missedRaces: number;
    totalLiquidatableSeen: number;
    honestPaperProfitUsd: number;
  }): Promise<void> {
    const contested = params.honestWins + params.missedRaces;
    const seenWinRatePct =
      params.totalLiquidatableSeen > 0
        ? ((params.honestWins / params.totalLiquidatableSeen) * 100).toFixed(1)
        : "0.0";
    const contestedWinRatePct =
      contested > 0 ? ((params.honestWins / contested) * 100).toFixed(1) : "0.0";
    const headline = params.won
      ? `✅ HONEST WIN — ${params.protocol} (${params.collateralSymbol}/${params.debtSymbol})`
      : `❌ MISSED RACE (Late by ${params.slotLag ?? 0} slot${params.slotLag === 1 ? "" : "s"}) — ${params.protocol} (${params.collateralSymbol}/${params.debtSymbol})`;

    const lines = [
      `Target: ${shortTarget(params.targetId)}`,
      `Sim Net Profit: $${params.netProfitUsd.toFixed(4)}`,
    ];
    if (!params.won && (params.competitorTipUsd ?? 0) > 0) {
      lines.push(`Competitor Tip (calibration only): $${(params.competitorTipUsd ?? 0).toFixed(4)}`);
    }
    lines.push(
      `Win rate vs all seen: ${params.honestWins}/${params.totalLiquidatableSeen} (${seenWinRatePct}%)`,
      `Win rate vs contested: ${params.honestWins}/${contested} (${contestedWinRatePct}%) | Honest Profit: $${params.honestPaperProfitUsd.toFixed(4)}`
    );

    await this.send(params.won ? "WIN" : "SIMULATION", headline, lines);
  }

  public async notifyLiveWin(params: {
    protocol: string;
    targetId: string;
    signature: string;
    collateralSymbol: string;
    debtSymbol: string;
    repayUsd: number;
    estimatedNetProfitUsd: number;
    actualSolDelta: number;
  }): Promise<void> {
    await this.send("WIN", `LIVE LIQUIDATION EXECUTED (${params.protocol})`, [
      `Target: ${params.targetId}`,
      `Pair: ${params.collateralSymbol} / ${params.debtSymbol}`,
      `Repay Size: $${params.repayUsd.toFixed(2)}`,
      `Sim Net Profit: $${params.estimatedNetProfitUsd.toFixed(4)}`,
      `Wallet SOL Delta: ${params.actualSolDelta >= 0 ? "+" : ""}${params.actualSolDelta.toFixed(6)} SOL`,
      `Tx: https://solscan.io/tx/${params.signature}`,
    ]);
  }

  public async notifyKillSwitch(params: {
    startingEquityUsd: number;
    currentEquityUsd: number;
    lossUsd: number;
    thresholdUsd: number;
    startingSol: number;
    currentSol: number;
    startingUsdc: number;
    currentUsdc: number;
    reason: string;
  }): Promise<void> {
    await this.send("CRITICAL", "EQUITY KILL-SWITCH TRIGGERED — BOT HALTED", [
      `Reason: ${params.reason}`,
      `Starting Equity: $${params.startingEquityUsd.toFixed(4)} (${params.startingSol.toFixed(6)} SOL + ${params.startingUsdc.toFixed(4)} USDC)`,
      `Current Equity: $${params.currentEquityUsd.toFixed(4)} (${params.currentSol.toFixed(6)} SOL + ${params.currentUsdc.toFixed(4)} USDC)`,
      `Net Equity Loss: -$${params.lossUsd.toFixed(4)} (limit: -$${params.thresholdUsd.toFixed(2)})`,
      "Immediate manual inspection required before restarting.",
    ]);
  }

  public async notifySweep(params: {
    amountUsdc: number;
    destination: string;
    signature: string;
  }): Promise<void> {
    await this.send("INFO", "Auto-Swept Excess USDC Profit", [
      `Amount Swept: ${params.amountUsdc.toFixed(4)} USDC`,
      `Destination: ${params.destination}`,
      `Tx: https://solscan.io/tx/${params.signature}`,
    ]);
  }

  // ---------------------------------------------------------------------------
  // Interactive Telegram Control App + 60s Proactive Watchdog
  // ---------------------------------------------------------------------------

  public startControlApp(hooks: TelegramControlAppHooks): void {
    this.hooks = hooks;
    if (!this.botToken) return;
    if (this.pollingActive) return;

    this.pollingActive = true;
    void this.runGetUpdatesLoop();

    if (!this.watchdogTimer) {
      this.watchdogTimer = setInterval(() => {
        void this.runHealthWatchdogTick();
      }, WATCHDOG_INTERVAL_MS);
    }

    console.log(
      `[Telegram] Interactive Control App started (${
        this.chatId ? `locked to chat_id=${this.chatId}` : "waiting for first /start to auto-lock chat_id"
      }).`
    );
  }

  public stopControlApp(): void {
    this.pollingActive = false;
    if (this.pollAbortController) {
      try {
        this.pollAbortController.abort();
      } catch {
        // Ignore abort errors
      }
      this.pollAbortController = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  public reportHealthEvent(event: {
    serviceKey: string;
    serviceName: string;
    kind: "auth" | "rate_limit" | "error" | "recovered";
    detail: string;
    critical?: boolean;
  }): void {
    if (event.kind === "recovered") {
      if (this.activeOutages.has(event.serviceKey)) {
        this.activeOutages.delete(event.serviceKey);
        const now = Date.now();
        const lastRecovery = this.recoveryCooldowns.get(event.serviceKey) ?? 0;
        if (now - lastRecovery >= HEALTH_ALERT_COOLDOWN_MS) {
          this.recoveryCooldowns.set(event.serviceKey, now);
          void this.send("WIN", `${event.serviceName} RECOVERED`, [
            event.detail,
            `Time: ${new Date().toISOString()}`,
          ]);
        }
      }
      return;
    }

    this.activeOutages.set(event.serviceKey, event.serviceName);
    const now = Date.now();
    const lastAlert = this.alertCooldowns.get(event.serviceKey) ?? 0;
    if (now - lastAlert < HEALTH_ALERT_COOLDOWN_MS) {
      return;
    }
    this.alertCooldowns.set(event.serviceKey, now);

    const severity: AlertSeverity = event.critical || event.kind === "auth" ? "CRITICAL" : "WARN";
    const headline =
      event.kind === "auth"
        ? `AUTH FAILURE: ${event.serviceName}`
        : event.kind === "rate_limit"
          ? `RATE LIMIT ALERT: ${event.serviceName}`
          : `HEALTH ALERT: ${event.serviceName}`;

    void this.send(severity, headline, [
      event.detail,
      "Cooldown: next identical alert suppressed for 10 minutes until recovery.",
    ]);
  }

  public notifyKillSwitchWarning(info: {
    startingEquityUsd: number;
    currentEquityUsd: number;
    lossUsd: number;
    thresholdUsd: number;
  }): void {
    this.reportHealthEvent({
      serviceKey: "wallet:killswitch-near",
      serviceName: "Total Equity Kill-Switch Headroom",
      kind: "error",
      critical: true,
      detail: `Equity loss -$${info.lossUsd.toFixed(4)} is near -$${info.thresholdUsd.toFixed(2)} kill-switch (current=$${info.currentEquityUsd.toFixed(4)}, start=$${info.startingEquityUsd.toFixed(4)}).`,
    });
  }

  private async runHealthWatchdogTick(): Promise<void> {
    if (!this.hooks) return;

    const now = Date.now();
    const rpcHealth = this.hooks.getRpcHealth();
    const scannerHealth = this.hooks.getScannerHealth();
    const execHealth = this.hooks.getExecutorHealth();
    const stats = this.hooks.getExecutorStats();

    // 1. Check RPC health; actively ping if no recent RPC success in the last 55s
    for (const ep of [rpcHealth.helius, rpcHealth.alchemy]) {
      if (!ep.configured) continue;

      if (ep.lastOkAtMs === 0 || now - ep.lastOkAtMs > 55_000) {
        if (ep.key === "helius" || ep.key === "alchemy") {
          await this.hooks.pingRpcEndpoint(ep.key).catch(() => null);
        }
      }
    }

    const refreshedRpc = this.hooks.getRpcHealth();
    for (const ep of [refreshedRpc.helius, refreshedRpc.alchemy]) {
      if (!ep.configured) continue;
      const key = `rpc:${ep.key}`;
      if (ep.status === "DOWN") {
        const isAuth = ep.lastHttpStatus === 401 || ep.lastHttpStatus === 403;
        this.reportHealthEvent({
          serviceKey: key,
          serviceName: ep.name,
          kind: isAuth ? "auth" : ep.consecutive429s >= 5 ? "rate_limit" : "error",
          critical: isAuth,
          detail: ep.lastErrorMsg ?? `${ep.name} status is DOWN`,
        });
      } else if (ep.status === "OK") {
        this.reportHealthEvent({
          serviceKey: key,
          serviceName: ep.name,
          kind: "recovered",
          detail: `${ep.name} healthy (status OK).`,
        });
      }
    }

    // 2. Helius Hot Pyth WS disconnected > 60s
    if (!scannerHealth.hotPythWsConnected && scannerHealth.hotPythWsDisconnectedForMs > 60_000) {
      this.reportHealthEvent({
        serviceKey: "ws:hot-pyth",
        serviceName: "Helius Hot Pyth WebSocket",
        kind: "error",
        detail: `Disconnected for ${formatDuration(scannerHealth.hotPythWsDisconnectedForMs)} (> 60s).`,
      });
    } else if (scannerHealth.hotPythWsConnected) {
      this.reportHealthEvent({
        serviceKey: "ws:hot-pyth",
        serviceName: "Helius Hot Pyth WebSocket",
        kind: "recovered",
        detail: "Helius Hot Pyth WebSocket reconnected.",
      });
    }

    // 3. Jito tip_stream WS disconnected > 60s
    if (!execHealth.jitoTipStreamConnected && execHealth.jitoTipStreamDisconnectedForMs > 60_000) {
      this.reportHealthEvent({
        serviceKey: "ws:jito-tip",
        serviceName: "Jito tip_stream WebSocket",
        kind: "error",
        detail: `Disconnected for ${formatDuration(execHealth.jitoTipStreamDisconnectedForMs)} (> 60s).`,
      });
    } else if (execHealth.jitoTipStreamConnected) {
      this.reportHealthEvent({
        serviceKey: "ws:jito-tip",
        serviceName: "Jito tip_stream WebSocket",
        kind: "recovered",
        detail: "Jito tip_stream WebSocket reconnected.",
      });
    }

    // 4. Scan loop stalled (> 45s without completed scan when not paused)
    if (!this.hooks.isPaused() && scannerHealth.lastScanAtMs > 0) {
      const scanAgeMs = now - scannerHealth.lastScanAtMs;
      if (scanAgeMs > 45_000) {
        this.reportHealthEvent({
          serviceKey: "loop:scanner-stall",
          serviceName: "Main Scan Loop",
          kind: "error",
          detail: `No completed scan for ${formatDuration(scanAgeMs)} (> 45s threshold).`,
        });
      } else {
        this.reportHealthEvent({
          serviceKey: "loop:scanner-stall",
          serviceName: "Main Scan Loop",
          kind: "recovered",
          detail: `Scan loop active (last scan ${formatDuration(scanAgeMs)} ago).`,
        });
      }
    }

    // 5. Jupiter Swap API consecutive failures
    if (execHealth.jupiterSwapConsecutiveErrors >= 3) {
      this.reportHealthEvent({
        serviceKey: "jup-swap",
        serviceName: "Jupiter Swap API",
        kind: "error",
        detail: `${execHealth.jupiterSwapConsecutiveErrors} consecutive failures (${execHealth.jupiterSwapLastError ?? "unknown"}).`,
      });
    } else if (execHealth.jupiterSwapConsecutiveErrors === 0) {
      this.reportHealthEvent({
        serviceKey: "jup-swap",
        serviceName: "Jupiter Swap API",
        kind: "recovered",
        detail: "Jupiter Swap API healthy.",
      });
    }

    // 6. Total Equity dropping near kill-switch (>= 75% of threshold consumed)
    if (!this.dryRun && stats.equityLossUsd >= stats.maxEquityLossUsd * 0.75) {
      this.notifyKillSwitchWarning({
        startingEquityUsd: stats.startingEquityUsd,
        currentEquityUsd: stats.latestEquityUsd,
        lossUsd: stats.equityLossUsd,
        thresholdUsd: stats.maxEquityLossUsd,
      });
    }
  }

  private async runGetUpdatesLoop(): Promise<void> {
    while (this.pollingActive) {
      try {
        this.pollAbortController = new AbortController();
        const url = `https://api.telegram.org/bot${this.botToken}/getUpdates?timeout=25&offset=${this.pollOffset}`;
        const res = await fetch(url, {
          method: "GET",
          signal: this.pollAbortController.signal,
        });

        if (!res.ok) {
          const text = await res.text().catch(() => res.statusText);
          console.warn(`[Telegram] getUpdates HTTP ${res.status}: ${text}`);
          await new Promise((r) => setTimeout(r, 4000));
          continue;
        }

        const payload = (await res.json()) as { ok: boolean; result?: TelegramUpdate[] };
        if (!payload.ok || !Array.isArray(payload.result)) {
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }

        for (const update of payload.result) {
          this.pollOffset = Math.max(this.pollOffset, update.update_id + 1);
          await this.handleUpdate(update);
        }
      } catch (err) {
        if (!this.pollingActive) break;
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.toLowerCase().includes("abort")) {
          console.warn(`[Telegram] Polling error (retrying in 3s): ${msg}`);
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    }
  }

  private async handleUpdate(update: TelegramUpdate): Promise<void> {
    if (update.message) {
      const msg = update.message;
      const incomingChatId = String(msg.chat.id);
      const text = (msg.text ?? "").trim();

      if (!this.chatId) {
        if (text === "/start" || text.startsWith("/start ") || text === "/menu") {
          this.chatId = incomingChatId;
          console.log(
            `\n[Telegram] 🔒 Auto-locked onto TELEGRAM_CHAT_ID=${this.chatId}. Save TELEGRAM_CHAT_ID=${this.chatId} in your .env file!\n`
          );
          await this.callTelegramApi("sendMessage", {
            chat_id: this.chatId,
            text:
              `🔒 <b>Chat ID Auto-Locked!</b>\n` +
              `Bot commands are now restricted strictly to <code>${escapeHtml(this.chatId)}</code>.\n` +
              `Add <code>TELEGRAM_CHAT_ID=${escapeHtml(this.chatId)}</code> to your <code>.env</code> to make this permanent across restarts.`,
            parse_mode: "HTML",
          });
          await this.sendScreenMessage("main");
        }
        return;
      }

      if (incomingChatId !== this.chatId) {
        console.warn(`[Telegram] Ignored message from unauthorized chat_id=${incomingChatId}`);
        return;
      }

      if (text === "/start" || text.startsWith("/start ") || text === "/menu") {
        await this.sendScreenMessage("main");
      } else if (text === "/health") {
        await this.sendScreenMessage("health");
      } else if (text === "/targets") {
        await this.sendScreenMessage("targets");
      } else if (text === "/profits") {
        await this.sendScreenMessage("profits");
      }
      return;
    }

    if (update.callback_query) {
      const cq = update.callback_query;
      const incomingChatId = cq.message ? String(cq.message.chat.id) : "";

      if (!this.chatId || incomingChatId !== this.chatId) {
        console.warn(
          `[Telegram] Rejected callback_query from unauthorized chat_id=${incomingChatId || "unknown"}`
        );
        await this.answerCallbackQuery(cq.id, "⛔ Unauthorized chat");
        return;
      }

      await this.handleCallbackQuery(cq.id, cq.message!.message_id, cq.data ?? "view:main");
    }
  }

  private async handleCallbackQuery(
    callbackQueryId: string,
    messageId: number,
    data: string
  ): Promise<void> {
    if (!this.hooks) {
      await this.answerCallbackQuery(callbackQueryId, "Bot initializing...");
      return;
    }

    if (data.startsWith("view:")) {
      const screen = (data.slice(5) as MenuScreen) || "main";
      await this.answerCallbackQuery(callbackQueryId, "Updated");
      await this.editScreenMessage(messageId, screen);
      return;
    }

    if (data === "ctrl:ask_pause") {
      const currentlyPaused = this.hooks.isPaused();
      const actionWord = currentlyPaused ? "RESUME" : "PAUSE";
      await this.answerCallbackQuery(callbackQueryId);
      await this.editMessageRaw(
        messageId,
        `⚙️ <b>Confirm Scanner ${actionWord}</b>\n\n` +
          (currentlyPaused
            ? "Resume the 3-second discovery & execution loop?"
            : "Pause main scanning cycles? (Hot Pyth WS & Jito tip stream remain connected unless stopped.)"),
        {
          inline_keyboard: [
            [
              {
                text: currentlyPaused ? "✅ Confirm RESUME" : "✅ Confirm PAUSE",
                callback_data: "ctrl:do_pause",
              },
              { text: "❌ Cancel", callback_data: "view:controls" },
            ],
          ],
        }
      );
      return;
    }

    if (data === "ctrl:do_pause") {
      const nextPaused = !this.hooks.isPaused();
      this.hooks.setPaused(nextPaused);
      await this.answerCallbackQuery(
        callbackQueryId,
        nextPaused ? "⏸️ Scanner paused" : "▶️ Scanner resumed"
      );
      await this.editScreenMessage(messageId, "controls");
      return;
    }

    if (data === "ctrl:health_check") {
      await this.answerCallbackQuery(callbackQueryId, "🩺 Running live health probes...");
      const [helius, alchemy, jupiterSwap] = await Promise.all([
        this.hooks.pingRpcEndpoint("helius"),
        this.hooks.pingRpcEndpoint("alchemy"),
        this.hooks.probeJupiterSwapApi(),
      ]);
      this.lastManualProbe = {
        checkedAtIso: new Date().toISOString().slice(11, 19) + " UTC",
        helius,
        alchemy,
        jupiterSwap,
      };
      await this.editScreenMessage(messageId, "health");
      return;
    }

    if (data === "ctrl:ask_stop") {
      await this.answerCallbackQuery(callbackQueryId);
      await this.editMessageRaw(
        messageId,
        `🛑 <b>Confirm EMERGENCY STOP</b>\n\n` +
          `This will close WebSockets and cleanly shut down the liquidation bot process.\n` +
          `Are you sure?`,
        {
          inline_keyboard: [
            [
              { text: "🚨 YES, STOP BOT", callback_data: "ctrl:do_stop" },
              { text: "❌ Cancel", callback_data: "view:controls" },
            ],
          ],
        }
      );
      return;
    }

    if (data === "ctrl:do_stop") {
      await this.answerCallbackQuery(callbackQueryId, "🛑 Stopping bot...");
      await this.editMessageRaw(
        messageId,
        `🛑 <b>Emergency Stop Confirmed</b>\n\nBot shutdown initiated from Telegram Control App at ${escapeHtml(
          new Date().toISOString()
        )}.`,
        { inline_keyboard: [] }
      );
      this.hooks.requestEmergencyStop();
      return;
    }

    await this.answerCallbackQuery(callbackQueryId);
    await this.editScreenMessage(messageId, "main");
  }

  private formatPaperStatsBlock(
    paper: NonNullable<TelegramExecutorStatsSnapshot["paperStats"]>,
    title: string
  ): string {
    const contested = paper.truePaperWins + paper.missedRaces;
    const seenWinRatePct =
      paper.totalLiquidatableSeen > 0
        ? ((paper.truePaperWins / paper.totalLiquidatableSeen) * 100).toFixed(1)
        : "0.0";
    const contestedWinRatePct =
      contested > 0 ? ((paper.truePaperWins / contested) * 100).toFixed(1) : "0.0";
    const marketLines = Object.entries(paper.byMarket ?? {})
      .map(([market, m]) => {
        const mContested = m.truePaperWins + m.missedRaces;
        const mSeenRate =
          m.totalLiquidatableSeen > 0
            ? ((m.truePaperWins / m.totalLiquidatableSeen) * 100).toFixed(0)
            : "0";
        const mContestedRate =
          mContested > 0 ? ((m.truePaperWins / mContested) * 100).toFixed(0) : "0";
        return `  · ${escapeHtml(market)}: seen ${m.truePaperWins}/${m.totalLiquidatableSeen} (${mSeenRate}%) | contested ${m.truePaperWins}/${mContested} (${mContestedRate}%) | miss ${m.missedRaces} | $${m.honestPaperProfitUsd.toFixed(2)}`;
      })
      .join("\n");

    const topFailures = Object.entries(paper.failureHistogram ?? {})
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([reason, count]) => `${escapeHtml(reason)} (${count})`)
      .join(", ");

    return (
      `\n\n<b>${title}</b>\n` +
      `• Fresh Targets Seen: <b>${paper.totalLiquidatableSeen}</b> (Stale &gt;60s ignored: <b>${paper.staleTargetsIgnored ?? 0}</b>) | Raw Passing Sims: <b>${paper.rawPassingSims}</b>\n` +
      `• Win rate vs all seen: <b>${paper.truePaperWins}/${paper.totalLiquidatableSeen}</b> (${seenWinRatePct}%)\n` +
      `• Win rate vs contested: <b>${paper.truePaperWins}/${contested}</b> (${contestedWinRatePct}%)\n` +
      `• Missed Races: <b>${paper.missedRaces}</b> | Avg Slot Lag: <code>${paper.avgSlotLag.toFixed(2)} slots</code>\n` +
      `• Skipped: <b>${paper.skippedOver1232Bytes}</b> (&gt;1232B) | <b>${paper.skippedUnprofitableOrReverted}</b> (unprof/rev)\n` +
      (topFailures ? `• Top Failures: <code>${topFailures}</code>\n` : "") +
      `• Honest Paper Profit: <b>$${paper.honestPaperProfitUsd.toFixed(4)}</b> (Virtual Bal: <b>$${paper.virtualCurrentBalanceUsd.toFixed(2)}</b>)\n` +
      `• Genuine detected wins: <b>${paper.truePaperWins}</b> ($${paper.honestPaperProfitUsd.toFixed(4)}) / Synthetic market-bringer wins: <b>${paper.broughtMarketPaperWins}</b> ($${paper.broughtMarketPaperProfitUsd.toFixed(4)})\n` +
      `• Raw Sim Gross: <code>$${paper.grossSimulatedProfitUsd.toFixed(4)}</code> | Virtual Tips: <code>$${paper.virtualJitoTipsPaidUsd.toFixed(4)}</code>` +
      (marketLines ? `\n<b>By Market</b>\n${marketLines}` : "")
    );
  }

  private async renderScreen(
    screen: MenuScreen
  ): Promise<{ text: string; reply_markup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } }> {
    if (!this.hooks) {
      return {
        text: "⏳ <b>Bot is still initializing...</b>",
        reply_markup: {
          inline_keyboard: [[{ text: "🔄 Refresh", callback_data: `view:${screen}` }]],
        },
      };
    }

    const mode = this.dryRun ? "DRY_RUN (Simulation)" : "LIVE (Mainnet Jito)";
    const paused = this.hooks.isPaused();
    const uptime = formatDuration(Date.now() - this.hooks.startedAtMs);

    if (screen === "main") {
      await this.hooks.refreshBalances(false);
      const stats = this.hooks.getExecutorStats();
      const scanner = this.hooks.getScannerHealth();
      return {
        text:
          `🤖 <b>Solana Flash Liquidator — Control App</b>\n` +
          `Mode: <b>${escapeHtml(mode)}</b>\n` +
          `Scanner: <b>${paused ? "⏸️ PAUSED" : "🟢 RUNNING"}</b> | Uptime: <code>${escapeHtml(uptime)}</code>\n` +
          `Burner: <code>${stats.latestSolBalance.toFixed(6)} SOL</code> | <code>${stats.latestUsdcBalance.toFixed(2)} USDC</code>\n` +
          `Scans: <b>${scanner.totalScans}</b> | Kamino Markets: <b>${scanner.kaminoMarketsLoaded}/${scanner.kaminoMarketsTotal}</b>`,
        reply_markup: {
          inline_keyboard: [
            [
              { text: "📊 Dashboard", callback_data: "view:dashboard" },
              { text: "🩺 System Health", callback_data: "view:health" },
            ],
            [
              { text: "🎯 Active Targets", callback_data: "view:targets" },
              { text: "💰 Profits & Tips", callback_data: "view:profits" },
            ],
            [
              { text: "⚙️ Controls", callback_data: "view:controls" },
              { text: "🔄 Refresh", callback_data: "view:main" },
            ],
          ],
        },
      };
    }

    if (screen === "dashboard") {
      await this.hooks.refreshBalances(true);
      const stats = this.hooks.getExecutorStats();
      const scanner = this.hooks.getScannerHealth();
      const netProfit = this.dryRun ? stats.netSimulatedProfitUsd : stats.netRealProfitUsd;
      const wins = this.dryRun ? stats.simulatedWins : stats.liveWins;
      const solUsdValue = stats.latestSolBalance * stats.solPriceUsd;

      const paperBlock = stats.paperStats
        ? this.formatPaperStatsBlock(
            stats.paperStats,
            `🧪 Paper Mode ($${stats.paperStats.virtualStartingBalanceUsd.toFixed(2)} Start)`
          )
        : "";

      return {
        text:
          `📊 <b>Dashboard</b>\n` +
          `Mode: <b>${escapeHtml(mode)}</b>\n` +
          `State: <b>${paused ? "⏸️ PAUSED" : "🟢 ACTIVE"}</b> | Uptime: <code>${escapeHtml(uptime)}</code>\n` +
          `Wallet: <code>${escapeHtml(shortTarget(this.hooks.walletAddress))}</code>\n\n` +
          `<b>Balances</b>\n` +
          `• SOL: <code>${stats.latestSolBalance.toFixed(6)} SOL</code> (~$${solUsdValue.toFixed(2)})\n` +
          `• USDC: <code>${stats.latestUsdcBalance.toFixed(4)} USDC</code>\n\n` +
          `<b>Equity Kill-Switch Safety</b>\n` +
          `• Start Equity: <code>$${stats.startingEquityUsd.toFixed(4)}</code>\n` +
          `• Loss Used: <code>-$${stats.equityLossUsd.toFixed(4)} / -$${stats.maxEquityLossUsd.toFixed(2)} USD</code>\n` +
          `• Headroom: <code>$${stats.equityHeadroomUsd.toFixed(4)} USD</code>\n\n` +
          `<b>Activity</b>\n` +
          `• Total Scans: <b>${scanner.totalScans}</b>\n` +
          `• ${this.dryRun ? "Sim Wins" : "Live Wins"}: <b>${wins}</b>\n` +
          `• Net ${this.dryRun ? "Simulated" : "Real"} Profit: <b>$${netProfit.toFixed(4)}</b>` +
          paperBlock,
        reply_markup: {
          inline_keyboard: [
            [
              { text: "🔄 Refresh", callback_data: "view:dashboard" },
              { text: "⬅️ Main Menu", callback_data: "view:main" },
            ],
          ],
        },
      };
    }

    if (screen === "health") {
      const rpc = this.hooks.getRpcHealth();
      const scanner = this.hooks.getScannerHealth();
      const exec = this.hooks.getExecutorHealth();

      const hotWsStatus = scanner.hotPythWsConnected
        ? "OK"
        : scanner.hotPythWsDisconnectedForMs > 60_000
          ? "DOWN"
          : "DEGRADED";
      const jitoWsStatus = exec.jitoTipStreamConnected
        ? "OK"
        : exec.jitoTipStreamDisconnectedForMs > 60_000
          ? "DOWN"
          : "DEGRADED";
      const accrualStatus = !scanner.accrualSniperActive
        ? "DOWN"
        : scanner.accrualSniperAgeMs > 5_000
          ? "DEGRADED"
          : "OK";

      const scanAgeText =
        scanner.lastScanAtMs > 0 ? `${formatDuration(Date.now() - scanner.lastScanAtMs)} ago` : "pending";

      let probeBlock = "";
      if (this.lastManualProbe) {
        const p = this.lastManualProbe;
        probeBlock =
          `\n\n<b>Last Manual Probe (${escapeHtml(p.checkedAtIso)})</b>\n` +
          `• Helius: ${p.helius.ok ? `OK ${p.helius.latencyMs}ms (slot ${p.helius.slot})` : `ERR ${escapeHtml(p.helius.error ?? "")}`}\n` +
          `• Alchemy: ${p.alchemy.ok ? `OK ${p.alchemy.latencyMs}ms (slot ${p.alchemy.slot})` : `ERR ${escapeHtml(p.alchemy.error ?? "")}`}\n` +
          `• Jup Swap: ${p.jupiterSwap.ok ? `OK ${p.jupiterSwap.latencyMs}ms (SOL=$${(p.jupiterSwap.solUsd ?? 0).toFixed(2)})` : `ERR ${escapeHtml(p.jupiterSwap.error ?? "")}`}`;
      }

      return {
        text:
          `🩺 <b>System Health</b>\n` +
          `• Helius RPC: <b>${statusBadge(rpc.helius.status)}</b>${rpc.helius.lastHttpStatus ? ` (HTTP ${rpc.helius.lastHttpStatus})` : ""}\n` +
          `• Alchemy RPC: <b>${rpc.alchemy.configured ? statusBadge(rpc.alchemy.status) : "⚪ NOT SET"}</b>${rpc.alchemy.lastHttpStatus ? ` (HTTP ${rpc.alchemy.lastHttpStatus})` : ""}\n` +
          `• Helius Hot Pyth WS: <b>${statusBadge(hotWsStatus)}</b> (${scanner.subscribedOracleCount} oracles)\n` +
          `• Jito tip_stream WS: <b>${statusBadge(jitoWsStatus)}</b>\n` +
          `• Jupiter Swap API: <b>${statusBadge(exec.jupiterSwapStatus)}</b>\n` +
          `• 500ms Accrual Sniper: <b>${statusBadge(accrualStatus)}</b> (${scanner.accrualWatchlistCount} targets)\n` +
          `• Last Scan: <code>${escapeHtml(scanAgeText)}</code> | Paused: <b>${paused ? "YES" : "NO"}</b>` +
          probeBlock,
        reply_markup: {
          inline_keyboard: [
            [{ text: "🧪 Force Manual Health Check", callback_data: "ctrl:health_check" }],
            [
              { text: "🔄 Refresh", callback_data: "view:health" },
              { text: "⬅️ Main Menu", callback_data: "view:main" },
            ],
          ],
        },
      };
    }

    if (screen === "targets") {
      const targets = this.hooks.getActiveTargets();
      const preLines =
        targets.topPreStaged.length === 0
          ? ["<i>None below HF &lt; 1.02 right now.</i>"]
          : targets.topPreStaged.map(
              (t, idx) =>
                `${idx + 1}. <b>${escapeHtml(t.protocol)}</b> (${escapeHtml(t.marketLabel)}) ` +
                `HF <code>${t.hf.toFixed(4)}</code> | $${t.debtUsd.toFixed(0)} ${escapeHtml(t.collateralSymbol)}/${escapeHtml(t.debtSymbol)}\n   <code>${escapeHtml(shortTarget(t.targetId))}</code>`
            );

      const accrualLines =
        targets.topAccrual.length === 0
          ? ["<i>None in 1.0000 - 1.0015 accrual band.</i>"]
          : targets.topAccrual.map(
              (t, idx) =>
                `${idx + 1}. <b>${escapeHtml(t.protocol)}</b> (${escapeHtml(t.marketLabel)}) ` +
                `HF <code>${t.hf.toFixed(5)}</code> → proj <code>${t.projectedHf.toFixed(5)}</code> | $${t.debtUsd.toFixed(0)}`
            );

      return {
        text:
          `🎯 <b>Active Targets</b>\n` +
          `Liquidatable (&lt;1.00): <b>${targets.liquidatableCount}</b>\n` +
          `PRE_STAGED (&lt;1.02): <b>${targets.preStagedCount}</b>\n` +
          `Accrual Watchlist (&lt;=1.0015): <b>${targets.accrualWatchlistCount}</b>\n\n` +
          `<b>Top 5 Closest PRE_STAGED (&lt;1.02)</b>\n${preLines.join("\n")}\n\n` +
          `<b>Top 5 Accrual Sniper (&lt;=1.0015)</b>\n${accrualLines.join("\n")}`,
        reply_markup: {
          inline_keyboard: [
            [
              { text: "🔄 Refresh", callback_data: "view:targets" },
              { text: "⬅️ Main Menu", callback_data: "view:main" },
            ],
          ],
        },
      };
    }

    if (screen === "profits") {
      const stats = this.hooks.getExecutorStats();
      const p50Sol = stats.latestJitoP50Lamports / 1e9;
      const p50Usd = p50Sol * stats.solPriceUsd;
      const trackerText =
        stats.tipTrackerRecommendedBps !== null
          ? `${(stats.tipTrackerRecommendedBps / 100).toFixed(2)}% (${stats.tipTrackerRecommendedBps} bps)`
          : "n/a (0 missed-race samples yet)";

      const paperBlock = stats.paperStats
        ? this.formatPaperStatsBlock(stats.paperStats, "🧪 Paper Mode Summary")
        : "";

      return {
        text:
          `💰 <b>Profits &amp; Jito Tips</b>\n` +
          `• Simulated Wins: <b>${stats.simulatedWins}</b> ($${stats.netSimulatedProfitUsd.toFixed(4)})\n` +
          `• Live Wins: <b>${stats.liveWins}</b> ($${stats.netRealProfitUsd.toFixed(4)})\n` +
          `• Total USDC Swept to Phantom: <b>${stats.totalUsdcSwept.toFixed(4)} USDC</b>\n\n` +
          `<b>Jito Auction Intelligence</b>\n` +
          `• Live 50th-Pct Tip Floor: <code>${stats.latestJitoP50Lamports} lamports</code> (~$${p50Usd.toFixed(4)})\n` +
          `• Tip Tracker Samples: <b>${stats.tipTrackerSamples}</b>\n` +
          `• Competitor Moving-Avg Bid: <code>${escapeHtml(trackerText)}</code>\n` +
          `• SOL Reference Price: <code>$${stats.solPriceUsd.toFixed(2)}</code>` +
          paperBlock,
        reply_markup: {
          inline_keyboard: [
            [
              { text: "🔄 Refresh", callback_data: "view:profits" },
              { text: "⬅️ Main Menu", callback_data: "view:main" },
            ],
          ],
        },
      };
    }

    // screen === "controls"
    return {
      text:
        `⚙️ <b>Bot Controls</b>\n` +
        `Mode: <b>${escapeHtml(mode)}</b>\n` +
        `Scanner Loop: <b>${paused ? "⏸️ PAUSED" : "🟢 RUNNING"}</b>\n\n` +
        `Choose a safe control action below (confirmation required for state changes):`,
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: paused ? "▶️ Resume Scanner" : "⏸️ Pause Scanner",
              callback_data: "ctrl:ask_pause",
            },
          ],
          [{ text: "🩺 Force Manual Health Check", callback_data: "ctrl:health_check" }],
          [{ text: "🛑 Emergency Stop", callback_data: "ctrl:ask_stop" }],
          [
            { text: "🔄 Refresh", callback_data: "view:controls" },
            { text: "⬅️ Main Menu", callback_data: "view:main" },
          ],
        ],
      },
    };
  }

  private async sendScreenMessage(screen: MenuScreen): Promise<void> {
    if (!this.botToken || !this.chatId) return;
    const rendered = await this.renderScreen(screen);
    await this.callTelegramApi("sendMessage", {
      chat_id: this.chatId,
      text: rendered.text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: rendered.reply_markup,
    });
  }

  private async editScreenMessage(messageId: number, screen: MenuScreen): Promise<void> {
    const rendered = await this.renderScreen(screen);
    await this.editMessageRaw(messageId, rendered.text, rendered.reply_markup);
  }

  private async editMessageRaw(
    messageId: number,
    text: string,
    replyMarkup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }
  ): Promise<void> {
    if (!this.botToken || !this.chatId) return;
    const res = await this.callTelegramApi("editMessageText", {
      chat_id: this.chatId,
      message_id: messageId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: replyMarkup,
    });
    if (!res.ok && res.description && !res.description.includes("message is not modified")) {
      console.warn(`[Telegram] editMessageText error: ${res.description}`);
    }
  }

  private async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    if (!this.botToken) return;
    await this.callTelegramApi("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      ...(text ? { text } : {}),
    });
  }

  private async callTelegramApi(
    method: string,
    body: Record<string, unknown>
  ): Promise<{ ok: boolean; description?: string }> {
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.botToken}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; description?: string } | null;
      if (!res.ok) {
        const desc = json?.description ?? res.statusText;
        if (method !== "editMessageText" || !desc.includes("message is not modified")) {
          console.error(`[Notifier] Telegram ${method} HTTP ${res.status}: ${desc}`);
        }
        return { ok: false, description: desc };
      }
      return { ok: Boolean(json?.ok ?? true), description: json?.description };
    } catch (error) {
      const msg = (error as Error).message;
      console.error(`[Notifier] Telegram ${method} failed:`, msg);
      return { ok: false, description: msg };
    }
  }

  private iconFor(severity: AlertSeverity): string {
    switch (severity) {
      case "WIN":
        return "✅";
      case "SIMULATION":
        return "🧪";
      case "WARN":
        return "⚠️";
      case "CRITICAL":
        return "🚨";
      default:
        return "ℹ️";
    }
  }
}
