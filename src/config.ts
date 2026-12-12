import fs from "node:fs";
import path from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import dotenv from "dotenv";
import { isLivePhraseValid } from "./mode-guard.js";

dotenv.config();

export interface AllowedToken {
  symbol: "SOL" | "USDC" | "USDT" | "JitoSOL" | "mSOL" | "WBTC" | "WETH" | "JLP";
  mint: string;
  decimals: number;
  isStableUsd: boolean;
}

export const ALL_SUPPORTED_TOKENS: Readonly<Record<string, AllowedToken>> = {
  // Wrapped SOL
  So11111111111111111111111111111111111111112: {
    symbol: "SOL",
    mint: "So11111111111111111111111111111111111111112",
    decimals: 9,
    isStableUsd: false,
  },
  // Circle USDC
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: {
    symbol: "USDC",
    mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    decimals: 6,
    isStableUsd: true,
  },
  // Tether USDT
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: {
    symbol: "USDT",
    mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
    decimals: 6,
    isStableUsd: true,
  },
  // Jito Staked SOL
  J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn: {
    symbol: "JitoSOL",
    mint: "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn",
    decimals: 9,
    isStableUsd: false,
  },
  // Marinade Staked SOL
  mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So: {
    symbol: "mSOL",
    mint: "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So",
    decimals: 9,
    isStableUsd: false,
  },
  // Wormhole Portal WBTC
  "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh": {
    symbol: "WBTC",
    mint: "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh",
    decimals: 8,
    isStableUsd: false,
  },
  // Wormhole Portal WETH
  "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs": {
    symbol: "WETH",
    mint: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs",
    decimals: 8,
    isStableUsd: false,
  },
  // Jupiter Perps LP (JLP)
  "27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4": {
    symbol: "JLP",
    mint: "27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4",
    decimals: 6,
    isStableUsd: false,
  },
};

function buildAllowedTokens(rawSymbols: string | undefined): Record<string, AllowedToken> {
  const tokensRaw = rawSymbols?.trim() || "SOL,USDC";
  const requested = tokensRaw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (requested.length === 0) {
    throw new Error("ALLOWED_TOKENS cannot be empty. Default is SOL,USDC.");
  }

  const bySymbol = new Map<string, AllowedToken>();
  for (const token of Object.values(ALL_SUPPORTED_TOKENS)) {
    bySymbol.set(token.symbol.toLowerCase(), token);
  }

  const selected: Record<string, AllowedToken> = {};
  for (const sym of requested) {
    const match = bySymbol.get(sym);
    if (!match) {
      const valid = Array.from(bySymbol.values())
        .map((t) => t.symbol)
        .join(", ");
      throw new Error(`Unsupported token "${sym}" in ALLOWED_TOKENS. Supported: ${valid}`);
    }
    selected[match.mint] = match;
  }

  return selected;
}

/**
 * Active high-liquidity collateral & debt allowlist (defaults to SOL,USDC for $1 ATA rent protection).
 */
export const ALLOWED_TOKENS: Readonly<Record<string, AllowedToken>> = buildAllowedTokens(
  process.env.ALLOWED_TOKENS
);

export const USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
export const WSOL_MINT = new PublicKey("So11111111111111111111111111111111111111112");
export const KAMINO_DEFAULT_MAIN_MARKET = "7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF";
export const KAMINO_JLP_MARKET = "DxXdAyU3kCjnyggvHmY5nAwg5cRbbmdyX3npfDMjjMek";
export const KAMINO_ALTCOINS_MARKET = "ByYiZxp8QrdN9qbdtaAiePN8AAr3qvTPppNJDpf5DVJ5";
export const KAMINO_DEFAULT_MARKETS = [
  KAMINO_DEFAULT_MAIN_MARKET,
  KAMINO_JLP_MARKET,
] as const;

export const JITO_TIP_ACCOUNTS = [
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
] as const;

export const DEFAULT_JITO_ENDPOINTS = [
  "https://frankfurt.mainnet.block-engine.jito.wtf/api/v1/bundles",
  "https://amsterdam.mainnet.block-engine.jito.wtf/api/v1/bundles",
  "https://ny.mainnet.block-engine.jito.wtf/api/v1/bundles",
] as const;

export const DEFAULT_JITO_TIP_STREAM_URL = "wss://bundles.jito.wtf/api/v1/bundles/tip_stream";
export const MAX_ALLOWED_SLIPPAGE_BPS = 150; // Hard 1.5% cap

export type SolanaCluster = "mainnet-beta" | "devnet";
export type JupiterLendMarket = "main" | "ethena" | "galaxy";

export interface BotConfig {
  dryRun: boolean;
  /** True only when DRY_RUN=false is paired with a valid LIVE_MODE_CONFIRM_PHRASE. */
  liveModeConfirmed: boolean;
  cluster: SolanaCluster;
  heliusRpcUrl: string;
  heliusWsUrl: string;
  heliusApiKey: string;
  heliusSenderUrl: string;
  heliusSenderEnabled: boolean;
  beamEnabled: boolean;
  beamUrl: string;
  beamApiKey: string;
  readRpcEndpoints: string[];
  rpcBackupEndpoints: string[];
  rpcMaxRpsPerEndpoint: number;
  rpcBackupMaxRps: number;
  rpc429CooldownMs: number;
  wallet: Keypair;
  simulationPublicKey: PublicKey;
  isEphemeralDryRunWallet: boolean;
  mainPhantomPubkey: PublicKey | null;
  autoSweepThresholdUsdc: number;
  jitoEndpoints: string[];
  jitoTipStreamUrl: string;
  maxJitoTipLamports: number;
  profitFundedTipCapPct: number;
  allowExtraMarketTokens: boolean;
  minDebtUsd: number;
  maxDebtUsd: number;
  minProfitUsd: number;
  maxSlippageBps: number;
  killSwitchMaxLossSol: number;
  maxEquityLossUsd: number;
  scanIntervalMs: number;
  nearLiquidationHf: number;
  liquidatableHf: number;
  priorityFeeMicroLamports: number;
  computeUnitLimit: number;
  jupiterSwapApiUrl: string;
  jupiterApiKey: string;
  jupiterLendMarket: JupiterLendMarket;
  kaminoMarketAddresses: string[];
  maxExtraMarkets: number;
  telegramBotToken: string;
  telegramChatId: string;
  enableJupiterLend: boolean;
  enableKamino: boolean;
  filterStableLoops: boolean;
  stableLoopMinProfitUsd: number;
  hotAccountSubLimit: number;
  dexArbEnabled: boolean;
  dexArbDryRunOnly: boolean;
  dexArbMinSpreadPct: number;
  dexArbIntervalMs: number;
  minWalletSolReserve: number;
  maxJitoTipUsd: number;
  maxDataStaleMs: number;
}

function parseBoolean(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value.trim() === "") return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  throw new Error(`Invalid boolean env value: "${value}"`);
}

function parsePositiveNumber(name: string, value: string | undefined, defaultValue: number): number {
  if (value === undefined || value.trim() === "") return defaultValue;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Env ${name} must be a positive number, got "${value}"`);
  }
  return parsed;
}

function parseNonNegativeNumber(name: string, value: string | undefined, defaultValue: number): number {
  if (value === undefined || value.trim() === "") return defaultValue;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Env ${name} must be a non-negative number, got "${value}"`);
  }
  return parsed;
}

function parseCluster(value: string | undefined): SolanaCluster {
  const normalized = (value ?? "mainnet-beta").trim().toLowerCase();
  if (normalized === "mainnet-beta" || normalized === "mainnet") return "mainnet-beta";
  if (normalized === "devnet") return "devnet";
  throw new Error(`Unsupported SOLANA_CLUSTER "${value}". Expected mainnet-beta or devnet.`);
}

function parseJupiterMarket(value: string | undefined): JupiterLendMarket {
  const normalized = (value ?? "main").trim().toLowerCase();
  if (normalized === "main" || normalized === "ethena" || normalized === "galaxy") {
    return normalized;
  }
  throw new Error(`Unsupported JUPITER_LEND_MARKET "${value}". Expected main, ethena, or galaxy.`);
}

function resolveHeliusUrl(cluster: SolanaCluster): { url: string; wsUrl: string; apiKey: string } {
  const explicitUrl = process.env.HELIUS_RPC_URL?.trim() ?? "";
  const explicitWsUrl = process.env.HELIUS_WS_URL?.trim() ?? "";
  const apiKey = process.env.HELIUS_API_KEY?.trim() ?? "";

  if (explicitUrl) {
    if (!explicitUrl.startsWith("http://") && !explicitUrl.startsWith("https://")) {
      throw new Error(`HELIUS_RPC_URL must start with http:// or https://`);
    }
    const derivedWs = explicitWsUrl || explicitUrl.replace(/^http/i, "ws");
    return { url: explicitUrl, wsUrl: derivedWs, apiKey };
  }

  if (apiKey) {
    const host = cluster === "devnet" ? "devnet.helius-rpc.com" : "mainnet.helius-rpc.com";
    return {
      url: `https://${host}/?api-key=${apiKey}`,
      wsUrl: explicitWsUrl || `wss://${host}/?api-key=${apiKey}`,
      apiKey,
    };
  }

  throw new Error(
    "Missing Helius configuration: set HELIUS_RPC_URL or HELIUS_API_KEY in .env for simulateTransaction and WebSocket."
  );
}

function resolveReadEndpoints(cluster: SolanaCluster, heliusUrl: string): string[] {
  const raw = process.env.RPC_ENDPOINTS?.trim() ?? "";
  const endpoints = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  for (const url of endpoints) {
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      throw new Error(`Invalid RPC URL in RPC_ENDPOINTS: "${url}"`);
    }
  }

  if (endpoints.length > 0) {
    return endpoints;
  }

  return [heliusUrl];
}

function resolveBackupEndpoints(): string[] {
  const raw = process.env.RPC_BACKUP_ENDPOINTS?.trim() ?? "";
  const endpoints = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  for (const url of endpoints) {
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      throw new Error(`Invalid RPC URL in RPC_BACKUP_ENDPOINTS: "${url}"`);
    }
  }

  return endpoints;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number.parseInt((raw ?? "").trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function loadWallet(dryRun: boolean): {
  keypair: Keypair;
  simulationPublicKey: PublicKey;
  isEphemeral: boolean;
} {
  const privateKeyRaw = process.env.WALLET_PRIVATE_KEY?.trim();
  const keypairPathRaw = process.env.WALLET_KEYPAIR_PATH?.trim();
  const dryRunPubkeyRaw = process.env.DRY_RUN_WALLET_ADDRESS?.trim();

  if (privateKeyRaw) {
    if (privateKeyRaw.startsWith("[")) {
      const bytes = JSON.parse(privateKeyRaw) as number[];
      if (!Array.isArray(bytes) || bytes.length !== 64) {
        throw new Error("WALLET_PRIVATE_KEY JSON array must contain 64 bytes.");
      }
      const kp = Keypair.fromSecretKey(Uint8Array.from(bytes));
      return { keypair: kp, simulationPublicKey: kp.publicKey, isEphemeral: false };
    }
    const decoded = bs58.decode(privateKeyRaw);
    if (decoded.length !== 64) {
      throw new Error("WALLET_PRIVATE_KEY base58 string must decode to 64 bytes.");
    }
    const kp = Keypair.fromSecretKey(decoded);
    return { keypair: kp, simulationPublicKey: kp.publicKey, isEphemeral: false };
  }

  if (keypairPathRaw) {
    const resolved = path.resolve(keypairPathRaw);
    if (!fs.existsSync(resolved)) {
      throw new Error(`WALLET_KEYPAIR_PATH file not found: ${resolved}`);
    }
    const bytes = JSON.parse(fs.readFileSync(resolved, "utf-8")) as number[];
    const kp = Keypair.fromSecretKey(Uint8Array.from(bytes));
    return { keypair: kp, simulationPublicKey: kp.publicKey, isEphemeral: false };
  }

  if (dryRun) {
    // Safe read-only ephemeral signer for DRY_RUN simulation when no burner wallet is supplied yet.
    // Optionally accepts DRY_RUN_WALLET_ADDRESS (public key only) for funded-account simulations.
    const kp = Keypair.generate();
    const simPk = dryRunPubkeyRaw ? new PublicKey(dryRunPubkeyRaw) : kp.publicKey;
    return { keypair: kp, simulationPublicKey: simPk, isEphemeral: true };
  }

  throw new Error(
    "DRY_RUN=false requires WALLET_PRIVATE_KEY or WALLET_KEYPAIR_PATH to be configured with your burner wallet."
  );
}

export function isAllowedTokenMint(mint: string): boolean {
  return Object.prototype.hasOwnProperty.call(ALLOWED_TOKENS, mint);
}

export function getAllowedToken(mint: string): AllowedToken | undefined {
  return ALLOWED_TOKENS[mint];
}

export function loadConfig(): BotConfig {
  const dryRun = parseBoolean(process.env.DRY_RUN, true);
  const liveModeConfirmed = isLivePhraseValid(process.env.LIVE_MODE_CONFIRM_PHRASE);
  const cluster = parseCluster(process.env.SOLANA_CLUSTER);
  const { url: heliusRpcUrl, wsUrl: heliusWsUrl, apiKey: heliusApiKey } = resolveHeliusUrl(cluster);
  const heliusSenderEnabled = parseBoolean(process.env.HELIUS_SENDER_ENABLED, true);
  const heliusSenderUrlRaw = process.env.HELIUS_SENDER_URL?.trim() || "https://beta.helius-rpc.com/fast";

  // Beam (RPC Fast staked send, beta) — opt-in; not enabled by default because entitlement/pricing is unverified.
  const beamEnabled = parseBoolean(process.env.BEAM_ENABLED, false);
  const beamUrl = (process.env.BEAM_URL?.trim() || "https://beam.rpcfast.com").replace(/\/+$/, "");
  let beamApiKey = process.env.BEAM_API_KEY?.trim() || "";
  if (!beamApiKey) {
    // Reuse the api_key already embedded in the RPC Fast endpoint, if present.
    for (const ep of resolveReadEndpoints(cluster, heliusRpcUrl)) {
      try {
        const u = new URL(ep);
        const k = u.searchParams.get("api_key") || u.searchParams.get("api-key");
        if (k) {
          beamApiKey = k;
          break;
        }
      } catch {
        // ignore
      }
    }
  }
  const heliusSenderUrl = heliusSenderUrlRaw.includes("api-key=")
    ? heliusSenderUrlRaw
    : `${heliusSenderUrlRaw}${heliusSenderUrlRaw.includes("?") ? "&" : "?"}api-key=${heliusApiKey}`;
  const readRpcEndpoints = resolveReadEndpoints(cluster, heliusRpcUrl);
  const rpcBackupEndpoints = resolveBackupEndpoints();
  const rpcMaxRpsPerEndpoint = parsePositiveInt(process.env.RPC_MAX_RPS_PER_ENDPOINT, 6);
  const rpcBackupMaxRps = parsePositiveInt(process.env.RPC_BACKUP_MAX_RPS, 2);
  const rpc429CooldownMs = parsePositiveInt(process.env.RPC_429_COOLDOWN_MS, 5000);
  const {
    keypair: wallet,
    simulationPublicKey,
    isEphemeral: isEphemeralDryRunWallet,
  } = loadWallet(dryRun);

  const mainPhantomRaw = process.env.MAIN_PHANTOM_PUBKEY?.trim() ?? "";
  const mainPhantomPubkey = mainPhantomRaw ? new PublicKey(mainPhantomRaw) : null;
  const autoSweepThresholdUsdc = parseNonNegativeNumber(
    "AUTO_SWEEP_THRESHOLD_USDC",
    process.env.AUTO_SWEEP_THRESHOLD_USDC,
    2.0
  );

  const jitoEndpointsRaw = process.env.JITO_ENDPOINTS?.trim() ?? "";
  const jitoEndpoints = jitoEndpointsRaw
    ? jitoEndpointsRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [...DEFAULT_JITO_ENDPOINTS];
  const jitoTipStreamUrl =
    process.env.JITO_TIP_STREAM_URL?.trim() || DEFAULT_JITO_TIP_STREAM_URL;
  const maxJitoTipLamports = Math.round(
    parsePositiveNumber("MAX_JITO_TIP_LAMPORTS", process.env.MAX_JITO_TIP_LAMPORTS, 100_000)
  );
  if (maxJitoTipLamports < 10_000) {
    throw new Error(
      `MAX_JITO_TIP_LAMPORTS (${maxJitoTipLamports}) must be at least 10,000 lamports.`
    );
  }

  const profitFundedTipCapPct = parsePositiveNumber(
    "PROFIT_FUNDED_TIP_CAP_PCT",
    process.env.PROFIT_FUNDED_TIP_CAP_PCT,
    0.8
  );
  if (profitFundedTipCapPct < 0.05 || profitFundedTipCapPct > 0.95) {
    throw new Error(
      `PROFIT_FUNDED_TIP_CAP_PCT (${profitFundedTipCapPct}) must be between 0.05 and 0.95.`
    );
  }

  const allowExtraMarketTokens = parseBoolean(
    process.env.ALLOW_EXTRA_MARKET_TOKENS,
    dryRun
  );

  const minDebtUsd = parsePositiveNumber("MIN_DEBT_USD", process.env.MIN_DEBT_USD, 20);
  const maxDebtUsd = parsePositiveNumber("MAX_DEBT_USD", process.env.MAX_DEBT_USD, 25000);
  if (minDebtUsd > maxDebtUsd) {
    throw new Error(`MIN_DEBT_USD (${minDebtUsd}) cannot exceed MAX_DEBT_USD (${maxDebtUsd})`);
  }

  const minProfitUsd = parsePositiveNumber("MIN_PROFIT_USD", process.env.MIN_PROFIT_USD, 0.75);

  const requestedSlippageBps = Math.round(
    parsePositiveNumber("MAX_SLIPPAGE_BPS", process.env.MAX_SLIPPAGE_BPS, 150)
  );
  if (requestedSlippageBps > MAX_ALLOWED_SLIPPAGE_BPS) {
    throw new Error(
      `MAX_SLIPPAGE_BPS (${requestedSlippageBps}) exceeds hard safety cap of ${MAX_ALLOWED_SLIPPAGE_BPS} (1.5%).`
    );
  }

  const killSwitchMaxLossSol = parsePositiveNumber(
    "MAX_SOL_LOSS",
    process.env.MAX_SOL_LOSS ?? process.env.KILL_SWITCH_MAX_LOSS_SOL,
    0.002
  );
  const maxEquityLossUsd = parsePositiveNumber(
    "MAX_EQUITY_LOSS_USD",
    process.env.MAX_EQUITY_LOSS_USD,
    0.15
  );
  const scanIntervalMs = Math.round(
    parsePositiveNumber("SCAN_INTERVAL_MS", process.env.SCAN_INTERVAL_MS, 3000)
  );
  const nearLiquidationHf = parsePositiveNumber(
    "NEAR_LIQUIDATION_HF",
    process.env.NEAR_LIQUIDATION_HF,
    1.02
  );
  const liquidatableHf = parsePositiveNumber(
    "LIQUIDATABLE_HF",
    process.env.LIQUIDATABLE_HF,
    1.0
  );

  const priorityFeeMicroLamports = Math.round(
    parseNonNegativeNumber(
      "PRIORITY_FEE_MICRO_LAMPORTS",
      process.env.PRIORITY_FEE_MICRO_LAMPORTS,
      50000
    )
  );
  const computeUnitLimit = Math.round(
    parsePositiveNumber("COMPUTE_UNIT_LIMIT", process.env.COMPUTE_UNIT_LIMIT, 1000000)
  );

  const jupiterSwapApiUrl = (
    process.env.JUPITER_SWAP_API_URL?.trim() || "https://api.jup.ag/swap/v1"
  ).replace(/\/+$/, "");
  const jupiterApiKey = process.env.JUPITER_API_KEY?.trim() ?? "";
  const jupiterLendMarket = parseJupiterMarket(process.env.JUPITER_LEND_MARKET);

  const kaminoRaw = process.env.KAMINO_MARKETS?.trim() || KAMINO_DEFAULT_MARKETS.join(",");
  const kaminoMarketAddresses = kaminoRaw
    .split(",")
    .map((m) => m.trim())
    .filter((m) => m.length > 0);
  for (const addr of kaminoMarketAddresses) {
    new PublicKey(addr); // Validates base58 pubkey
  }

  const maxExtraMarkets = Math.round(
    parseNonNegativeNumber("MAX_EXTRA_MARKETS", process.env.MAX_EXTRA_MARKETS, 5)
  );

  const telegramBotToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? "";
  const telegramChatId = process.env.TELEGRAM_CHAT_ID?.trim() ?? "";

  const enableJupiterLend = parseBoolean(process.env.ENABLE_JUPITER_LEND, true);
  const enableKamino = parseBoolean(process.env.ENABLE_KAMINO, true);
  const filterStableLoops = parseBoolean(process.env.FILTER_STABLE_LOOPS, true);
  const stableLoopMinProfitUsd = parsePositiveNumber(
    "STABLE_LOOP_MIN_PROFIT_USD",
    process.env.STABLE_LOOP_MIN_PROFIT_USD,
    2.5
  );
  const hotAccountSubLimit = Math.min(
    25,
    Math.max(
      5,
      Math.round(parsePositiveNumber("HOT_ACCOUNT_SUB_LIMIT", process.env.HOT_ACCOUNT_SUB_LIMIT, 20))
    )
  );
  const dexArbEnabled = parseBoolean(process.env.DEX_ARB_ENABLED, false);
  const dexArbDryRunOnly = parseBoolean(process.env.DEX_ARB_DRY_RUN_ONLY, true);
  const dexArbMinSpreadPct = parsePositiveNumber(
    "DEX_ARB_MIN_SPREAD_PCT",
    process.env.DEX_ARB_MIN_SPREAD_PCT,
    0.35
  );
  const dexArbIntervalMs = Math.round(
    parsePositiveNumber("DEX_ARB_INTERVAL_MS", process.env.DEX_ARB_INTERVAL_MS, 15_000)
  );
  const minWalletSolReserve = parseNonNegativeNumber(
    "MIN_WALLET_SOL_RESERVE",
    process.env.MIN_WALLET_SOL_RESERVE,
    0.02
  );
  const maxJitoTipUsd = parsePositiveNumber(
    "MAX_JITO_TIP_USD",
    process.env.MAX_JITO_TIP_USD,
    2.0
  );
  const maxDataStaleMs = Math.round(
    parsePositiveNumber("MAX_DATA_STALE_MS", process.env.MAX_DATA_STALE_MS, 15_000)
  );

  return {
    dryRun,
    liveModeConfirmed,
    cluster,
    heliusRpcUrl,
    heliusWsUrl,
    heliusApiKey,
    heliusSenderUrl,
    heliusSenderEnabled,
    beamEnabled,
    beamUrl,
    beamApiKey,
    readRpcEndpoints,
    rpcBackupEndpoints,
    rpcMaxRpsPerEndpoint,
    rpcBackupMaxRps,
    rpc429CooldownMs,
    wallet,
    simulationPublicKey,
    isEphemeralDryRunWallet,
    mainPhantomPubkey,
    autoSweepThresholdUsdc,
    jitoEndpoints,
    jitoTipStreamUrl,
    maxJitoTipLamports,
    profitFundedTipCapPct,
    allowExtraMarketTokens,
    minDebtUsd,
    maxDebtUsd,
    minProfitUsd,
    maxSlippageBps: requestedSlippageBps,
    killSwitchMaxLossSol,
    maxEquityLossUsd,
    scanIntervalMs,
    nearLiquidationHf,
    liquidatableHf,
    priorityFeeMicroLamports,
    computeUnitLimit,
    jupiterSwapApiUrl,
    jupiterApiKey,
    jupiterLendMarket,
    kaminoMarketAddresses,
    maxExtraMarkets,
    telegramBotToken,
    telegramChatId,
    enableJupiterLend,
    enableKamino,
    filterStableLoops,
    stableLoopMinProfitUsd,
    hotAccountSubLimit,
    dexArbEnabled,
    dexArbDryRunOnly,
    dexArbMinSpreadPct,
    dexArbIntervalMs,
    minWalletSolReserve,
    maxJitoTipUsd,
    maxDataStaleMs,
  };
}
