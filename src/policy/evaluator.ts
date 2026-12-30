import type { Policy, TtlStatus } from "../db/types";

export interface TtlEvaluation {
  status: TtlStatus;
  ledgersRemaining: number | null;
  shouldAutoExtend: boolean;
  shouldAutoRestore: boolean;
  estimatedExpiresAt: string | null;
}

export interface EvaluateTtlOptions {
  restorable?: boolean;
}

const DEFAULT_SECONDS_PER_LEDGER = 5.5;

export function evaluateTtl(
  currentLedger: number,
  liveUntilLedger: number | null,
  policy: Pick<
    Policy,
    | "warnLedgers"
    | "criticalLedgers"
    | "autoExtendLedgers"
    | "autoExtendEnabled"
    | "autoRestoreEnabled"
  > | null,
  secondsPerLedger = DEFAULT_SECONDS_PER_LEDGER,
  nowMs = Date.now(),
  options: EvaluateTtlOptions = {},
): TtlEvaluation {
  if (liveUntilLedger === null || liveUntilLedger <= currentLedger) {
    if (options.restorable === false) {
      return {
        status: "expired_temporary",
        ledgersRemaining: 0,
        shouldAutoExtend: false,
        shouldAutoRestore: false,
        estimatedExpiresAt: null,
      };
    }
    return {
      status: "archived",
      ledgersRemaining: 0,
      shouldAutoExtend: false,
      shouldAutoRestore: Boolean(policy?.autoRestoreEnabled),
      estimatedExpiresAt: null,
    };
  }

  const ledgersRemaining = liveUntilLedger - currentLedger;
  const estimatedExpiresAt = new Date(
    nowMs + ledgersRemaining * secondsPerLedger * 1000,
  ).toISOString();

  if (!policy) {
    return {
      status: "ok",
      ledgersRemaining,
      shouldAutoExtend: false,
      shouldAutoRestore: false,
      estimatedExpiresAt,
    };
  }

  let status: TtlStatus = "ok";
  if (ledgersRemaining <= policy.criticalLedgers) {
    status = "critical";
  } else if (ledgersRemaining <= policy.warnLedgers) {
    status = "warn";
  }

  const shouldAutoExtend = policy.autoExtendEnabled && ledgersRemaining <= policy.autoExtendLedgers;

  return {
    status,
    ledgersRemaining,
    shouldAutoExtend,
    shouldAutoRestore: false,
    estimatedExpiresAt,
  };
}
