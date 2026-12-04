import type { KaminoMarket, KaminoObligation } from "@kamino-finance/klend-sdk";
import type { Address } from "@solana/kit";
import type { PublicKey } from "@solana/web3.js";
import type BN from "bn.js";
import type { JupiterLendMarket } from "./config.js";

export type ProtocolName = "JupiterLend" | "Kamino";
export type CandidateStatus = "LIQUIDATABLE" | "PRE_STAGED";

export interface BaseCandidate {
  protocol: ProtocolName;
  targetId: string;
  status: CandidateStatus;
  healthFactor: number;
  debtMint: string;
  debtSymbol: string;
  debtDecimals: number;
  collateralMint: string;
  collateralSymbol: string;
  collateralDecimals: number;
  repayAmountRaw: bigint;
  repayUsd: number;
  expectedCollateralRaw: bigint;
  expectedCollateralUsd: number;
  liquidationBonusPct: number;
  protocolLiquidationFeePct?: number;
  estimatedNetProfitUsd?: number;
  detectedAtMs: number;
}

export interface JupiterLendCandidate extends BaseCandidate {
  protocol: "JupiterLend";
  jupiterVaultId: number;
  jupiterMarket: JupiterLendMarket;
  vaultStatePubkey: PublicKey;
  topTick: number;
  liquidationTick: number;
  lookupTableAddresses: PublicKey[];
}

export interface KaminoCandidate extends BaseCandidate {
  protocol: "Kamino";
  kaminoMarketAddress: string;
  kaminoMarket: KaminoMarket;
  obligation: KaminoObligation;
  obligationOwner: Address;
  repayReserveAddress: Address;
  withdrawReserveAddress: Address;
  minCollateralReceiveAmount: BN;
  currentSlot: bigint;
  currentBlockTime: bigint;
  kaminoLtv?: number;
  kaminoUnhealthyLtv?: number;
  kaminoMarketName?: string;
}

export type LiquidationCandidate = JupiterLendCandidate | KaminoCandidate;

export interface ScanSummary {
  jupiterVaultsScanned: number;
  kaminoObligationsTracked: number;
  lowestJupiterHf: number | null;
  lowestKaminoHf: number | null;
  preStaged: LiquidationCandidate[];
  liquidatable: LiquidationCandidate[];
  durationMs: number;
}
