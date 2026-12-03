import fs from "node:fs";
import path from "node:path";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import bs58 from "bs58";
import { JITO_TIP_ACCOUNTS } from "./config.js";
import { RpcManager } from "./rpc-manager.js";

export interface CompetitorTipRecord {
  timestamp: string;
  protocol: string;
  targetId: string;
  targetAccount: string;
  winningSignature: string;
  competitorTipLamports: number;
  competitorTipUsd: number;
  estimatedProfitUsd: number;
  tipBpsOfProfit: number;
  ourTipLamports: number;
}

const JITO_TIP_SET = new Set<string>(JITO_TIP_ACCOUNTS);
const MAX_ROLLING_SAMPLES = 25;
const MAX_COMPETITOR_TIP_BPS = 8000; // Hard 80% cap for profit-funded Jito auctions

export class CompetitorTipTracker {
  private readonly rpcManager: RpcManager;
  private readonly logFilePath: string;
  private readonly recentRecords: CompetitorTipRecord[] = [];
  private readonly trackedSignatures = new Set<string>();

  constructor(rpcManager: RpcManager, logFilePath = path.resolve("data", "competitor-tips.jsonl")) {
    this.rpcManager = rpcManager;
    this.logFilePath = logFilePath;
    this.loadHistoricalSamples();
    console.log(
      `[TipTracker] Ready (${this.recentRecords.length} historical sample(s) from ${this.logFilePath}).`
    );
  }

  private loadHistoricalSamples(): void {
    try {
      fs.mkdirSync(path.dirname(this.logFilePath), { recursive: true });
      if (!fs.existsSync(this.logFilePath)) return;

      const lines = fs
        .readFileSync(this.logFilePath, "utf-8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

      for (const line of lines.slice(-MAX_ROLLING_SAMPLES)) {
        try {
          const rec = JSON.parse(line) as CompetitorTipRecord;
          if (typeof rec.tipBpsOfProfit === "number" && Number.isFinite(rec.tipBpsOfProfit)) {
            this.recentRecords.push(rec);
            if (rec.winningSignature) this.trackedSignatures.add(rec.winningSignature);
          }
        } catch {
          // Skip malformed historical line
        }
      }
    } catch (err) {
      console.warn(
        "[TipTracker] Could not initialize history file:",
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  /**
   * Non-blocking async inspector triggered when a Jito bundle does not land.
   * Fetches the winning liquidation transaction on the target account and logs any Jito tip paid.
   */
  public recordMissedRaceAsync(params: {
    protocol: string;
    targetId: string;
    targetAccount: PublicKey;
    estimatedProfitUsd: number;
    solPriceUsd: number;
    ourTipLamports: number;
  }): void {
    void this.inspectAndRecord(params).catch((err) => {
      console.warn(
        `[TipTracker] Async inspection skipped for ${params.targetId}:`,
        err instanceof Error ? err.message : String(err)
      );
    });
  }

  private async inspectAndRecord(params: {
    protocol: string;
    targetId: string;
    targetAccount: PublicKey;
    estimatedProfitUsd: number;
    solPriceUsd: number;
    ourTipLamports: number;
  }): Promise<void> {
    // Allow brief confirmation window for the winning competitor's tx to finalize/confirm
    await new Promise((r) => setTimeout(r, 1500));

    const sigs = await this.rpcManager.withReadConnection("tipTrackerSigs", (conn) =>
      conn.getSignaturesForAddress(params.targetAccount, { limit: 5 }, "confirmed")
    );

    const candidateSig = sigs.find(
      (s) => s.err === null && !this.trackedSignatures.has(s.signature)
    );
    if (!candidateSig) return;

    const tx = await this.rpcManager.withReadConnection("tipTrackerTx", (conn) =>
      conn.getTransaction(candidateSig.signature, {
        maxSupportedTransactionVersion: 0,
        commitment: "confirmed",
      })
    );
    if (!tx || !tx.meta || tx.meta.err) return;

    this.recordCompetitorWinTransaction({
      protocol: params.protocol,
      targetId: params.targetId,
      targetAccount: params.targetAccount,
      winningSignature: candidateSig.signature,
      tx,
      estimatedProfitUsd: params.estimatedProfitUsd,
      solPriceUsd: params.solPriceUsd,
      ourTipLamports: params.ourTipLamports,
    });
  }

  /**
   * Records a competitor's winning Jito tip from an already-fetched transaction (used by both
   * live race misses and Paper Mode competitor calibration). Returns the extracted tip in USD.
   */
  public recordCompetitorWinTransaction(params: {
    protocol: string;
    targetId: string;
    targetAccount: PublicKey;
    winningSignature: string;
    tx: NonNullable<
      Awaited<ReturnType<import("@solana/web3.js").Connection["getTransaction"]>>
    >;
    estimatedProfitUsd: number;
    solPriceUsd: number;
    ourTipLamports: number;
  }): { competitorTipLamports: number; competitorTipUsd: number } {
    if (this.trackedSignatures.has(params.winningSignature)) {
      const lamports = this.extractJitoTipLamports(params.tx);
      return {
        competitorTipLamports: lamports,
        competitorTipUsd: (lamports / 1e9) * params.solPriceUsd,
      };
    }

    const competitorTipLamports = this.extractJitoTipLamports(params.tx);
    if (competitorTipLamports <= 0) {
      return { competitorTipLamports: 0, competitorTipUsd: 0 };
    }

    this.trackedSignatures.add(params.winningSignature);

    const competitorTipUsd = (competitorTipLamports / 1e9) * params.solPriceUsd;
    const profitBaseUsd = Math.max(0.01, params.estimatedProfitUsd);
    const tipBpsOfProfit = Math.min(
      9500,
      Math.max(1, Math.round((competitorTipUsd / profitBaseUsd) * 10_000))
    );

    const record: CompetitorTipRecord = {
      timestamp: new Date().toISOString(),
      protocol: params.protocol,
      targetId: params.targetId,
      targetAccount: params.targetAccount.toBase58(),
      winningSignature: params.winningSignature,
      competitorTipLamports,
      competitorTipUsd,
      estimatedProfitUsd: params.estimatedProfitUsd,
      tipBpsOfProfit,
      ourTipLamports: params.ourTipLamports,
    };

    this.recentRecords.push(record);
    if (this.recentRecords.length > MAX_ROLLING_SAMPLES) {
      this.recentRecords.shift();
    }

    fs.mkdirSync(path.dirname(this.logFilePath), { recursive: true });
    fs.appendFileSync(this.logFilePath, `${JSON.stringify(record)}\n`, "utf-8");

    console.log(
      `[TipTracker] Competitor beat us on ${params.targetId} (sig=${params.winningSignature.slice(0, 8)}...): paid ${competitorTipLamports} lamports ($${competitorTipUsd.toFixed(4)}, ${tipBpsOfProfit} bps of ~$${params.estimatedProfitUsd.toFixed(2)} bonus).`
    );

    return { competitorTipLamports, competitorTipUsd };
  }

  public extractJitoTipLamports(
    tx: NonNullable<
      Awaited<ReturnType<import("@solana/web3.js").Connection["getTransaction"]>>
    >
  ): number {
    const message = tx.transaction.message;
    const staticKeys = message.staticAccountKeys.map((k) => k.toBase58());
    const loadedWritable = (tx.meta?.loadedAddresses?.writable ?? []).map((k) => k.toBase58());
    const loadedReadable = (tx.meta?.loadedAddresses?.readonly ?? []).map((k) => k.toBase58());
    const allKeys = [...staticKeys, ...loadedWritable, ...loadedReadable];

    // 1. Check balance increases on any of the 8 Jito tip accounts
    let maxBalanceDelta = 0;
    const pre = tx.meta?.preBalances ?? [];
    const post = tx.meta?.postBalances ?? [];
    for (let i = 0; i < allKeys.length; i++) {
      if (JITO_TIP_SET.has(allKeys[i]) && i < pre.length && i < post.length) {
        const delta = post[i] - pre[i];
        if (delta > maxBalanceDelta) {
          maxBalanceDelta = delta;
        }
      }
    }

    // 2. Also inspect SystemProgram.transfer instructions (top-level & inner)
    let parsedTransferSum = 0;
    const systemProgramId = SystemProgram.programId.toBase58();

    const inspectCompiledIx = (programIdIdx: number, accountIndices: number[], dataBytes: Uint8Array) => {
      if (allKeys[programIdIdx] !== systemProgramId) return;
      if (dataBytes.length < 12) return;
      // SystemProgram.Transfer instruction index = 2 (u32 LE), lamports = u64 LE at offset 4
      const view = Buffer.from(dataBytes);
      if (view.readUInt32LE(0) !== 2) return;
      if (accountIndices.length < 2) return;
      const toKey = allKeys[accountIndices[1]];
      if (toKey && JITO_TIP_SET.has(toKey)) {
        const lamports = Number(view.readBigUInt64LE(4));
        if (Number.isFinite(lamports) && lamports > 0) {
          parsedTransferSum += lamports;
        }
      }
    };

    for (const ix of message.compiledInstructions) {
      inspectCompiledIx(ix.programIdIndex, ix.accountKeyIndexes, ix.data);
    }

    for (const innerGroup of tx.meta?.innerInstructions ?? []) {
      for (const innerIx of innerGroup.instructions) {
        const dataBytes =
          typeof innerIx.data === "string" ? bs58.decode(innerIx.data) : Uint8Array.from(innerIx.data);
        inspectCompiledIx(innerIx.programIdIndex, innerIx.accounts, dataBytes);
      }
    }

    return parsedTransferSum > 0 ? parsedTransferSum : maxBalanceDelta;
  }

  /**
   * Returns a moving-average recommended tip in bps of simulated net profit,
   * calibrated slightly above recent competitor winning tips and strictly capped at 25% (2500 bps).
   */
  public getRecommendedTipBps(estimatedProfitUsd: number): number | null {
    if (this.recentRecords.length === 0 || estimatedProfitUsd <= 0) {
      return null;
    }

    // Weight recent records slightly more while averaging across rolling history
    let weightedSum = 0;
    let weightTotal = 0;
    this.recentRecords.forEach((rec, idx) => {
      const weight = idx + 1;
      weightedSum += rec.tipBpsOfProfit * weight;
      weightTotal += weight;
    });

    const movingAvgBps = weightedSum / weightTotal;
    // Add 5% competitive beat margin while enforcing [100 bps (1%), 8000 bps (80%)]
    return Math.min(MAX_COMPETITOR_TIP_BPS, Math.max(100, Math.ceil(movingAvgBps * 1.05)));
  }

  public getSampleCount(): number {
    return this.recentRecords.length;
  }
}
