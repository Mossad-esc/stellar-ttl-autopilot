const STROOPS_PER_XLM = 10_000_000;

export interface GuardrailConfig {
  autoSignEnabled: boolean;
  dryRun: boolean;
  maxFeeStroopsPerTx: number;
  dailyXlmSpendCap: number;
}

export interface GuardrailInput {
  estimatedFeeStroops: number;
  spentTodayStroops: number;
  allTargetsAllowlisted: boolean;
}

export interface GuardrailDecision {
  allowed: boolean;
  mode: "submit" | "dry_run" | "blocked";
  reason: string | null;
  dailyCapStroops: number;
  remainingCapStroops: number;
}

export function evaluateGuardrails(
  config: GuardrailConfig,
  input: GuardrailInput,
): GuardrailDecision {
  const dailyCapStroops = Math.floor(config.dailyXlmSpendCap * STROOPS_PER_XLM);
  const remainingCapStroops = Math.max(0, dailyCapStroops - input.spentTodayStroops);

  if (!config.autoSignEnabled) {
    return {
      allowed: false,
      mode: "blocked",
      reason: "Auto-signing is disabled (AUTO_SIGN_ENABLED=false)",
      dailyCapStroops,
      remainingCapStroops,
    };
  }

  if (!input.allTargetsAllowlisted) {
    return {
      allowed: false,
      mode: "blocked",
      reason: "One or more targets are not allowlisted for auto-signing",
      dailyCapStroops,
      remainingCapStroops,
    };
  }

  if (input.estimatedFeeStroops > config.maxFeeStroopsPerTx) {
    return {
      allowed: false,
      mode: "blocked",
      reason: `Estimated fee (${input.estimatedFeeStroops} stroops) exceeds MAX_FEE_STROOPS_PER_TX (${config.maxFeeStroopsPerTx})`,
      dailyCapStroops,
      remainingCapStroops,
    };
  }

  if (input.spentTodayStroops + input.estimatedFeeStroops > dailyCapStroops) {
    return {
      allowed: false,
      mode: "blocked",
      reason: `Transaction fee would exceed DAILY_XLM_SPEND_CAP (${config.dailyXlmSpendCap} XLM)`,
      dailyCapStroops,
      remainingCapStroops,
    };
  }

  if (config.dryRun) {
    return {
      allowed: true,
      mode: "dry_run",
      reason: "DRY_RUN=true: transaction simulated and logged without submission",
      dailyCapStroops,
      remainingCapStroops,
    };
  }

  return {
    allowed: true,
    mode: "submit",
    reason: null,
    dailyCapStroops,
    remainingCapStroops,
  };
}
