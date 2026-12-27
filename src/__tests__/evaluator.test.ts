import { evaluateTtl } from "../policy/evaluator";

const basePolicy = {
  warnLedgers: 1000,
  criticalLedgers: 300,
  autoExtendLedgers: 500,
  autoExtendEnabled: true,
  autoRestoreEnabled: false,
};

describe("evaluateTtl", () => {
  it("marks entry as archived when liveUntilLedger is null or <= currentLedger", () => {
    const resNull = evaluateTtl(100, null, basePolicy);
    expect(resNull.status).toBe("archived");
    expect(resNull.ledgersRemaining).toBe(0);
    expect(resNull.shouldAutoRestore).toBe(false);

    const resExpired = evaluateTtl(100, 100, { ...basePolicy, autoRestoreEnabled: true });
    expect(resExpired.status).toBe("archived");
    expect(resExpired.shouldAutoRestore).toBe(true);
    expect(resExpired.shouldAutoExtend).toBe(false);
  });

  it("classifies ok, warn, and critical thresholds properly", () => {
    const ok = evaluateTtl(100, 1500, basePolicy, 5, 0);
    expect(ok.status).toBe("ok");
    expect(ok.ledgersRemaining).toBe(1400);
    expect(ok.shouldAutoExtend).toBe(false);
    expect(ok.estimatedExpiresAt).toBe(new Date(1400 * 5 * 1000).toISOString());

    const warn = evaluateTtl(100, 900, basePolicy, 5, 0);
    expect(warn.status).toBe("warn");
    expect(warn.shouldAutoExtend).toBe(false);

    const warnAutoExtend = evaluateTtl(100, 550, basePolicy, 5, 0);
    expect(warnAutoExtend.status).toBe("warn");
    expect(warnAutoExtend.shouldAutoExtend).toBe(true);

    const critical = evaluateTtl(100, 350, basePolicy, 5, 0);
    expect(critical.status).toBe("critical");
    expect(critical.shouldAutoExtend).toBe(true);
  });
});
