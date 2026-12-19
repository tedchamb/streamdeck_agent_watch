import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import * as keys from "../src/key.ts";

// Run the real action scheduler with a controllable clock and no external providers.
const bundle = await build({
  entryPoints: ["src/plugin.ts"], bundle: true, platform: "node", format: "cjs", write: false,
  external: ["@elgato/streamdeck", "./codex.ts", "./copilot-cli.ts", "./copilot-usage.ts", "./key.ts"],
});

function deck(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_800_000_000_000 });
  const handlers = new Map();
  const quotas = [], files = [], commands = [];
  const renders = { status: 0, usage: 0 };
  const modules = {
    "./key.ts": {
      ...keys,
      renderAttention(...args) { renders.status++; return keys.renderAttention(...args); },
      renderUsageKey(...args) { renders.usage++; return keys.renderUsageKey(...args); },
    },
    "@elgato/streamdeck": {
      SingletonAction: class {},
      actions: { registerAction(handler) { handlers.set(handler.manifestId, handler); } },
      connect() {}, logger: { warn() {}, error: assert.fail },
    },
    "node:os": { homedir: () => "/fictional" },
    "node:path": path,
    "node:fs": { readFile(path, encoding, reply) { files.push({ path, reply }); } },
    "node:child_process": {
      execFile(command, args, options, reply) { commands.push({ command, signal: options.signal, reply }); },
    },
    "./copilot-usage.ts": {
      readCopilotQuota(path, signal) {
        const { promise, resolve } = Promise.withResolvers();
        quotas.push({ signal, resolve });
        return promise;
      },
    },
    "./codex.ts": {}, "./copilot-cli.ts": {},
  };
  runInNewContext(bundle.outputFiles[0].text, {
    Date, setTimeout, clearTimeout, AbortController, Buffer, URL, process: { env: {} },
    require(name) {
      assert.ok(Object.hasOwn(modules, name), name);
      return modules[name];
    },
  });
  function key(name, id, settings) {
    const manifestId = `com.tedchamb.agent-watch.${name}`;
    const handler = handlers.get(manifestId);
    const images = [];
    const action = {
      id, manifestId, isKey: () => true,
      async setImage(uri) { images.push(Buffer.from(uri.split(",")[1], "base64").toString()); },
    };
    handler.onWillAppear({ action, payload: { settings } });
    return {
      images,
      hide: () => handler.onWillDisappear({ action }),
      configure: settings => handler.onDidReceiveSettings({ action, payload: { settings } }),
    };
  }
  return { key, quotas, files, commands, renders, tick: ms => t.mock.timers.tick(ms) };
}

test("static status keys render once per appearance or update and go offline at expiry", t => {
  const { key, commands, renders, tick } = deck(t);
  const displays = Array.from({ length: 32 }, (_, i) => key("summary", String(i), { claude: true }));
  assert.equal(renders.status, 32);
  commands[0].reply(null, JSON.stringify([{ sessionId: "active", status: "busy" }]));
  for (let i = 0; i < 19; i++) tick(250);
  assert.equal(renders.status, 64);
  assert.match(displays[0].images.at(-1), />1 WORKING</);
  tick(250);
  assert.match(displays[0].images.at(-1), />OFFLINE</);
});

test("a healthy command polls every two seconds and shows a new wait on the next frame", t => {
  const { key, commands, tick } = deck(t);
  const display = key("needs-you", "status", { claude: true });
  commands[0].reply(null, "[]");
  tick(1_750);
  assert.match(display.images.at(-1), />IDLE</);
  assert.equal(commands.length, 1);
  tick(250);
  commands[1].reply(null, JSON.stringify([{ sessionId: "a", status: "waiting", waitingFor: "input needed" }]));
  tick(250);
  assert.match(display.images.at(-1), />\?</);
});

test("quota completion dispatches immediately and static keys skip renders until the countdown changes", async t => {
  const { key, quotas, renders, tick } = deck(t);
  const displays = Array.from({ length: 32 }, (_, i) => key("usage", String(i), { provider: "copilot" }));
  assert.equal(renders.usage, 32);
  const resetDate = new Date(Date.now() + 65_000).toISOString();
  quotas[0].resolve({ quotaSnapshots: { premium_interactions: { remainingPercentage: 10, resetDate } } });
  await Promise.resolve();
  assert.match(displays[0].images.at(-1), />IN 2m</);
  for (let i = 0; i < 4; i++) tick(1_000);
  assert.equal(renders.usage, 64);
  tick(1_000);
  assert.match(displays[0].images.at(-1), />IN 1m</);
  displays[0].configure({ provider: "off" });
  assert.match(displays[0].images.at(-1), />SET UP</);
});

test("a clock rollback invalidates cached alerts and readings dated in the future", async t => {
  const { key, commands, quotas, renders, tick } = deck(t);
  key("needs-you", "wait", { claude: true });
  const usage = key("usage", "quota", { provider: "copilot" });
  commands[0].reply(null, JSON.stringify([{ sessionId: "a", status: "waiting" }]));
  quotas[0].resolve({ quotaSnapshots: { premium_interactions: { remainingPercentage: 60 } } });
  await Promise.resolve();
  tick(250);
  assert.match(usage.images.at(-1), />40%</);
  const before = renders.status;
  t.mock.timers.setTime(Date.now() - 600_000);
  key("usage", "other", {});
  key("summary", "other", {});
  assert.match(usage.images.at(-1), />STALE</);
  assert.equal(renders.status - before, 2);
});

test("the last Copilot Usage opt-out cancels the query and rejects late account data", async t => {
  const { key, quotas, tick } = deck(t);
  const settings = { provider: "copilot" };
  const first = key("usage", "first", settings);
  const second = key("usage", "second", settings);
  first.hide();
  assert.equal(quotas[0].signal.aborted, false);
  second.configure({ provider: "off" });
  assert.equal(quotas[0].signal.aborted, true);
  tick(600_000);
  assert.equal(quotas.length, 1);
  second.configure(settings);
  const quota = left => ({ quotaSnapshots: { premium_interactions: { remainingPercentage: left } } });
  quotas[0].resolve(quota(15));
  await Promise.resolve();
  tick(1_000);
  assert.match(second.images.at(-1), />CHECKING</);
  quotas[1].resolve(quota(60));
  await Promise.resolve();
  tick(1_000);
  assert.match(second.images.at(-1), />40%</);
  assert.ok(second.images.every(svg => !svg.includes(">85%")));
});

test("Claude cache reads stop with the last key and resume from a fresh reading", t => {
  const { key, files, tick } = deck(t);
  const settings = { provider: "claude", account: "desk" };
  const usage = key("usage", "cache", settings);
  const report = used => JSON.stringify({ observedAt: Date.now(), rate_limits: { five_hour: { used_percentage: used } } });
  usage.hide();
  tick(60_000);
  assert.equal(files.length, 1);
  const fresh = key("usage", "cache", settings);
  files[0].reply(null, report(91));
  tick(1_000);
  assert.match(fresh.images.at(-1), />CHECKING</);
  files[1].reply(null, report(19));
  tick(1_000);
  assert.match(fresh.images.at(-1), />19%</);
  fresh.hide();
  tick(60_000);
  assert.equal(files.length, 2);
});

test("status commands cancel on last-key removal and restart without previous retry delays", t => {
  const { key, commands, tick } = deck(t);
  const settings = { claude: true };
  const first = key("needs-you", "alert", settings);
  const other = key("summary", "summary", settings);
  first.hide();
  assert.equal(commands[0].signal.aborted, false);
  other.hide();
  assert.equal(commands[0].signal.aborted, true);
  commands[0].reply(null, JSON.stringify([{ sessionId: "old", status: "waiting" }]));
  tick(60_000);
  assert.equal(commands.length, 1);
  const fresh = key("needs-you", "alert", settings);
  assert.match(fresh.images.at(-1), />CHECKING</);
  let answered = 1;
  for (let second = 0; second < 600; second++) {
    if (answered < commands.length) commands[answered++].reply(new Error("unavailable"));
    tick(1_000);
  }
  assert.equal(commands.length - 1, 14);
  fresh.hide();
  const before = commands.length;
  const restarted = key("needs-you", "alert", settings);
  assert.match(restarted.images.at(-1), />CHECKING</);
  assert.equal(commands.length, before + 1);
});
