import assert from "node:assert/strict";
import test from "node:test";
import { renderUsageKey } from "../src/key.ts";
import { parseCodexUsage, parseCopilotUsage, parseUsage, usageDefaults, usageError, usageReading } from "../src/usage.ts";

const now = 1_800_000_000_000;
const options = { ...usageDefaults, provider: "claude" };
const sample = rate_limits => parseUsage({ rate_limits }, now);

test("Codex picks its own bucket and matches durations, not primary and secondary positions", () => {
  const short = { windowDurationMins: 300, usedPercent: 100, resetsAt: now / 1000 + 60 };
  const week = { windowDurationMins: 10_080, usedPercent: 0, resetsAt: null };
  const data = parseCodexUsage({
    rateLimits: { primary: { ...short, usedPercent: 4 } },
    rateLimitsByLimitId: { codex: { primary: week, secondary: short }, other: { primary: short } },
  }, now);
  const config = { ...usageDefaults, provider: "codex" };
  const key = renderUsageKey(config, data, now);
  assert.match(key, />CODEX 5H</);
  assert.match(key, />100%</);
  assert.match(key, />IN 1m</);
  assert.equal(usageReading(data, "five_hour", now + 60_000), "STALE");
  assert.equal(usageReading(data, "seven_day", now + 60_000).used_percentage, 0);
  const legacy = parseCodexUsage({ rateLimits: { secondary: week } }, now);
  assert.equal(usageReading(legacy, "five_hour", now), "N/A");
  assert.equal(usageReading(legacy, "seven_day", now).used_percentage, 0);
  for (const input of [
    { rateLimits: { limitId: "other", primary: short } },
    { rateLimitsByLimitId: { other: { primary: short } } },
    { rateLimits: { primary: { ...short, windowDurationMins: 15 } } },
    { rateLimits: { primary: { ...short, usedPercent: -1 } } },
  ]) assert.equal(usageReading(parseCodexUsage(input, now), "five_hour", now), "N/A");
  assert.equal(parseCodexUsage({ error: "signed out" }, now), undefined);
});

test("Copilot prefers the reported percentage left, keeps account limits separate, and expires at the reported reset", () => {
  const resetDate = new Date(now + 3_600_000).toISOString();
  const data = parseCopilotUsage({ quotaSnapshots: {
    premium_interactions: { remainingPercentage: 15, entitlementRequests: 200, usedRequests: 168, resetDate },
    chat: { remainingPercentage: 100 },
    completions: { usedRequests: 50, entitlementRequests: 50 },
    other: { remainingPercentage: 99 },
  }, account: "fictional account" }, now);
  assert.deepEqual(data, { observedAt: now, rate_limits: {
    premium_interactions: { used_percentage: 85, resets_at: now / 1000 + 3600 },
    chat: { used_percentage: 0 }, completions: { used_percentage: 100 },
  } });
  const copilot = { ...usageDefaults, provider: "copilot" };
  const premium = renderUsageKey(copilot, data, now);
  assert.match(premium, />COPILOT PREM</);
  assert.match(premium, />85%</);
  assert.match(premium, />IN 1h 0m</);
  assert.match(premium, /#ffcb54/);
  assert.doesNotMatch(premium, /stroke-opacity|animate/);
  const remaining = renderUsageKey({ ...copilot, remaining: true }, data, now);
  assert.match(remaining, />15%</);
  assert.match(remaining, />LEFT</);
  assert.match(remaining, /#ffcb54/);
  const chat = renderUsageKey({ ...copilot, copilotLimit: "chat" }, data, now);
  assert.match(chat, />0%</);
  assert.doesNotMatch(chat, />IN /);
  assert.equal(usageReading(data, "completions", now).used_percentage, 100);
  assert.equal(data.rate_limits.other, undefined);
  const after = parseCopilotUsage({ quotaSnapshots: { chat: { remainingPercentage: 0, resetDate } } }, now + 3_600_000);
  assert.equal(usageReading(after, "chat", now + 3_600_000), "STALE");
});

test("Copilot never turns missing, unlimited or invalid allowances into a percentage", () => {
  const noQuota = { context_window: { used_percentage: 75 }, usedRequests: 1, entitlementRequests: 2 };
  assert.equal(parseCopilotUsage(noQuota, now), undefined);
  for (const invalid of [
    undefined, { remainingPercentage: 0, isUnlimitedEntitlement: true },
    { remainingPercentage: 100, entitlementRequests: -1 }, { usedRequests: 0, entitlementRequests: 0 },
    { remainingPercentage: 101 }, { remainingPercentage: "20" }, { remainingPercentage: NaN },
    { entitlementRequests: 10, usedRequests: -1 }, { remainingPercentage: 50, resetDate: "bad" },
  ]) {
    const data = parseCopilotUsage({ quotaSnapshots: {
      premium_interactions: invalid, chat: { usedRequests: 1, entitlementRequests: 4 },
    } }, now);
    assert.equal(usageReading(data, "premium_interactions", now), "N/A");
    assert.equal(usageReading(data, "chat", now).used_percentage, 25);
  }
  assert.ok(usageError({ ...usageDefaults, provider: "copilot", copilotLimit: "five_hour" }));
});

test("absent, unlimited and malformed windows are not 0% or context usage", () => {
  const contextOnly = parseUsage({ context_window: { used_percentage: 42 } }, now);
  assert.equal(usageReading(contextOnly, "five_hour", now), "N/A");
  for (const invalid of [undefined, null, "0", -1, 101, Infinity]) {
    const data = sample({ five_hour: { used_percentage: invalid }, seven_day: { used_percentage: 0 } });
    assert.equal(usageReading(data, "five_hour", now), "N/A");
    assert.equal(usageReading(data, "seven_day", now).used_percentage, 0);
  }
  const unlimited = sample({ seven_day: { unlimited: true, used_percentage: 0 } });
  assert.equal(usageReading(unlimited, "seven_day", now), "N/A");
  assert.doesNotMatch(renderUsageKey(options, "OFFLINE", now), /0%/);
});

test("each window expires independently at reset, then requires a fresh reading", () => {
  const data = sample({
    five_hour: { used_percentage: 100, resets_at: now / 1000 + 60 },
    seven_day: { used_percentage: 36, resets_at: now / 1000 + 273_600 },
  });
  const weekly = { ...options, window: "seven_day" };
  assert.match(renderUsageKey(options, data, now), />IN 1m</);
  assert.match(renderUsageKey(weekly, data, now), />IN 3d 4h</);
  const reset = renderUsageKey(options, data, now + 60_000);
  assert.match(reset, />STALE</);
  assert.doesNotMatch(reset, /%/);
  assert.match(renderUsageKey(weekly, data, now + 60_000), />36%</);
  assert.match(renderUsageKey(weekly, data, now + 900_000), />STALE</);
  const refreshed = parseUsage({ rate_limits: { five_hour: { used_percentage: 2 } } }, now + 900_000);
  const recovered = renderUsageKey(options, refreshed, now + 901_000);
  assert.match(recovered, />2%</);
  assert.doesNotMatch(recovered, />IN |STALE/);
});

test("remaining inverts the number and bar but warning colors always use percent consumed", () => {
  const config = { ...options, warning: 50, critical: 80, warningColor: "#adc123", criticalColor: "#c04020" };
  for (const [used, color, left] of [[50, "#adc123", 50], [80, "#c04020", 20], [100, "#c04020", 0]]) {
    const data = sample({ five_hour: { used_percentage: used } });
    const key = renderUsageKey({ ...config, remaining: true }, data, now);
    assert.ok(key.includes(`>${left}%<`) && key.includes(`fill="${color}"`));
    assert.ok(key.includes(`width="${(1.2 * left).toFixed(2)}"`));
    assert.match(key, />LEFT</);
    assert.doesNotMatch(key, /stroke-opacity|animate/);
    assert.equal(renderUsageKey({ ...config, remaining: true }, data, now + 750), key);
  }
  const low = renderUsageKey(config, sample({ five_hour: { used_percentage: 0.4 } }), now);
  assert.match(low, />&lt;1%</);
  assert.match(low, />USED</);
  assert.doesNotMatch(low, /#adc123|#c04020/);
});

test("invalid account names, colors and overlapping thresholds are rejected before use", () => {
  for (const invalid of [
    { account: "../other" }, { account: "" }, { warningColor: '"><text>' },
    { warning: 90 }, { warning: -1 }, { critical: 101 }, { critical: NaN },
  ]) assert.ok(usageError({ ...options, ...invalid }));
});
