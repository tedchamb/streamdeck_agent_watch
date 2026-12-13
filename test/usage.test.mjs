import assert from "node:assert/strict";
import test from "node:test";
import { renderUsageKey } from "../src/key.ts";
import { parseUsage, usageDefaults, usageError, usageReading } from "../src/usage.ts";

const now = 1_800_000_000_000;
const options = { ...usageDefaults, provider: "claude" };
const sample = rate_limits => parseUsage({ rate_limits }, now);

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
