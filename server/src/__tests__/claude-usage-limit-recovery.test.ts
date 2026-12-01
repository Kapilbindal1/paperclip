import { describe, expect, it } from "vitest";
import { readHeartbeatRunErrorFamily } from "../services/heartbeat/retries.js";
import {
  classifyAdapterFailureForRecovery,
  PROVIDER_QUOTA_RECOVERY_DEFAULT_BACKOFF_MS,
} from "../services/recovery/service.js";

// AGE-448: reads recovery's existing behaviour for the runs the Claude adapter now
// labels provider_quota. No recovery policy is changed by this work.
const SPEND_NO_RESET = "You've hit your org's monthly spend limit";
const SPEND_WITH_RESET =
  "You've hit your org's monthly spend limit · run /usage-credits to ask your admin for a higher limit · your 5-hour limit resets 3:40am (Asia/Calcutta)";

function quotaRun(error: string, retryNotBefore?: string) {
  return {
    error,
    errorCode: "provider_quota",
    resultJson: {
      errorFamily: "provider_quota",
      ...(retryNotBefore
        ? { retryNotBefore, transientRetryNotBefore: retryNotBefore, providerQuotaRetryNotBefore: retryNotBefore }
        : {}),
    },
  };
}

describe("recovery for Claude usage-limit refusals (AGE-448)", () => {
  // 2026-12-01 17:30 in Asia/Calcutta.
  const now = new Date("2026-12-01T12:00:00.000Z");

  it("waits the default 60-minute backoff for a usage limit with no reset time, never the transient lane", () => {
    const run = quotaRun(
      `Claude usage limit reached; no reset time given. Paperclip waits its default recovery backoff before retrying.\nClaude said: ${SPEND_NO_RESET}`,
    );
    expect(PROVIDER_QUOTA_RECOVERY_DEFAULT_BACKOFF_MS).toBe(60 * 60_000);
    expect(classifyAdapterFailureForRecovery(run, now)).toEqual({
      kind: "provider_quota",
      retryAt: new Date(now.getTime() + 60 * 60_000),
      parsedResetTime: false,
    });
    expect(readHeartbeatRunErrorFamily(run)).toBe("provider_quota");
  });

  it("waits until the reported reset time for a usage limit that gives one", () => {
    const retryNotBefore = "2026-12-01T22:10:00.000Z";
    const run = quotaRun(
      `Claude usage limit reached. Paperclip waits until ${retryNotBefore} (Claude's stated reset time) before retrying.\nClaude said: ${SPEND_WITH_RESET}`,
      retryNotBefore,
    );
    expect(classifyAdapterFailureForRecovery(run, now)).toEqual({
      kind: "provider_quota",
      retryAt: new Date(retryNotBefore),
      parsedResetTime: true,
    });
    expect(readHeartbeatRunErrorFamily(run)).toBe("provider_quota");
  });

  it("waits again for a second spend-limit refusal after the reset, rather than retrying at once", () => {
    // 3:41am in Asia/Calcutta, one minute after the first reset: the spend limit refuses again.
    const afterReset = new Date("2026-12-01T22:11:00.000Z");
    const nextReset = "2026-12-02T22:10:00.000Z";
    const secondRefusal = quotaRun(
      `Claude usage limit reached. Paperclip waits until ${nextReset} (Claude's stated reset time) before retrying.\nClaude said: ${SPEND_WITH_RESET}`,
      nextReset,
    );
    expect(classifyAdapterFailureForRecovery(secondRefusal, afterReset)).toEqual({
      kind: "provider_quota",
      retryAt: new Date(nextReset),
      parsedResetTime: true,
    });
    // Even with only the first run's stale reset persisted, recovery reads Claude's
    // own clock from the text and waits for the next 3:40am instead of retrying now.
    const staleReset = quotaRun(SPEND_WITH_RESET, "2026-12-01T22:10:00.000Z");
    expect(classifyAdapterFailureForRecovery(staleReset, afterReset)).toEqual({
      kind: "provider_quota",
      retryAt: new Date(nextReset),
      parsedResetTime: true,
    });
  });

  it("classifies a run as provider_quota by its errorCode when the text does not match recovery's own quota pattern", () => {
    // Recovery's PROVIDER_QUOTA_ERROR_RE allows one word before "limit", so this
    // text alone would not match it; the errorCode carries the classification.
    const run = quotaRun(SPEND_NO_RESET);
    const asAdapterFailed = { ...run, errorCode: "adapter_failed", resultJson: {} };
    expect(classifyAdapterFailureForRecovery(asAdapterFailed, now)).toBeNull();
    expect(classifyAdapterFailureForRecovery(run, now)).toEqual({
      kind: "provider_quota",
      retryAt: new Date(now.getTime() + 60 * 60_000),
      parsedResetTime: false,
    });
  });
});
