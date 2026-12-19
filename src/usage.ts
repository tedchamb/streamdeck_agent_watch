import { isRecord } from "./status.ts";

const windows = ["five_hour", "seven_day"] as const;
type Window = typeof windows[number];
export const copilotLimits = [
  { id: "premium_interactions", name: "Premium interactions" },
  { id: "chat", name: "Chat" },
  { id: "completions", name: "Code completions" },
] as const;
type CopilotLimit = typeof copilotLimits[number]["id"];
type Limit = { used_percentage: number; resets_at?: number };
export type UsageSnapshot = { observedAt: number; rate_limits: Partial<Record<Window | CopilotLimit, Limit>> };
export type UsageData = UsageSnapshot | "CHECKING" | "OFFLINE";

export type UsageOptions = {
  provider: "off" | "claude" | "copilot" | "codex";
  account: string;
  window: Window;
  copilotLimit: CopilotLimit;
  remaining: boolean;
  warning: number;
  critical: number;
  warningColor: string;
  criticalColor: string;
};
export type UsageSettings = Partial<UsageOptions>;
export const usageDefaults: UsageOptions = {
  provider: "off", account: "default", window: "five_hour", copilotLimit: "premium_interactions", remaining: false,
  warning: 75, critical: 90, warningColor: "#ffcb54", criticalColor: "#ff777b",
};

export function validAccount(account: string) {
  return typeof account === "string" && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(account);
}

export function usageError(options: UsageOptions) {
  if (options.provider === "claude" && !validAccount(options.account)) {
    return "Use a short account alias: a-z, 0-9, - or _, starting with a letter or number.";
  }
  if (!["off", "claude", "copilot", "codex"].includes(options.provider) || typeof options.remaining !== "boolean" ||
    ((options.provider === "claude" || options.provider === "codex") && !windows.includes(options.window)) ||
    (options.provider === "copilot" && !copilotLimits.some(limit => limit.id === options.copilotLimit))) {
    return "Reselect the provider, limit and display mode.";
  }
  const { warning, critical } = options;
  if (!Number.isFinite(warning) || !Number.isFinite(critical) || warning < 0 || warning >= critical || critical > 100) {
    return "Set both thresholds between 0 and 100, with warning below critical.";
  }
  if (![options.warningColor, options.criticalColor].every(color => typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color))) {
    return "Choose a warning and critical color.";
  }
  return undefined;
}

export function usageFile(account: string) {
  if (!validAccount(account)) throw new Error("Invalid Agent Watch account alias");
  return `Library/Caches/com.tedchamb.agent-watch/claude-${account}.json`;
}

// Use the same allowlist for status-line input and the on-disk cache. Never copy the session payload.
export function parseUsage(input: unknown, collectedAt?: number): UsageSnapshot | undefined {
  if (!isRecord(input)) return undefined;
  const observedAt = collectedAt ?? input.observedAt;
  if (typeof observedAt !== "number" || !Number.isSafeInteger(observedAt) || observedAt < 0) return undefined;
  const limits = input.rate_limits;
  const result: UsageSnapshot = { observedAt, rate_limits: {} };
  if (limits == null && collectedAt !== undefined) return result;
  if (!isRecord(limits)) return undefined;
  for (const window of windows) {
    const value = limits[window];
    if (!isRecord(value) || value.unlimited === true) continue;
    const { used_percentage, resets_at } = value;
    if (typeof used_percentage !== "number" || !Number.isFinite(used_percentage) || used_percentage < 0 || used_percentage > 100) continue;
    if (resets_at == null) {
      result.rate_limits[window] = { used_percentage };
    } else if (typeof resets_at === "number" && Number.isSafeInteger(resets_at) && resets_at >= 0) {
      result.rate_limits[window] = { used_percentage, resets_at };
    }
  }
  return result;
}

export function parseCopilotUsage(input: unknown, observedAt: number): UsageSnapshot | undefined {
  if (!isRecord(input) || !isRecord(input.quotaSnapshots)) return undefined;
  const result: UsageSnapshot = { observedAt, rate_limits: {} };
  for (const { id } of copilotLimits) {
    const quota = input.quotaSnapshots[id];
    if (!isRecord(quota) || quota.isUnlimitedEntitlement === true) continue;
    const { entitlementRequests, usedRequests, remainingPercentage, resetDate } = quota;
    // A zero allowance or the SDK's -1 (unlimited) is not an unused, finite quota.
    if (entitlementRequests != null && (typeof entitlementRequests !== "number" ||
      !Number.isFinite(entitlementRequests) || entitlementRequests <= 0)) continue;
    let used: number;
    if (remainingPercentage != null) {
      if (typeof remainingPercentage !== "number" || !Number.isFinite(remainingPercentage) ||
        remainingPercentage < 0 || remainingPercentage > 100) continue;
      used = 100 - remainingPercentage;
    } else if (typeof entitlementRequests === "number" && typeof usedRequests === "number" &&
      Number.isFinite(usedRequests) && usedRequests >= 0) {
      used = Math.min(100, usedRequests / entitlementRequests * 100);
    } else {
      continue;
    }

    const limit: Limit = { used_percentage: used };
    if (resetDate != null) {
      if (typeof resetDate !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(resetDate)) continue;
      const reset = Date.parse(resetDate);
      if (!Number.isFinite(reset)) continue;
      limit.resets_at = reset / 1_000;
    }
    result.rate_limits[id] = limit;
  }
  return result;
}

export function parseCodexUsage(input: unknown, observedAt: number): UsageSnapshot | undefined {
  if (!isRecord(input)) return undefined;
  const buckets = input.rateLimitsByLimitId;
  if (buckets != null && !isRecord(buckets)) return undefined;
  const bucket = buckets == null ? input.rateLimits : buckets.codex;
  if (!isRecord(bucket) && buckets == null) return undefined;
  if (!isRecord(bucket) || (bucket.limitId != null && bucket.limitId !== "codex")) return { observedAt, rate_limits: {} };

  // The primary and secondary positions don't imply a duration, and either may be absent.
  const limits: Partial<Record<Window, unknown>> = {};
  for (const limit of [bucket.primary, bucket.secondary]) {
    if (!isRecord(limit) || limit.unlimited === true) continue;
    const { windowDurationMins, usedPercent, resetsAt } = limit;
    const window = windowDurationMins === 300 ? "five_hour" : windowDurationMins === 10_080 ? "seven_day" : undefined;
    if (window) limits[window] = { used_percentage: usedPercent, resets_at: resetsAt };
  }
  return parseUsage({ rate_limits: limits }, observedAt);
}

export const usageLifetime = 15 * 60_000;

export function usageReading(data: UsageData, window: Window | CopilotLimit, now: number) {
  if (typeof data === "string") return data;
  const limit = data.rate_limits[window];
  if (!limit) return "N/A";
  if (now < data.observedAt || now - data.observedAt >= usageLifetime ||
    (limit.resets_at !== undefined && now >= limit.resets_at * 1_000)) return "STALE";
  return limit;
}

export function resetIn(ms: number) {
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}
