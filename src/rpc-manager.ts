import { createSolanaRpc, Rpc, SolanaRpcApi } from "@solana/kit";
import {
  AddressLookupTableAccount,
  Commitment,
  Connection,
  PublicKey,
  SimulatedTransactionResponse,
  VersionedTransaction,
} from "@solana/web3.js";
import { BotConfig } from "./config.js";

interface ReadEndpointSlot {
  url: string;
  label: string;
  isBackup: boolean;
  rpsCap: number;
  weight: number;
  connection: Connection;
  kitRpc: Rpc<SolanaRpcApi>;
  consecutiveFailures: number;
  recent429Streak: number;
  cooldownUntilMs: number;
  nextAvailableAtMs: number;
  windowStartMs: number;
  windowCount: number;
  last429AtMs: number;
}

// A provider that keeps answering 429 is out of quota for the window; parking it avoids
// burning retries and log noise until its quota window likely resets.
const RPC_429_QUARANTINE_STRIKES = 3;
// Short park: a 15 minute quarantine made the near band stale for too long.
const RPC_429_QUARANTINE_MS = 3 * 60_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class EndpointGate {
  private nextSlotMs = 0;
  private readonly minIntervalMs: number;

  constructor(maxRps: number) {
    this.minIntervalMs = Math.ceil(1000 / Math.max(1, maxRps));
  }

  public async acquire(): Promise<void> {
    const now = Date.now();
    const waitMs = Math.max(0, this.nextSlotMs - now);
    this.nextSlotMs = Math.max(now, this.nextSlotMs) + this.minIntervalMs;
    if (waitMs > 0) {
      await sleep(waitMs);
    }
  }
}

function maskUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.searchParams.has("api-key")) {
      u.searchParams.set("api-key", "***");
    }
    if (u.searchParams.has("api_key")) {
      u.searchParams.set("api_key", "***");
    }
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length > 0 && parts[parts.length - 1].length > 16) {
      parts[parts.length - 1] = `${parts[parts.length - 1].slice(0, 6)}***`;
      u.pathname = `/${parts.join("/")}`;
    }
    return u.toString();
  } catch {
    return url.slice(0, 32) + "...";
  }
}

function inferEndpointWeight(url: string): number {
  const lower = url.toLowerCase();
  if (lower.includes("mainnet-beta.solana.com") || lower.includes("devnet.solana.com")) {
    return 1; // Public RPC gets lowest weight
  }
  if (lower.includes("rpcfast")) return 5;
  if (lower.includes("alchemy")) return 4;
  if (lower.includes("helius")) return 4;
  if (lower.includes("quicknode") || lower.includes("quiknode") || lower.includes("triton")) {
    return 3;
  }
  if (lower.includes("chainstack") || lower.includes("ankr")) return 2;
  if (lower.includes("publicnode")) return 2;
  if (lower.includes("tatum")) return 3;
  if (lower.includes("getblock")) return 2;
  if (lower.includes("nolimitnodes")) return 2;
  return 2;
}

function inferEndpointRpsCap(url: string, fallbackRps: number): number {
  const lower = url.toLowerCase();
  if (lower.includes("rpcfast")) return 10;
  if (lower.includes("alchemy")) return 7;
  if (lower.includes("chainstack")) return 4;
  if (lower.includes("ankr")) return 5;
  if (lower.includes("publicnode")) return 5;
  if (lower.includes("tatum")) return 3;
  return fallbackRps;
}

function isRateLimitError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("429") ||
    msg.includes("too many requests") ||
    msg.includes("rate limit") ||
    msg.includes("ratelimit") ||
    msg.includes("credits")
  );
}

function isTransientNetworkError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("fetch failed") ||
    msg.includes("socket hang up") ||
    msg.includes("502") ||
    msg.includes("503") ||
    msg.includes("504")
  );
}

function extractHttpStatus(err: unknown): number | null {
  const msg = err instanceof Error ? err.message : String(err);
  const match = msg.match(/\b(401|403|429|500|502|503|504)\b/);
  return match ? Number(match[1]) : null;
}

function isAuthError(err: unknown, httpStatus: number | null): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  // A 403 caused by an account-count cap (e.g. publicnode's 10-account limit) is not an auth failure.
  if (msg.includes("maximum of") || msg.includes("too many inputs") || msg.includes("too many accounts")) {
    return false;
  }
  if (httpStatus === 401) return true;
  if (httpStatus === 403) {
    return msg.includes("unauthorized") || msg.includes("forbidden") || msg.includes("invalid api key") || msg.includes("access denied");
  }
  return msg.includes("unauthorized") || msg.includes("forbidden") || msg.includes("invalid api key");
}

function classifyProviderKey(url: string): "helius" | "alchemy" | "other" {
  const lower = url.toLowerCase();
  if (lower.includes("helius")) return "helius";
  if (lower.includes("alchemy")) return "alchemy";
  return "other";
}

function providerDisplayName(key: "helius" | "alchemy" | "other", fallbackLabel: string): string {
  if (key === "helius") return "Helius RPC";
  if (key === "alchemy") return "Alchemy RPC";
  return fallbackLabel;
}

export type EndpointHealthState = "OK" | "DEGRADED" | "DOWN";

export interface RpcEndpointHealth {
  key: "helius" | "alchemy" | "other";
  name: string;
  configured: boolean;
  status: EndpointHealthState;
  lastOkAtMs: number;
  lastErrorAtMs: number;
  lastHttpStatus: number | null;
  consecutive429s: number;
  consecutiveFailures: number;
  lastErrorMsg: string | null;
}

export interface ProgramAccountV2Item {
  pubkey: string;
  dataBase64: string;
  lamports: number;
  owner: string;
  executable: boolean;
}

export interface RpcHealthAlertEvent {
  serviceKey: string;
  serviceName: string;
  kind: "auth" | "rate_limit" | "error" | "recovered";
  httpStatus: number | null;
  detail: string;
}

export class RpcManager {
  private readonly readSlots: ReadEndpointSlot[];
  private readonly weightedSchedule: number[];
  private scheduleCursor = 0;
  private readonly maxRpsPerEndpoint: number;
  private readonly backupMaxRps: number;
  private readonly cooldown429Ms: number;
  /** Per-(method, endpoint) cooldown: a slot that keeps rejecting a method is skipped for it. */
  private readonly labelBlocklist = new Map<string, number>();

  /** Dedicated Helius connection reserved exclusively for simulateTransaction, sendTransaction & wallet checks. */
  private readonly heliusConnection: Connection;
  /** Read-only connection built from RPC_ENDPOINTS (never the Helius send endpoint). */
  private readonly readConnection: Connection;
  private readonly readRpcUrl: string;
  private readonly heliusUrl: string;
  private readonly heliusSenderUrl: string;
  private readonly heliusSenderEnabled: boolean;
  private readonly beamUrl: string;
  private readonly beamApiKey: string;
  private readonly beamEnabled: boolean;
  private readonly heliusGate: EndpointGate;
  private readonly readGates = new Map<string, EndpointGate>();
  private readonly altCache = new Map<string, { value: AddressLookupTableAccount; expiresAt: number }>();
  private readonly providerHealth = new Map<string, RpcEndpointHealth>();
  private healthListener: ((event: RpcHealthAlertEvent) => void) | null = null;
  private readonly rpcCallCounts = new Map<string, number>();
  private readonly rpc429Counts = new Map<string, number>();
  private rpcMetricsWindowStartMs = Date.now();
  private rpcMetricsTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    config: Pick<
      BotConfig,
      | "readRpcEndpoints"
      | "heliusRpcUrl"
      | "heliusApiKey"
      | "heliusSenderUrl"
      | "heliusSenderEnabled"
      | "beamEnabled"
      | "beamUrl"
      | "beamApiKey"
      | "rpcBackupEndpoints"
      | "rpcMaxRpsPerEndpoint"
      | "rpcBackupMaxRps"
      | "rpc429CooldownMs"
    >
  ) {
    this.maxRpsPerEndpoint = Math.max(1, config.rpcMaxRpsPerEndpoint);
    this.backupMaxRps = Math.max(1, config.rpcBackupMaxRps);
    this.cooldown429Ms = Math.max(500, config.rpc429CooldownMs);
    this.heliusUrl = config.heliusRpcUrl;
    this.heliusSenderUrl = config.heliusSenderUrl;
    this.heliusSenderEnabled = config.heliusSenderEnabled;
    this.beamUrl = config.beamUrl;
    this.beamApiKey = config.beamApiKey;
    this.beamEnabled = config.beamEnabled;
    this.heliusConnection = new Connection(this.heliusUrl, {
      commitment: "confirmed",
      confirmTransactionInitialTimeout: 45_000,
      disableRetryOnRateLimit: true,
    });

    const readUrl =
      config.readRpcEndpoints.find((url) => url !== this.heliusUrl) ?? this.heliusUrl;
    this.readRpcUrl = readUrl;
    this.readConnection = new Connection(readUrl, {
      commitment: "confirmed",
      confirmTransactionInitialTimeout: 45_000,
      disableRetryOnRateLimit: true,
    });

    const singleEndpointMode =
      config.readRpcEndpoints.length === 1 && config.readRpcEndpoints[0] === config.heliusRpcUrl;
    const perEndpointRps = singleEndpointMode ? 3 : 7;
    this.heliusGate = new EndpointGate(perEndpointRps);

    this.providerHealth.set("helius", {
      key: "helius",
      name: "Helius RPC",
      configured: Boolean(this.heliusUrl),
      status: "OK",
      lastOkAtMs: 0,
      lastErrorAtMs: 0,
      lastHttpStatus: null,
      consecutive429s: 0,
      consecutiveFailures: 0,
      lastErrorMsg: null,
    });
    this.providerHealth.set("alchemy", {
      key: "alchemy",
      name: "Alchemy RPC",
      configured: config.readRpcEndpoints.some((u) => classifyProviderKey(u) === "alchemy"),
      status: config.readRpcEndpoints.some((u) => classifyProviderKey(u) === "alchemy") ? "OK" : "DOWN",
      lastOkAtMs: 0,
      lastErrorAtMs: 0,
      lastHttpStatus: null,
      consecutive429s: 0,
      consecutiveFailures: 0,
      lastErrorMsg: config.readRpcEndpoints.some((u) => classifyProviderKey(u) === "alchemy")
        ? null
        : "Not configured in RPC_ENDPOINTS",
    });

    const endpointEntries = [
      ...config.readRpcEndpoints.map((url) => ({ url, isBackup: false })),
      ...(config.rpcBackupEndpoints ?? [])
        .filter((url) => !config.readRpcEndpoints.includes(url))
        .map((url) => ({ url, isBackup: true })),
    ];

    this.readSlots = endpointEntries.map(({ url, isBackup }) => {
      const rpsCap = isBackup
        ? this.backupMaxRps
        : Math.min(this.maxRpsPerEndpoint, inferEndpointRpsCap(url, perEndpointRps));
      this.readGates.set(
        url,
        url === this.heliusUrl ? this.heliusGate : new EndpointGate(rpsCap)
      );
      const pKey = classifyProviderKey(url);
      if (pKey === "other" && !this.providerHealth.has(url)) {
        this.providerHealth.set(url, {
          key: "other",
          name: maskUrl(url),
          configured: true,
          status: "OK",
          lastOkAtMs: 0,
          lastErrorAtMs: 0,
          lastHttpStatus: null,
          consecutive429s: 0,
          consecutiveFailures: 0,
          lastErrorMsg: null,
        });
      }
      return {
        url,
        label: maskUrl(url),
        weight: inferEndpointWeight(url),
        connection: new Connection(url, {
          commitment: "confirmed",
          disableRetryOnRateLimit: true,
        }),
        kitRpc: createSolanaRpc(url),
        isBackup,
        rpsCap,
        consecutiveFailures: 0,
        recent429Streak: 0,
        cooldownUntilMs: 0,
        nextAvailableAtMs: 0,
        windowStartMs: Date.now(),
        windowCount: 0,
        last429AtMs: 0,
      };
    });

    this.weightedSchedule = [];
    this.readSlots.forEach((slot, idx) => {
      for (let w = 0; w < slot.weight; w++) {
        this.weightedSchedule.push(idx);
      }
    });

    console.log(
      `[RPC] Initialized ${this.readSlots.length} read endpoint(s) (schedule length ${this.weightedSchedule.length}) + dedicated Helius execution endpoint (${maskUrl(this.heliusUrl)}).`
    );
  }

  public getReadPoolSize(): number {
    return this.readSlots.length;
  }

  public getPrivateReadPoolSize(): number {
    return this.readSlots.filter(
      (s) => !s.url.includes("mainnet-beta.solana.com") && !s.url.includes("devnet.solana.com")
    ).length;
  }

  public getExecutionConnection(): Connection {
    return this.heliusConnection;
  }

  /** Reads (market load, vault states) use RPC_ENDPOINTS, not the Helius send path. */
  public getReadConnection(): Connection {
    return this.readConnection;
  }

  /** Same read endpoint as a plain URL, for SDK clients that take a url. */
  public getReadRpcUrl(): string {
    return this.readRpcUrl;
  }

  /** Provider-reported per-method batch caps, keyed `${label}|${endpointLabel}`. */
  private readonly learnedAccountCaps = new Map<string, number>();

  /** Batch methods that some free endpoints reject; used only to pick a longer blocklist window. */
  private static readonly FRAGILE_BATCH_LABELS = new Set([
    "kaminoFetchObligations",
    "fetchALTsBatch",
    "qualifyMints",
    "prewarmAtas",
    "jupLoadVaultStatesBatch",
  ]);

  private isLabelBlocked(slot: ReadEndpointSlot, label: string): boolean {
    const key = `${label}|${slot.url}`;
    const until = this.labelBlocklist.get(key);
    if (until === undefined) return false;
    if (until <= Date.now()) {
      this.labelBlocklist.delete(key);
      return false;
    }
    return true;
  }

  private blockLabel(slot: ReadEndpointSlot, label: string, ms: number): void {
    this.labelBlocklist.set(`${label}|${slot.url}`, Date.now() + ms);
  }

  /** Remember a provider's account-count cap parsed from "Too many inputs ... max N". */
  private learnAccountCap(label: string, endpointLabel: string, err: unknown): void {
    const match = /max\s+(\d+)/i.exec(err instanceof Error ? err.message : String(err));
    if (!match) return;
    const cap = Math.floor(Number(match[1]));
    if (!Number.isFinite(cap) || cap < 1) return;
    const key = `${label}|${endpointLabel}`;
    if (this.learnedAccountCaps.get(key) === cap) return;
    this.learnedAccountCaps.set(key, cap);
    console.log(`[RPC] Learned cap ${cap} accounts for ${label} on ${endpointLabel}`);
  }

  /** Smallest learned per-request account cap for a method across endpoints, or null. */
  public getLearnedAccountCap(label: string): number | null {
    let cap: number | null = null;
    for (const [key, value] of this.learnedAccountCaps.entries()) {
      if (!key.startsWith(`${label}|`)) continue;
      cap = cap === null ? value : Math.min(cap, value);
    }
    return cap;
  }

  /** Sliding 1s request budget per endpoint, so no single provider gets saturated. */
  private refillWindow(slot: ReadEndpointSlot, now: number): void {
    if (now - slot.windowStartMs >= 1000) {
      slot.windowStartMs = now;
      slot.windowCount = 0;
    }
  }

  private loadRatio(slot: ReadEndpointSlot): number {
    this.refillWindow(slot, Date.now());
    return slot.rpsCap <= 0 ? 1 : slot.windowCount / slot.rpsCap;
  }

  private pickNextReadSlot(label: string): ReadEndpointSlot {
    const now = Date.now();
    const total = this.weightedSchedule.length;

    for (let i = 0; i < total; i++) {
      const slotIndex = this.weightedSchedule[(this.scheduleCursor + i) % total];
      const slot = this.readSlots[slotIndex];
      if (slot.cooldownUntilMs > now) continue;
      if (this.isLabelBlocked(slot, label)) continue;
      this.refillWindow(slot, now);
      if (slot.windowCount >= slot.rpsCap) continue;
      this.scheduleCursor = (this.scheduleCursor + i + 1) % total;
      slot.windowCount += 1;
      return slot;
    }

    // Everything is cooling down or saturated: take the least-loaded eligible slot, but only
    // fall back to a cooling endpoint (e.g. a quarantined one) when nothing else exists.
    const candidates = this.readSlots.filter((s) => !this.isLabelBlocked(s, label));
    const eligible = candidates.length > 0 ? candidates : this.readSlots;
    const ready = eligible.filter((s) => s.cooldownUntilMs <= now);
    const pool = ready.length > 0 ? ready : eligible;
    let best = pool[0];
    for (const slot of pool) {
      if (this.loadRatio(slot) < this.loadRatio(best)) best = slot;
    }
    this.refillWindow(best, now);
    best.windowCount += 1;
    return best;
  }

  public setHealthListener(listener: ((event: RpcHealthAlertEvent) => void) | null): void {
    this.healthListener = listener;
    if (!this.rpcMetricsTimer) {
      this.rpcMetricsTimer = setInterval(() => this.flushRpcMetrics(), 300_000);
      this.rpcMetricsTimer.unref?.();
    }
  }

  private recordRpcCallMetric(endpointLabel: string, method: string): void {
    const key = `${method}@${endpointLabel}`;
    this.rpcCallCounts.set(key, (this.rpcCallCounts.get(key) ?? 0) + 1);
  }

  private recordRpc429Metric(endpointLabel: string, method: string): void {
    const key = `${method}@${endpointLabel}`;
    this.rpc429Counts.set(key, (this.rpc429Counts.get(key) ?? 0) + 1);
  }

  private flushRpcMetrics(): void {
    const elapsedMin = Math.max(0.1, (Date.now() - this.rpcMetricsWindowStartMs) / 60_000);
    let totalCalls = 0;
    const byEndpoint = new Map<string, number>();
    const byMethod = new Map<string, number>();
    for (const [k, count] of this.rpcCallCounts.entries()) {
      totalCalls += count;
      const [method, ep] = k.split("@");
      byEndpoint.set(ep, (byEndpoint.get(ep) ?? 0) + count);
      byMethod.set(method, (byMethod.get(method) ?? 0) + count);
    }

    const epSummary = Array.from(byEndpoint.entries())
      .map(([ep, c]) => `${ep}=${(c / elapsedMin).toFixed(1)}/m(${c})`)
      .join(", ");
    const topMethods = Array.from(byMethod.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([m, c]) => `${m}=${c}`)
      .join(", ");
    const err429Summary =
      this.rpc429Counts.size > 0
        ? " | 429s={" +
          Array.from(this.rpc429Counts.entries())
            .sort((a, b) => b[1] - a[1])
            .map(([k, c]) => `${k}:${c}`)
            .join(", ") +
          "}"
        : " | 429s=0";

    console.log(
      `[RPC:Metrics] ${elapsedMin.toFixed(1)}m total=${totalCalls} (${(totalCalls / elapsedMin).toFixed(1)}/min) | endpoints={${epSummary}} | top={${topMethods}}${err429Summary}`
    );

    this.rpcCallCounts.clear();
    this.rpc429Counts.clear();
    this.rpcMetricsWindowStartMs = Date.now();
  }

  public getHealthSnapshot(): {
    helius: RpcEndpointHealth;
    alchemy: RpcEndpointHealth;
    all: RpcEndpointHealth[];
  } {
    const helius = { ...this.providerHealth.get("helius")! };
    const alchemy = { ...this.providerHealth.get("alchemy")! };
    return {
      helius,
      alchemy,
      all: Array.from(this.providerHealth.values()).map((entry) => ({ ...entry })),
    };
  }

  public async pingEndpoint(kind: "helius" | "alchemy"): Promise<{
    ok: boolean;
    latencyMs: number;
    slot?: number;
    error?: string;
    httpStatus?: number | null;
  }> {
    const startedAt = Date.now();
    if (kind === "helius") {
      try {
        await this.heliusGate.acquire();
        const slot = await this.heliusConnection.getSlot("confirmed");
        this.recordProviderSuccess(this.heliusUrl);
        return { ok: true, latencyMs: Date.now() - startedAt, slot };
      } catch (err) {
        this.recordProviderFailure(this.heliusUrl, err);
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: err instanceof Error ? err.message : String(err),
          httpStatus: extractHttpStatus(err),
        };
      }
    }

    const alchemySlot = this.readSlots.find((s) => classifyProviderKey(s.url) === "alchemy");
    if (!alchemySlot) {
      return {
        ok: false,
        latencyMs: 0,
        error: "Alchemy RPC is not configured in RPC_ENDPOINTS",
        httpStatus: null,
      };
    }

    try {
      const gate = this.readGates.get(alchemySlot.url);
      if (gate) await gate.acquire();
      const slot = await alchemySlot.connection.getSlot("confirmed");
      this.markSuccess(alchemySlot);
      return { ok: true, latencyMs: Date.now() - startedAt, slot };
    } catch (err) {
      this.markFailure(alchemySlot, err);
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
        httpStatus: extractHttpStatus(err),
      };
    }
  }

  private getOrCreateProviderHealth(url: string, fallbackLabel?: string): RpcEndpointHealth {
    const pKey = classifyProviderKey(url);
    const mapKey = pKey === "other" ? url : pKey;
    let entry = this.providerHealth.get(mapKey);
    if (!entry) {
      entry = {
        key: pKey,
        name: providerDisplayName(pKey, fallbackLabel ?? maskUrl(url)),
        configured: true,
        status: "OK",
        lastOkAtMs: 0,
        lastErrorAtMs: 0,
        lastHttpStatus: null,
        consecutive429s: 0,
        consecutiveFailures: 0,
        lastErrorMsg: null,
      };
      this.providerHealth.set(mapKey, entry);
    }
    return entry;
  }

  private recordProviderSuccess(url: string, fallbackLabel?: string): void {
    const entry = this.getOrCreateProviderHealth(url, fallbackLabel);
    const prevStatus = entry.status;
    entry.status = "OK";
    entry.lastOkAtMs = Date.now();
    entry.consecutive429s = 0;
    entry.consecutiveFailures = 0;
    entry.lastHttpStatus = null;
    entry.lastErrorMsg = null;

    if ((prevStatus === "DEGRADED" || prevStatus === "DOWN") && entry.configured) {
      this.healthListener?.({
        serviceKey: `rpc:${entry.key === "other" ? entry.name : entry.key}`,
        serviceName: entry.name,
        kind: "recovered",
        httpStatus: null,
        detail: `${entry.name} responded normally again.`,
      });
    }
  }

  private recordProviderFailure(url: string, err: unknown, fallbackLabel?: string): void {
    const entry = this.getOrCreateProviderHealth(url, fallbackLabel);
    const httpStatus = extractHttpStatus(err);
    const msg = err instanceof Error ? err.message : String(err);
    const rateLimited = isRateLimitError(err);
    const authErr = isAuthError(err, httpStatus);

    entry.lastErrorAtMs = Date.now();
    entry.lastHttpStatus = httpStatus;
    entry.lastErrorMsg = msg.slice(0, 180);
    entry.consecutiveFailures += 1;
    entry.consecutive429s = rateLimited ? entry.consecutive429s + 1 : 0;

    if (authErr) {
      entry.status = "DOWN";
      this.healthListener?.({
        serviceKey: `rpc:${entry.key === "other" ? entry.name : entry.key}`,
        serviceName: entry.name,
        kind: "auth",
        httpStatus: httpStatus ?? 401,
        detail: `${entry.name} returned ${httpStatus ?? "auth"} error: ${entry.lastErrorMsg}`,
      });
      return;
    }

    if (rateLimited) {
      entry.status = entry.consecutive429s >= 5 ? "DOWN" : "DEGRADED";
      if (entry.consecutive429s >= 5) {
        this.healthListener?.({
          serviceKey: `rpc:${entry.key === "other" ? entry.name : entry.key}`,
          serviceName: entry.name,
          kind: "rate_limit",
          httpStatus: httpStatus ?? 429,
          detail: `${entry.name} hit ${entry.consecutive429s} consecutive 429 rate-limit errors.`,
        });
      }
      return;
    }

    if (entry.consecutiveFailures >= 3) {
      entry.status = "DEGRADED";
    }
  }

  private markSuccess(slot: ReadEndpointSlot): void {
    slot.consecutiveFailures = 0;
    slot.recent429Streak = 0;
    slot.cooldownUntilMs = 0;
    this.recordProviderSuccess(slot.url, slot.label);
  }

  private markFailure(slot: ReadEndpointSlot, err: unknown, label?: string): number {
    slot.consecutiveFailures += 1;
    this.recordProviderFailure(slot.url, err, slot.label);
    const isPublic =
      slot.url.includes("mainnet-beta.solana.com") || slot.url.includes("devnet.solana.com");
    const rateLimited = isRateLimitError(err);
    if (rateLimited) slot.last429AtMs = Date.now();
    slot.recent429Streak = rateLimited ? slot.recent429Streak + 1 : 0;
    const baseMs = rateLimited
      ? isPublic || slot.isBackup
        ? 15_000
        : this.cooldown429Ms
      : isPublic
        ? 15_000
        : 750;
    const backoffMs = Math.min(60_000, baseMs * Math.pow(2, slot.consecutiveFailures - 1));
    const quarantined = rateLimited && slot.recent429Streak >= RPC_429_QUARANTINE_STRIKES;
    const appliedMs = quarantined ? Math.max(backoffMs, RPC_429_QUARANTINE_MS) : backoffMs;
    slot.cooldownUntilMs = Date.now() + appliedMs;
    if (quarantined) {
      console.warn(
        `[RPC] Quarantining ${slot.label} for ${Math.round(appliedMs / 60_000)}m after ${slot.recent429Streak} consecutive 429s.`
      );
    }
    if (label && rateLimited) {
      const fragile = RpcManager.FRAGILE_BATCH_LABELS.has(label);
      this.blockLabel(slot, label, fragile ? 60_000 : 20_000);
    }
    return appliedMs;
  }

  public async withReadConnection<T>(
    label: string,
    fn: (connection: Connection, rpcUrl: string) => Promise<T>,
    maxAttempts = Math.max(3, this.readSlots.length * 2)
  ): Promise<T> {
    return this.executeWithRotation(label, (slot) => fn(slot.connection, slot.url), maxAttempts);
  }

  public async withReadKitRpc<T>(
    label: string,
    fn: (rpc: Rpc<SolanaRpcApi>, rpcUrl: string) => Promise<T>,
    maxAttempts = Math.max(3, this.readSlots.length * 2)
  ): Promise<T> {
    return this.executeWithRotation(label, (slot) => fn(slot.kitRpc, slot.url), maxAttempts);
  }

  private async executeWithRotation<T>(
    label: string,
    fn: (slot: ReadEndpointSlot) => Promise<T>,
    maxAttempts: number
  ): Promise<T> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const slot = this.pickNextReadSlot(label);
      const now = Date.now();
      if (slot.cooldownUntilMs > now) {
        const waitMs = Math.min(5000, slot.cooldownUntilMs - now);
        await sleep(waitMs);
      }
      const gate = this.readGates.get(slot.url);
      if (gate) {
        await gate.acquire();
      }

      try {
        this.recordRpcCallMetric(slot.label, label);
        const result = await fn(slot);
        this.markSuccess(slot);
        return result;
      } catch (err) {
        lastError = err;
        this.learnAccountCap(label, slot.label, err);
        const rateLimited = isRateLimitError(err);
        if (rateLimited) {
          this.recordRpc429Metric(slot.label, label);
        }
        const transient = isTransientNetworkError(err);
        const httpStatus = extractHttpStatus(err);
        const authErr = isAuthError(err, httpStatus);

        if (authErr) {
          this.markFailure(slot, err, label);
          console.error(
            `[RPC] ${label} hit HTTP ${httpStatus ?? "auth"} error on ${slot.label} (attempt ${attempt}/${maxAttempts})`
          );
          if (this.readSlots.length > 1) {
            continue;
          }
          throw err;
        }

        if (rateLimited || transient) {
          const backoffMs = this.markFailure(slot, err, label);
          console.warn(
            `[RPC] ${label} hit ${rateLimited ? "429 rate-limit" : "transient error"} on ${slot.label} (attempt ${attempt}/${maxAttempts}), backing off ${backoffMs}ms`
          );
          if (this.readSlots.length === 1) {
            await sleep(Math.min(backoffMs, 4000));
          }
          continue;
        }

        // Non-rate-limit RPC error (e.g. account not found / program error): do not spin unnecessarily
        throw err;
      }
    }

    const detail = `[RPC] ${label} exhausted ${maxAttempts} attempt(s) across read pool: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`;
    this.healthListener?.({
      serviceKey: "rpc:pool-exhausted",
      serviceName: "RPC Read Pool",
      kind: isRateLimitError(lastError) ? "rate_limit" : "error",
      httpStatus: extractHttpStatus(lastError),
      detail,
    });
    throw new Error(detail);
  }

  public async fetchAddressLookupTables(
    addresses: PublicKey[]
  ): Promise<AddressLookupTableAccount[]> {
    const now = Date.now();
    const result: AddressLookupTableAccount[] = [];
    const missing: PublicKey[] = [];

    for (const addr of addresses) {
      const key = addr.toBase58();
      const cached = this.altCache.get(key);
      if (cached && cached.expiresAt > now) {
        result.push(cached.value);
      } else {
        missing.push(addr);
      }
    }

    if (missing.length > 0) {
      for (let i = 0; i < missing.length; i += 100) {
        const batch = missing.slice(i, i + 100);
        const infos = await this.withReadConnection("fetchALTsBatch", (conn) =>
          conn.getMultipleAccountsInfo(batch, "confirmed")
        );

        infos.forEach((info, idx) => {
          if (!info) return;
          try {
            const pk = batch[idx];
            const state = AddressLookupTableAccount.deserialize(info.data);
            const altAccount = new AddressLookupTableAccount({ key: pk, state });
            this.altCache.set(pk.toBase58(), {
              value: altAccount,
              expiresAt: now + 5 * 60_000,
            });
            result.push(altAccount);
          } catch {
            // Skip invalid/non-ALT accounts
          }
        });
      }
    }

    return result;
  }

  public async getLatestBlockhash(commitment: Commitment = "confirmed") {
    await this.heliusGate.acquire();
    try {
      const res = await this.heliusConnection.getLatestBlockhash(commitment);
      this.recordProviderSuccess(this.heliusUrl);
      return res;
    } catch (err) {
      this.recordProviderFailure(this.heliusUrl, err);
      console.warn("[RPC] Helius getLatestBlockhash failed; using read endpoint.");
      return this.readConnection.getLatestBlockhash(commitment);
    }
  }

  public async getWalletSolBalance(pubkey: PublicKey): Promise<number> {
    await this.heliusGate.acquire();
    try {
      const lamports = await this.heliusConnection.getBalance(pubkey, "confirmed");
      this.recordProviderSuccess(this.heliusUrl);
      return lamports / 1e9;
    } catch (err) {
      this.recordProviderFailure(this.heliusUrl, err);
      // A quota-dead Helius key must not crash the bot at boot.
      console.warn("[RPC] Helius getBalance failed; using read endpoint.");
      const lamports = await this.readConnection.getBalance(pubkey, "confirmed");
      return lamports / 1e9;
    }
  }

  /**
   * Dedicated Helius simulation gate returning both simulation result and context slot.
   */
  public async simulateTransactionWithSlot(
    tx: VersionedTransaction
  ): Promise<{ value: SimulatedTransactionResponse; slot: number }> {
    await this.heliusGate.acquire();
    try {
      this.recordRpcCallMetric("helius-exec", "simulateTransaction");
      const response = await this.heliusConnection.simulateTransaction(tx, {
        sigVerify: false,
        replaceRecentBlockhash: true,
        commitment: "confirmed",
      });
      this.recordProviderSuccess(this.heliusUrl);
      return { value: response.value, slot: response.context.slot };
    } catch (err) {
      if (isRateLimitError(err)) {
        this.recordRpc429Metric("helius-exec", "simulateTransaction");
      }
      this.recordProviderFailure(this.heliusUrl, err);
      throw err;
    }
  }

  /**
   * Dedicated Helius simulation gate. Must succeed before any live broadcast.
   */
  public async simulateTransaction(
    tx: VersionedTransaction
  ): Promise<SimulatedTransactionResponse> {
    const { value } = await this.simulateTransactionWithSlot(tx);
    return value;
  }

  /**
   * Dedicated Helius transaction sender with confirmation.
   */
  public async sendAndConfirmTransaction(
    tx: VersionedTransaction,
    blockhashInfo: { blockhash: string; lastValidBlockHeight: number }
  ): Promise<string> {
    const signature = await this.heliusConnection.sendTransaction(tx, {
      skipPreflight: true, // Already passed mandatory simulateTransaction gate
      maxRetries: 2,
      preflightCommitment: "confirmed",
    });

    const confirmation = await this.heliusConnection.confirmTransaction(
      {
        signature,
        blockhash: blockhashInfo.blockhash,
        lastValidBlockHeight: blockhashInfo.lastValidBlockHeight,
      },
      "confirmed"
    );

    if (confirmation.value.err) {
      throw new Error(
        `Transaction ${signature} failed on-chain: ${JSON.stringify(confirmation.value.err)}`
      );
    }

    return signature;
  }

  public isHeliusSenderEnabled(): boolean {
    return this.heliusSenderEnabled && this.heliusSenderUrl.length > 0;
  }

  /**
   * Send a signed transaction via Helius Sender (multi-path staked routing).
   * Returns the transaction signature. Mainnet only; caller must confirm separately.
   */
  public async sendTransactionViaSender(tx: VersionedTransaction): Promise<string> {
    if (!this.isHeliusSenderEnabled()) {
      throw new Error("Helius Sender is not enabled");
    }
    const body = {
      jsonrpc: "2.0",
      id: Date.now(),
      method: "sendTransaction",
      params: [Buffer.from(tx.serialize()).toString("base64"), { encoding: "base64", skipPreflight: true, maxRetries: 0 }],
    };
    const res = await fetch(this.heliusSenderUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json: { result?: string; error?: { message?: string } };
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`Helius Sender non-JSON reply: ${text.slice(0, 120)}`);
    }
    if (json.error) {
      throw new Error(json.error.message || "Helius Sender error");
    }
    if (!json.result) {
      throw new Error("Helius Sender returned no signature");
    }
    return json.result;
  }

  /**
   * Send via Helius Sender then confirm via the dedicated Helius connection.
   */
  public async sendAndConfirmTransactionViaSender(
    tx: VersionedTransaction,
    blockhashInfo: { blockhash: string; lastValidBlockHeight: number }
  ): Promise<string> {
    const signature = await this.sendTransactionViaSender(tx);
    const confirmation = await this.heliusConnection.confirmTransaction(
      {
        signature,
        blockhash: blockhashInfo.blockhash,
        lastValidBlockHeight: blockhashInfo.lastValidBlockHeight,
      },
      "confirmed"
    );
    if (confirmation.value.err) {
      throw new Error(
        `Transaction ${signature} failed on-chain: ${JSON.stringify(confirmation.value.err)}`
      );
    }
    return signature;
  }

  public isBeamEnabled(): boolean {
    return this.beamEnabled && this.beamUrl.length > 0 && this.beamApiKey.length > 0;
  }

  /**
   * Send a signed transaction via RPC Fast Beam (staked send path, beta).
   * Returns the transaction signature. Caller must confirm separately.
   */
  public async sendTransactionViaBeam(tx: VersionedTransaction): Promise<string> {
    if (!this.isBeamEnabled()) {
      throw new Error("Beam is not enabled");
    }
    const url = `${this.beamUrl}/?api_key=${encodeURIComponent(this.beamApiKey)}&mode=fastest`;
    const body = {
      jsonrpc: "2.0",
      id: Date.now(),
      method: "sendTransaction",
      params: [Buffer.from(tx.serialize()).toString("base64"), { encoding: "base64", skipPreflight: true }],
    };
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Token": this.beamApiKey },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json: { result?: string; error?: { message?: string } };
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`Beam non-JSON reply: ${text.slice(0, 120)}`);
    }
    if (json.error) {
      throw new Error(json.error.message || "Beam error");
    }
    if (!json.result) {
      throw new Error("Beam returned no signature");
    }
    return json.result;
  }

  /**
   * Send via Beam then confirm via the dedicated Helius connection.
   */
  public async sendAndConfirmTransactionViaBeam(
    tx: VersionedTransaction,
    blockhashInfo: { blockhash: string; lastValidBlockHeight: number }
  ): Promise<string> {
    const signature = await this.sendTransactionViaBeam(tx);
    const confirmation = await this.heliusConnection.confirmTransaction(
      {
        signature,
        blockhash: blockhashInfo.blockhash,
        lastValidBlockHeight: blockhashInfo.lastValidBlockHeight,
      },
      "confirmed"
    );
    if (confirmation.value.err) {
      throw new Error(
        `Transaction ${signature} failed on-chain: ${JSON.stringify(confirmation.value.err)}`
      );
    }
    return signature;
  }

  /**
   * Paginated Helius getProgramAccountsV2 helper (limit=2500, loops until paginationKey is null).
   * Supports changedSinceSlot for incremental background refreshes without triggering 429s or
   * Helius "Request deprioritized" errors on large program state scans.
   */
  public async getProgramAccountsV2(params: {
    programId: string;
    filters?: Array<
      | { dataSize: number }
      | { memcmp: { offset: number; bytes: string; encoding?: "base58" | "base64" } }
    >;
    dataSlice?: { offset: number; length: number };
    changedSinceSlot?: number;
    limit?: number;
    commitment?: Commitment;
  }): Promise<{ accounts: ProgramAccountV2Item[]; slot: number }> {
    try {
      return await this.getProgramAccountsV2ViaHelius(params);
    } catch (err) {
      if (params.changedSinceSlot !== undefined && params.changedSinceSlot > 0) {
        // Standard RPC cannot filter by "changed since slot", so only a full
        // sweep may use the fallback. An incremental pass retries Helius later.
        throw err;
      }
      return this.getProgramAccountsViaPool(params, err);
    }
  }

  /**
   * Full-sweep fallback on the rotating free RPC pool. Helius is the only
   * provider for getProgramAccountsV2, so without this one 429 stops all
   * market indexing.
   */
  private async getProgramAccountsViaPool(
    params: {
      programId: string;
      filters?: Array<
        | { dataSize: number }
        | { memcmp: { offset: number; bytes: string; encoding?: "base58" | "base64" } }
      >;
      dataSlice?: { offset: number; length: number };
      commitment?: Commitment;
    },
    firstErr: unknown
  ): Promise<{ accounts: ProgramAccountV2Item[]; slot: number }> {
    const programId = new PublicKey(params.programId);
    const commitment = params.commitment ?? "confirmed";
    const res = await this.withReadConnection("kaminoProgramAccounts", async (conn) => {
      const slot = await conn.getSlot(commitment);
      const accounts = await conn.getProgramAccounts(programId, {
        commitment,
        ...(params.dataSlice ? { dataSlice: params.dataSlice } : {}),
        ...(params.filters && params.filters.length > 0
          ? { filters: params.filters as any }
          : {}),
      });
      return { slot, accounts };
    });
    console.warn(
      `[RPC] v2 unavailable (${firstErr instanceof Error ? firstErr.message : String(firstErr)}); full sweep served by fallback getProgramAccounts (${res.accounts.length} accounts).`
    );
    return {
      accounts: res.accounts.map((a) => ({
        pubkey: a.pubkey.toBase58(),
        dataBase64: "",
        lamports: a.account.lamports,
        owner: a.account.owner.toBase58(),
        executable: a.account.executable,
      })),
      slot: res.slot,
    };
  }

  private async getProgramAccountsV2ViaHelius(params: {
    programId: string;
    filters?: Array<
      | { dataSize: number }
      | { memcmp: { offset: number; bytes: string; encoding?: "base58" | "base64" } }
    >;
    dataSlice?: { offset: number; length: number };
    changedSinceSlot?: number;
    limit?: number;
    commitment?: Commitment;
  }): Promise<{ accounts: ProgramAccountV2Item[]; slot: number }> {
    const limit = params.limit ?? 2500;
    const commitment = params.commitment ?? "confirmed";
    const accounts: ProgramAccountV2Item[] = [];
    let paginationKey: string | null = null;
    let snapshotSlot = 0;

    try {
      await this.heliusGate.acquire();
      snapshotSlot = await this.heliusConnection.getSlot(commitment);
      this.recordProviderSuccess(this.heliusUrl);
    } catch (err) {
      this.recordProviderFailure(this.heliusUrl, err);
      throw err;
    }

    let page = 0;
    while (true) {
      page += 1;
      await this.heliusGate.acquire();

      const configObj: Record<string, unknown> = {
        encoding: "base64",
        commitment,
        limit,
      };
      if (params.filters && params.filters.length > 0) {
        configObj.filters = params.filters;
      }
      if (params.dataSlice) {
        configObj.dataSlice = params.dataSlice;
      }
      if (params.changedSinceSlot !== undefined && params.changedSinceSlot > 0) {
        configObj.changedSinceSlot = params.changedSinceSlot;
      }
      if (paginationKey) {
        configObj.paginationKey = paginationKey;
      }

      const body = {
        jsonrpc: "2.0",
        id: page,
        method: "getProgramAccountsV2",
        params: [params.programId, configObj],
      };

      this.recordRpcCallMetric("helius-v2", "getProgramAccountsV2");

      // A full market index is many sequential pages; one 429 must not abort the whole sweep,
      // otherwise the largest market is never indexed.
      let res: Response | null = null;
      let lastErrText = "";
      for (let attempt = 0; attempt < 6; attempt++) {
        if (attempt > 0) {
          await this.heliusGate.acquire();
          await new Promise((r) => setTimeout(r, Math.min(8000, 400 * 2 ** attempt)));
        }
        const attemptRes = await fetch(this.heliusUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        res = attemptRes;
        if (attemptRes.ok) break;
        lastErrText = await attemptRes.text().catch(() => attemptRes.statusText);
        if (attemptRes.status === 429) {
          this.recordRpc429Metric("helius-v2", "getProgramAccountsV2");
        }
        if (attemptRes.status !== 429 && attemptRes.status < 500) break;
        console.warn(
          `[RPC] getProgramAccountsV2 page ${page} HTTP ${attemptRes.status}, retry ${attempt + 1}/6`
        );
      }

      if (!res || !res.ok) {
        const err = new Error(
          `getProgramAccountsV2 HTTP ${res?.status ?? "no response"}: ${lastErrText}`
        );
        this.recordProviderFailure(this.heliusUrl, err);
        throw err;
      }

      const json = (await res.json()) as {
        error?: { code?: number; message?: string };
        result?:
          | {
              accounts?: Array<{
                pubkey: string;
                account: {
                  data: [string, string] | string;
                  lamports: number;
                  owner: string;
                  executable: boolean;
                };
              }>;
              paginationKey?: string | null;
            }
          | {
              context?: { slot?: number };
              value?: {
                accounts?: Array<{
                  pubkey: string;
                  account: {
                    data: [string, string] | string;
                    lamports: number;
                    owner: string;
                    executable: boolean;
                  };
                }>;
                paginationKey?: string | null;
              };
            };
      };

      if (json.error) {
        const err = new Error(
          `getProgramAccountsV2 RPC error ${json.error.code ?? ""}: ${json.error.message ?? "unknown"}`
        );
        this.recordProviderFailure(this.heliusUrl, err);
        throw err;
      }

      this.recordProviderSuccess(this.heliusUrl);

      const rawResult = json.result as Record<string, unknown> | undefined;
      const container = (rawResult && "value" in rawResult
        ? (rawResult.value as Record<string, unknown>)
        : rawResult) as
        | {
            accounts?: Array<{
              pubkey: string;
              account: {
                data: [string, string] | string;
                lamports: number;
                owner: string;
                executable: boolean;
              };
            }>;
            paginationKey?: string | null;
          }
        | undefined;

      const pageAccounts = container?.accounts ?? [];
      for (const item of pageAccounts) {
        const rawData = item.account?.data;
        const dataBase64 = Array.isArray(rawData) ? rawData[0] : typeof rawData === "string" ? rawData : "";
        accounts.push({
          pubkey: item.pubkey,
          dataBase64,
          lamports: item.account?.lamports ?? 0,
          owner: item.account?.owner ?? params.programId,
          executable: Boolean(item.account?.executable),
        });
      }

      paginationKey = container?.paginationKey ?? null;
      if (!paginationKey || pageAccounts.length === 0) {
        break;
      }
    }

    return { accounts, slot: snapshotSlot };
  }
}
