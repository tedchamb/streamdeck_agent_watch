import assert from "node:assert/strict";
import test from "node:test";
import { AttentionControls } from "../src/controls.ts";
import { hookState } from "../src/copilot-cli.ts";
import { renderKey } from "../src/key.ts";
import { focusApp, snapshot, statusRetryDelay, summarize } from "../src/status.ts";

const both = { copilot: true, claude: true };
const session = (resource, status) => ({ provider: "copilot", resource, status });
const question = { sessionId: "a", status: "waiting", waitingFor: "input needed" };

test("retained session data excludes raw rows, prompts, titles and parent directories", () => {
  const privateFields = { title: "fictional title", prompt: "fictional prompt", transcript: "fictional transcript" };
  const cases = [
    ["claude", { ...question, cwd: "/private/Tools" }, "question"],
    ["copilot", { ...session("a", 24), project: { uri: "file:///private/Tools" } }, "input"],
    ["codex", { id: "a", project: "Tools", status: { type: "active", activeFlags: ["waitingOnApproval"] } }, "approval"],
    ["cli", { id: "a", project: "Tools", state: "question" }, "question"],
  ];
  for (const [provider, row, reason] of cases) {
    const rows = [{ ...row, ...privateFields }];
    const wait = { state: "waiting", provider, id: "a", reason, since: 100, snoozedUntil: 0 };
    assert.deepEqual(snapshot(provider, rows, 100), {
      at: 100, offline: false, sessions: new Map([["a", wait]]), projects: new Map(),
    });
    assert.deepEqual(snapshot(provider, rows, 100, undefined, true).projects, new Map([["a", "Tools"]]));
  }
});

test("persistent command failures back off for ten minutes without slowing live or recovered hosts", () => {
  const offline = snapshot("copilot", undefined, 0);
  let retry = 0, attempts = 0;
  for (let now = 0; now < 600_000; now += retry) {
    retry = statusRetryDelay(offline, retry);
    assert.ok(retry > 0 && retry <= 60_000);
    attempts++;
  }
  assert.ok(attempts <= 15);
  const unavailable = { error: "unavailable", sessions: [] };
  assert.equal(statusRetryDelay(snapshot("copilot", [unavailable], 600_000), retry), 60_000);
  for (const rows of [[], [session("active", 24), unavailable], [{ host: {}, sessions: [] }, unavailable]]) {
    const recovered = statusRetryDelay(snapshot("copilot", rows, 600_000), retry);
    assert.equal(recovered, 0);
    assert.equal(statusRetryDelay(offline, recovered), 2_000);
  }
});

function makeKey(settings, readings) {
  const key = new AttentionControls(settings, readings);
  const opened = [];
  const render = () => key.render(Date.now());
  const down = () => key.keyDown(provider => opened.push(provider), render);
  const up = () => key.keyUp();
  render();
  return { opened, render, down, up, tap() { down(); up(); } };
}

test("project matching uses only folder names, not paths, titles or unconfirmed metadata", () => {
  const rows = [
    { ...session("a", 24), project: { displayName: "Frontend" } },
    { ...session("b", 8), workingDirectories: ["file:///hidden/App%20Code/"] },
    { ...session("c", 8), title: "Frontend" },
  ];
  assert.equal(snapshot("copilot", rows, 100).projects.size, 0);
  const readings = {
    copilot: snapshot("copilot", rows, 100, undefined, true),
    claude: snapshot("claude", [{ ...question, cwd: "/hidden/FRONTEND" }], 101, undefined, true),
  };
  assert.deepEqual([...readings.copilot.projects.values()], ["Frontend", "App Code"]);
  const filtered = summarize(["copilot", "claude"], readings, 200, undefined, "frontend");
  assert.equal(filtered.pending, 2);
  assert.equal(filtered.working, 0);
  assert.doesNotMatch(renderKey(both, readings, 200), /Frontend|hidden/);
  const shown = renderKey({ ...both, projectFilter: "frontend", showProject: true, projectAlias: "A&B<ui>" }, readings, 200);
  assert.match(shown, />A&amp;B&lt;ui&gt;</);
  assert.doesNotMatch(shown, /Frontend|hidden/);
});

test("a project filter limits focus and snooze without silencing a different project", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const readings = {
    copilot: snapshot("copilot", [{ ...session("all", 24), project: { uri: "file:///tmp/api" } }], 50, undefined, true),
    claude: snapshot("claude", [{ ...question, cwd: "/tmp/web" }], 100, undefined, true),
  };
  const web = makeKey({ ...both, projectFilter: "web", showProject: true }, readings);
  web.tap();
  assert.deepEqual(web.opened, ["claude"]);
  assert.match(web.render(), />web</);
  web.down();
  t.mock.timers.tick(700);
  web.up();
  assert.match(web.render(), /stroke-dasharray/);
  const all = renderKey(both, readings, Date.now(), true);
  assert.match(all, />2</);
  assert.match(all, /stroke-opacity/);
});

test("taps focus the displayed request, cycle independently across polls, and wrap", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  const readings = {
    claude: snapshot("claude", [question], 100),
    copilot: snapshot("copilot", [session("a", 24)], 200),
  };
  const one = makeKey(both, readings);
  const two = makeKey(both, readings);
  one.down();
  t.mock.timers.tick(699);
  assert.deepEqual(one.opened, []);
  one.up();
  assert.match(one.render(), />CLAUDE 1\/2</);
  readings.claude = snapshot("claude", [question], Date.now(), readings.claude);
  one.tap();
  assert.match(one.render(), />COPILOT 2\/2</);
  two.tap();
  assert.deepEqual(two.opened, ["claude"]);
  one.tap();
  assert.deepEqual(one.opened, ["claude", "copilot", "claude"]);
  readings.claude = snapshot("claude", [], Date.now(), readings.claude);
  assert.match(one.render(), />COPILOT</);
  one.tap();
  assert.equal(one.opened.at(-1), "copilot");
});

test("a hold snoozes one continuous request on every key for exactly five minutes without focusing", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  const readings = {};
  function poll() {
    readings.claude = snapshot("claude", [question], Date.now(), readings.claude);
    readings.copilot = snapshot("copilot", [session("a", 24)], Date.now(), readings.copilot);
  }
  readings.claude = snapshot("claude", [question], 500);
  poll();
  const all = makeKey(both, readings);
  const single = makeKey({ claude: true }, readings);
  all.down();
  t.mock.timers.tick(699);
  assert.doesNotMatch(single.render(), /stroke-dasharray/);
  t.mock.timers.tick(1);
  assert.match(single.render(), /stroke-dasharray/);
  assert.doesNotMatch(single.render(), /stroke-opacity/);
  assert.match(all.render(), />COPILOT \+1</);
  assert.match(all.render(), /stroke-opacity/);
  all.up();
  assert.deepEqual(all.opened, []);
  all.tap();
  assert.deepEqual(all.opened, ["copilot"]);
  for (let i = 0; i < 149; i++) {
    t.mock.timers.tick(2_000);
    poll();
  }
  t.mock.timers.tick(1_999);
  assert.match(single.render(), /stroke-dasharray/);
  t.mock.timers.tick(1);
  assert.match(single.render(), /stroke-opacity/);
  assert.match(all.render(), />CLAUDE \+1</);
  assert.match(single.render(), />5:01</);
});

test("an all-snoozed queue can be unmuted and a new wait never inherits an old snooze", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  const readings = { claude: snapshot("claude", [question], Date.now()) };
  const key = makeKey({ claude: true }, readings);
  function hold() {
    key.down();
    t.mock.timers.tick(700);
    key.up();
  }
  function update(rows) {
    readings.claude = snapshot("claude", rows, Date.now(), readings.claude);
    return key.render();
  }
  hold();
  assert.match(key.render(), /stroke-dasharray/);
  hold();
  assert.match(key.render(), /stroke-opacity/);
  hold();
  assert.match(update([{ ...question, waitingFor: "permission prompt" }]), /stroke-opacity/);
  hold();
  update([{ sessionId: "a", status: "busy" }]);
  assert.match(update([question]), /stroke-opacity/);
  hold();
  update(null);
  assert.match(update([question]), /stroke-opacity/);
  assert.deepEqual(key.opened, []);
});

test("a request ending during a press never transfers a tap or hold to a different wait", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  for (const duration of [50, 700]) {
    const readings = { claude: snapshot("claude", [question], Date.now()) };
    const key = makeKey(both, readings);
    key.down();
    readings.claude = snapshot("claude", [], Date.now(), readings.claude);
    readings.copilot = snapshot("copilot", [session("b", 24)], Date.now());
    key.render();
    t.mock.timers.tick(duration);
    key.up();
    assert.deepEqual(key.opened, []);
    assert.match(key.render(), /stroke-opacity/);
  }
});

test("app fallback uses Terminal by default and rejects arbitrary targets", () => {
  assert.equal(focusApp("claude", {}).id, "com.apple.Terminal");
  assert.equal(focusApp("claude", { claudeApp: "file:///arbitrary" }), undefined);
  assert.equal(focusApp("copilot", { claudeApp: "com.apple.Terminal" }).id, "com.microsoft.VSCode");
});

test("CLI ignores ordinary notifications and duplicate sessions prefer live VS Code state", () => {
  for (const notification_type of ["shell_completed", "agent_idle", "agent_completed"]) {
    assert.equal(hookState("notification", { notification_type }), undefined);
  }
  assert.equal(hookState("notification", { notification_type: "permission_prompt", agent_id: "sub" }), undefined);
  const readings = {
    copilot: snapshot("copilot", [session("copilotcli:/shared", 40)], 100),
    cli: snapshot("cli", [{ id: "shared", state: "approval" }, { id: "other", state: "question" }], 200),
  };
  const combined = summarize(["cli", "copilot"], readings, 300);
  assert.equal(combined.working, 1);
  assert.equal(combined.pending, 1);
  assert.equal(combined.first.reason, "question");
  assert.equal(summarize(["cli"], readings, 300).pending, 2);
  assert.equal(focusApp("cli", { cliApp: "com.googlecode.iterm2" }).label, "iTerm2");
});

test("Codex flags distinguish approvals and questions from working, idle, failed and unloaded threads", () => {
  const settings = { codex: true };
  const active = (...activeFlags) => ({ type: "active", activeFlags });
  const codex = snapshot("codex", [
    { id: "busy", status: active() },
    { id: "approval", status: active("waitingOnApproval", "waitingOnUserInput") },
    { id: "question", status: active("waitingOnUserInput") },
    { id: "history", status: { type: "notLoaded" } },
  ], 1);
  const summary = summarize(["codex"], { codex }, 2);
  assert.equal(summary.working, 1);
  assert.equal(summary.pending, 2);
  assert.equal(summary.first.reason, "approval");
  assert.equal(codex.sessions.size, 3);
  for (const [status, label] of [[active(), "WORKING"], [{ type: "idle" }, "IDLE"],
    [{ type: "systemError" }, "FAILED"], [{ type: "notLoaded" }, "IDLE"], [{ type: "active" }, "OFFLINE"]]) {
    const next = snapshot("codex", [{ id: "question", status }], 2, codex);
    const key = renderKey(settings, { codex: next }, 2);
    assert.ok(key.includes(`>${label}<`));
    assert.doesNotMatch(key, /stroke-opacity/);
  }
});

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
