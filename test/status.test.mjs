import assert from "node:assert/strict";
import test from "node:test";
import { renderKey } from "../src/key.ts";
import { snapshot, summarize } from "../src/status.ts";

const both = { copilot: true, claude: true };
const session = (resource, status) => ({ provider: "copilot", resource, status });
const question = { sessionId: "a", status: "waiting", waitingFor: "input needed" };

test("Copilot counts a session once across hosts and recognizes input even with the read flag set", () => {
  const copilot = snapshot("copilot", [
    { host: {}, sessions: [session("a", 40), session("b", 56), session("archived", 88)] },
    { host: {}, sessions: [session("a", 40), session("b", 8), { provider: "other", status: 24 }] },
  ], 0);
  const { working, pending, first, offline } = summarize(["copilot"], { copilot }, 500);
  assert.equal(working, 1);
  assert.equal(pending, 1);
  assert.equal(offline, 0);
  assert.equal(first.reason, "input");
  const svg = renderKey(both, { copilot }, 500);
  assert.match(svg, />NEEDS</);
  assert.doesNotMatch(svg, />\?</);

  const resumed = snapshot("copilot", [session("b", 40)], 1_000, copilot);
  assert.doesNotMatch(renderKey({ copilot: true }, { copilot: resumed }, 1_000), /stroke-opacity/);
});

test("the oldest wait keeps its start time across polls, and resuming exposes the next request", () => {
  const initial = snapshot("claude", [question], 500);
  const claude = snapshot("claude", [question, { pid: 123, startedAt: 100, status: "busy" }], 2_500, initial);
  const copilot = snapshot("copilot", [session("b", 24)], 1_000);
  const svg = renderKey(both, { copilot, claude }, 3_000);
  assert.match(svg, />CLAUDE \+1</);
  assert.match(svg, />\?</);
  assert.match(svg, />0:02  1 RUN</);

  const resumed = snapshot("claude", [{ sessionId: "a", status: "busy" }], 3_100, claude);
  const next = summarize(["copilot", "claude"], { claude: resumed, copilot }, 3_200);
  assert.equal(next.first.provider, "copilot");
  assert.equal(next.pending, 1);
  assert.equal(next.working, 1);
  const again = snapshot("claude", [question], 3_300, resumed);
  assert.equal(summarize(["claude"], { claude: again }, 3_400).first.since, 3_300);
});

test("Claude distinguishes permission, question, and generic waits; only the border animates", () => {
  for (const [waitingFor, reason] of [["permission prompt", "approval"], ["input needed", "question"], ["dialog open", "input"]]) {
    const claude = snapshot("claude", [{ ...question, waitingFor }], 0);
    assert.equal(summarize(["claude"], { claude }, 0).first.reason, reason);
    const first = renderKey(both, { claude }, 0);
    const second = renderKey(both, { claude }, 750);
    assert.notEqual(first, second);
    const border = /stroke-opacity="[^"]+"/;
    assert.equal(first.replace(border, ""), second.replace(border, ""));
    const steady = { ...both, motion: "steady" };
    assert.equal(renderKey(steady, { claude }, 0), renderKey(steady, { claude }, 750));
  }
  const blocked = snapshot("claude", [{ id: "background", state: "blocked" }], 0);
  assert.equal(summarize(["claude"], { claude: blocked }, 0).first.reason, "input");
});

test("finished, failed, idle, and stopped sessions never pulse or keep an old question alive", () => {
  const settings = { claude: true };
  const previous = snapshot("claude", [question], 0);
  for (const [row, caption] of [
    [{ ...question, status: "idle" }, "IDLE"],
    [{ ...question, state: "done" }, "DONE"],
    [{ sessionId: "a", state: "failed" }, "FAILED"],
    [{ sessionId: "a", state: "stopped" }, "IDLE"],
  ]) {
    const claude = snapshot("claude", [row], 500, previous);
    const svg = renderKey(settings, { claude }, 500);
    assert.ok(svg.includes(`>${caption}<`));
    assert.doesNotMatch(svg, /stroke-opacity/);
  }
  const historical = snapshot("claude", [{ sessionId: "a", state: "done" }], 0);
  assert.match(renderKey(settings, { claude: historical }, 500), />IDLE</);
  const busy = snapshot("claude", [{ sessionId: "b", status: "busy" }], 0);
  const idle = [{ sessionId: "b", status: "idle" }];
  const done = snapshot("claude", idle, 1_000, busy);
  assert.match(renderKey(settings, { claude: done }, 1_000), />DONE</);
  assert.match(renderKey(settings, { claude: snapshot("claude", idle, 5_000, done) }, 6_100), />IDLE</);
});

test("bad or expired data cannot leave an alert pulsing; healthy hosts and later reconnects still work", () => {
  const previous = snapshot("copilot", [session("a", 24)], 0);
  const settings = { copilot: true };
  for (const invalid of [null, {}, [session("a", "24")], [{ host: {}, error: "disconnected" }]]) {
    const copilot = snapshot("copilot", invalid, 2_000, previous);
    const svg = renderKey(settings, { copilot }, 2_000);
    assert.match(svg, />OFFLINE</);
    assert.doesNotMatch(svg, /stroke-opacity/);
  }
  assert.match(renderKey(settings, { copilot: previous }, 5_000), />OFFLINE</);
  const partial = snapshot("copilot", [
    { host: {}, error: "disconnected" }, { host: {}, sessions: [session("b", 8)] },
  ], 2_000, previous);
  assert.match(renderKey(settings, { copilot: partial }, 2_000), />1 OFFLINE</);
  const reconnected = snapshot("copilot", [session("a", 24)], 6_000, previous);
  assert.match(renderKey(settings, { copilot: reconnected }, 6_000), />0:00</);
});
