import { ALLOWED_TOKENS, loadConfig } from "./config.js";
import { DexArbScanner } from "./dex-arb.js";
import { LiquidationExecutor } from "./executor.js";
import { TelegramNotifier } from "./notifier.js";
import { RpcManager } from "./rpc-manager.js";
import { MODE_CHANGES_LOG, recordMode } from "./mode-guard.js";
import { PositionScanner } from "./scanner.js";

// Prefix every console line with an ISO timestamp so log events can be lined
// up with market moves. This applies to scanner and executor logs too.
const __stamp = () => new Date().toISOString();
const __log = console.log.bind(console);
const __warn = console.warn.bind(console);
const __error = console.error.bind(console);
console.log = (...args: unknown[]) => __log(__stamp(), ...args);
console.warn = (...args: unknown[]) => __warn(__stamp(), ...args);
console.error = (...args: unknown[]) => __error(__stamp(), ...args);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  const config = loadConfig();
  const rpcManager = new RpcManager(config);
  const notifier = new TelegramNotifier(config);

  // Permanent record of every boot and every DRY_RUN/LIVE transition.
  const modeRecord = recordMode(config.dryRun, config.liveModeConfirmed);
  console.log(
    `[Mode] ${modeRecord.mode} (previous: ${modeRecord.previous ?? "NONE"}, changed: ${modeRecord.changed ? "yes" : "no"}) -> ${MODE_CHANGES_LOG}`
  );

  // Hard gate: DRY_RUN=false without the human-held phrase refuses to start.
  if (!config.dryRun && !config.liveModeConfirmed) {
    const reason = [
      "DRY_RUN=false was set but LIVE_MODE_CONFIRM_PHRASE is missing or wrong.",
      "Refusing to start in live mode. Bot is NOT running.",
      "Set the correct phrase in .env and restart, or set DRY_RUN=true.",
    ];
    console.error("\n[Mode] FATAL: " + reason.join(" "));
    try {
      await notifier.send("CRITICAL", "LIVE MODE BLOCKED — bot stopped", reason);
    } catch (e) {
      console.error("[Mode] Telegram alert failed:", e);
    }
    process.exit(1);
  }

  const walletAddress = (
    config.dryRun ? config.simulationPublicKey : config.wallet.publicKey
  ).toBase58();
  const startingSolBalance =
    config.isEphemeralDryRunWallet && config.simulationPublicKey.equals(config.wallet.publicKey)
      ? 0
      : await rpcManager.getWalletSolBalance(
          config.dryRun ? config.simulationPublicKey : config.wallet.publicKey
        );

  if (config.isEphemeralDryRunWallet) {
    console.warn(
      "[Boot] No WALLET_PRIVATE_KEY/WALLET_KEYPAIR_PATH configured. Using ephemeral read-only signer for DRY_RUN=true simulations."
    );
  }

  if (!config.dryRun && startingSolBalance < 0.005) {
    console.warn(
      `[Boot] WARNING: Live mode enabled with very low SOL balance (${startingSolBalance.toFixed(6)} SOL). Keep at least 0.006 SOL for gas & ATA rent.`
    );
  }

  console.log("=================================================================");
  console.log("  Solana Long-Tail Flash Loan Liquidation Bot");
  console.log(
    config.dryRun
      ? "  Mode:           ** DRY_RUN ** (Simulation Only - $0 Gas)"
      : "  Mode:           ** LIVE ** (REAL FUNDS AT RISK)"
  );
  console.log(`  Cluster:        ${config.cluster}`);
  console.log(`  Wallet:         ${walletAddress}`);
  console.log(`  Starting SOL:   ${startingSolBalance.toFixed(6)} SOL`);
  console.log(`  Debt Target:    $${config.minDebtUsd} - $${config.maxDebtUsd}`);
  console.log(`  Min Profit:     $${config.minProfitUsd.toFixed(2)} USD`);
  console.log(`  Max Slippage:   ${(config.maxSlippageBps / 100).toFixed(2)}%`);
  console.log(`  Kill-Switch:    -$${config.maxEquityLossUsd.toFixed(2)} USD total equity`);
  console.log(`  Kamino Markets: ${config.kaminoMarketAddresses.length} market(s)`);
  console.log(
    `  Token Allowlist: ${Object.values(ALLOWED_TOKENS)
      .map((t) => t.symbol)
      .join(", ")}`
  );
  console.log("=================================================================");

  await notifier.notifyStartup({
    walletAddress,
    startingSol: startingSolBalance,
    readPoolSize: rpcManager.getReadPoolSize(),
    minProfitUsd: config.minProfitUsd,
    maxSlippageBps: config.maxSlippageBps,
    maxEquityLossUsd: config.maxEquityLossUsd,
    mode: config.dryRun ? "DRY_RUN" : "LIVE",
  });

  const startedAtMs = Date.now();
  const scanner = new PositionScanner(config, rpcManager);
  const executor = new LiquidationExecutor(config, rpcManager, notifier, startingSolBalance);
  const dexArbScanner = new DexArbScanner(config, rpcManager, executor);

  let running = true;
  let scannerPaused = false;

  const shutdown = (signal: string) => {
    console.log(`\n[Boot] Received ${signal}, shutting down gracefully...`);
    running = false;
    notifier.stopControlApp();
    scanner.stopHotWatcher();
    executor.stop();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  rpcManager.setHealthListener((event) => {
    notifier.reportHealthEvent({
      serviceKey: event.serviceKey,
      serviceName: event.serviceName,
      kind: event.kind,
      detail: event.detail,
      critical: event.kind === "auth",
    });
  });

  executor.setHealthCallbacks({
    onHealthEvent: (event) => {
      notifier.reportHealthEvent(event);
    },
    onKillSwitchNear: (info) => {
      notifier.notifyKillSwitchWarning(info);
    },
  });

  notifier.startControlApp({
    startedAtMs,
    walletAddress,
    isPaused: () => scannerPaused,
    setPaused: (paused) => {
      scannerPaused = paused;
      console.log(`[Control] Scanner ${paused ? "PAUSED" : "RESUMED"} via Telegram.`);
    },
    requestEmergencyStop: () => shutdown("TELEGRAM_EMERGENCY_STOP"),
    refreshBalances: (force) => executor.refreshWalletBalances(force),
    getRpcHealth: () => rpcManager.getHealthSnapshot(),
    pingRpcEndpoint: (kind) => rpcManager.pingEndpoint(kind),
    probeJupiterSwapApi: () => executor.probeJupiterSwapApi(),
    getScannerHealth: () => scanner.getSystemHealthSnapshot(),
    getActiveTargets: () => scanner.getActiveTargetsSnapshot(),
    getExecutorStats: () => executor.getStatsSnapshot(),
    getExecutorHealth: () => executor.getHealthSnapshot(),
  });

  await executor.start();
  scanner.startHotWatcher(async (hotCandidate) => {
    if (!running || scannerPaused) return;
    await executor.tryExecute(hotCandidate);
  });

  let cycle = 0;
  while (running) {
    if (scannerPaused) {
      await sleep(1000);
      continue;
    }

    cycle += 1;
    const cycleStart = Date.now();

    try {
      await executor.enforceKillSwitch(`heartbeat-cycle-${cycle}`);

      const summary = await scanner.scanAll();

      // Persist periodic scan heartbeat stats (lastUpdatedAt, watched targets, near-misses) to paper-stats.json
      executor.recordScanHeartbeat({
        totalScans: cycle,
        watchedTargets: summary.jupiterVaultsScanned + summary.kaminoObligationsTracked,
        preStagedCount: summary.preStaged.length,
      });

      if (cycle % 20 === 0) {
        const split = executor.getWinSplit();
        console.log(
          `[Stats] Genuine detected wins: ${split.genuineWins} ($${split.genuineProfitUsd.toFixed(4)}) / Synthetic market-bringer wins: ${split.syntheticWins} ($${split.syntheticProfitUsd.toFixed(4)})`
        );
      }

      // Non-blocking optional DEX spread scanner hook (disabled by default via DEX_ARB_ENABLED=false)
      dexArbScanner.tick();

      // Pre-warm ALTs for near-liquidation (< 1.02 HF) candidates so execution is instant
      if (summary.preStaged.length > 0) {
        const altKeys = summary.preStaged.flatMap((c) =>
          c.protocol === "JupiterLend" ? c.lookupTableAddresses : []
        );
        if (altKeys.length > 0) {
          void rpcManager.fetchAddressLookupTables(altKeys).catch(() => {});
        }
      }

      if (summary.liquidatable.length > 0 || summary.preStaged.length > 0 || cycle % 5 === 1) {
        const jupHfStr =
          summary.lowestJupiterHf !== null ? summary.lowestJupiterHf.toFixed(4) : "n/a";
        const kamHfStr =
          summary.lowestKaminoHf !== null ? summary.lowestKaminoHf.toFixed(4) : "n/a";
        console.log(
          `[Scan #${cycle}] ${summary.durationMs}ms | JupVaults=${summary.jupiterVaultsScanned} (minHF=${jupHfStr}) | KaminoWatch=${summary.kaminoObligationsTracked} (minHF=${kamHfStr}) | PreStaged(<${config.nearLiquidationHf})=${summary.preStaged.length} (Accrual=${scanner.getAccrualWatchlistSize()}) | Ready(<${config.liquidatableHf})=${summary.liquidatable.length}`
        );
      }

      for (const staged of summary.preStaged.slice(0, 10)) {
        console.log(
          `  [PRE-STAGED] ${staged.protocol} ${staged.targetId} | HF=${staged.healthFactor.toFixed(4)} | ${staged.collateralSymbol}/${staged.debtSymbol}`
        );
      }

      // Cap per-cycle RPC simulation evaluations to 3 to protect free-tier RPS limits
      let evalsThisCycle = 0;
      for (const candidate of summary.liquidatable) {
        if (!running || evalsThisCycle >= 3) break;
        const executed = await executor.tryExecute(candidate);
        if (executed) {
          evalsThisCycle += 1;
          console.log(
            `  [READY] ${candidate.protocol} ${candidate.targetId} | HF=${candidate.healthFactor.toFixed(4)} | Repay=$${candidate.repayUsd.toFixed(2)} ${candidate.debtSymbol} -> ${candidate.collateralSymbol} (bonus ${candidate.liquidationBonusPct.toFixed(2)}%)`
          );
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[Loop #${cycle}] Fatal/cycle error: ${msg}`);
      if (msg.startsWith("KILL_SWITCH_TRIGGERED")) {
        notifier.stopControlApp();
        scanner.stopHotWatcher();
        executor.stop();
        process.exit(1);
      }
    }

    const elapsed = Date.now() - cycleStart;
    const waitMs = Math.max(250, config.scanIntervalMs - elapsed);
    if (running) {
      await sleep(waitMs);
    }
  }

  notifier.stopControlApp();
  scanner.stopHotWatcher();
  executor.stop();
}

main().catch((err) => {
  console.error("[Fatal]", err);
  process.exit(1);
});
