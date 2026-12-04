export interface NetProfitInputs {
  grossProceedsUsd: number;
  flashLoanFeeUsd?: number;
  dexSwapFeeUsd?: number;
  slippageUsd?: number;
  baseTxFeeUsd?: number;
  priorityFeeUsd?: number;
  jitoTipUsd?: number;
  protocolLiquidationFeeUsd?: number;
}

export interface NetProfitBreakdown {
  grossProceedsUsd: number;
  flashLoanFeeUsd: number;
  dexSwapFeeUsd: number;
  slippageUsd: number;
  protocolLiquidationFeeUsd: number;
  baseTxFeeUsd: number;
  priorityFeeUsd: number;
  nonTipCostsUsd: number;
  jitoTipUsd: number;
  totalCostsUsd: number;
  netProfitUsd: number;
}

/**
 * Centralized Net-Profit Calculator (P_net):
 * netProfitUsd = grossProceedsUsd - flashLoanFeeUsd - dexSwapFeeUsd - slippageUsd
 *                - protocolLiquidationFeeUsd - baseTxFeeUsd - priorityFeeUsd - jitoTipUsd
 */
export function calculateNetProfitBreakdown(inputs: NetProfitInputs): NetProfitBreakdown {
  const grossProceedsUsd = Math.max(0, inputs.grossProceedsUsd);
  const flashLoanFeeUsd = Math.max(0, inputs.flashLoanFeeUsd ?? 0);
  const dexSwapFeeUsd = Math.max(0, inputs.dexSwapFeeUsd ?? 0);
  const slippageUsd = Math.max(0, inputs.slippageUsd ?? 0);
  const protocolLiquidationFeeUsd = Math.max(0, inputs.protocolLiquidationFeeUsd ?? 0);
  const baseTxFeeUsd = Math.max(0, inputs.baseTxFeeUsd ?? 0);
  const priorityFeeUsd = Math.max(0, inputs.priorityFeeUsd ?? 0);
  const jitoTipUsd = Math.max(0, inputs.jitoTipUsd ?? 0);

  const nonTipCostsUsd =
    flashLoanFeeUsd +
    dexSwapFeeUsd +
    slippageUsd +
    protocolLiquidationFeeUsd +
    baseTxFeeUsd +
    priorityFeeUsd;

  const totalCostsUsd = nonTipCostsUsd + jitoTipUsd;
  const netProfitUsd = grossProceedsUsd - totalCostsUsd;

  return {
    grossProceedsUsd,
    flashLoanFeeUsd,
    dexSwapFeeUsd,
    slippageUsd,
    protocolLiquidationFeeUsd,
    baseTxFeeUsd,
    priorityFeeUsd,
    nonTipCostsUsd,
    jitoTipUsd,
    totalCostsUsd,
    netProfitUsd,
  };
}

/**
 * Profit-Retaining Dynamic Jito Cap:
 * T_max = max(0, G - C - M)
 */
export function computeProfitRetainingMaxTipUsd(params: {
  grossProceedsUsd: number;
  nonTipCostsUsd: number;
  minRetainedProfitUsd: number;
  maxSingleTipUsd: number;
}): number {
  const tMax = Math.max(
    0,
    params.grossProceedsUsd - params.nonTipCostsUsd - params.minRetainedProfitUsd
  );
  return Math.min(tMax, Math.max(0, params.maxSingleTipUsd));
}
