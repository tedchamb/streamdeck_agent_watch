import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { on, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";

async function startPlugin(t, actionName) {
  const home = mkdtempSync(join(tmpdir(), "agent-watch-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = "com.tedchamb.agent-watch";
  execFileSync("/usr/bin/unzip", ["-q", `dist/${id}.streamDeckPlugin`, "-d", home]);
  const cwd = join(home, `${id}.sdPlugin`);
  const manifest = JSON.parse(readFileSync(join(cwd, "manifest.json"), "utf8"));
  const action = `${manifest.UUID}.${actionName}`;
  assert.ok(manifest.Actions.some(entry => entry.UUID === action));
  const bin = join(home, "bin");
  mkdirSync(bin);
  for (const command of ["code", "claude"]) {
    writeFileSync(join(bin, command), `#!/bin/sh
echo "$*" >> "$HOME/${command}.calls"
cat "$HOME/${command}.json"
`, { mode: 0o755 });
  }
  const rpcModule = createRequire(import.meta.url).resolve("vscode-jsonrpc/node");
  writeFileSync(join(bin, "copilot"), `#!${process.execPath}
    const fs = require("node:fs");
    const { createMessageConnection, ResponseError } = require(${JSON.stringify(rpcModule)});
    const rpc = createMessageConnection(process.stdin, process.stdout);
    rpc.onRequest((method, params) => {
      fs.appendFileSync(process.env.HOME + "/copilot.calls", JSON.stringify({ method, params }) + "\\n");
      const data = JSON.parse(fs.readFileSync(process.env.HOME + "/quota.json", "utf8"));
      if (data.signedOut) throw new ResponseError(-32000, "private-test-marker");
      return data;
    });
    rpc.listen();
  `, { mode: 0o755 });
  const calls = command => readFileSync(join(home, `${command}.calls`), "utf8").trim().split("\n");
  const update = rows => writeFileSync(join(home, "claude.json"), JSON.stringify(rows));
  const busy = [{ sessionId: "a", status: "busy", name: "private-test-marker" }];
  update(busy);
  writeFileSync(join(home, "code.json"), JSON.stringify([
    { host: {}, sessions: [{ provider: "copilot", resource: "b", status: 40, title: "private-test-marker" }] },
  ]));

  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const signal = AbortSignal.timeout(18_000);
  await once(server, "listening", { signal });
  const info = {
    application: { version: "7.1.0", platform: "mac", language: "en" },
    plugin: { uuid: manifest.UUID, version: manifest.Version },
    devices: [{ id: "deck", type: 0, name: "Test", size: { columns: 5, rows: 3 } }],
  };
  const connected = once(server, "connection", { signal });
  const mockFocus = join(home, "mock-focus.cjs");
  writeFileSync(mockFocus, `
    const cp = require("node:child_process");
    const execFile = cp.execFile;
    cp.execFile = (file, args, options, done) => {
      if (file !== "/usr/bin/open") return execFile(file, args, options, done);
      require("node:fs").appendFileSync(process.env.HOME + "/open.calls", args.join(" ") + "\\n");
      done(null);
    };
  `);
  const plugin = spawn(process.execPath, [
    "--require", mockFocus, manifest.CodePath, "-port", String(server.address().port), "-pluginUUID", "test",
    "-registerEvent", "registerPlugin", "-info", JSON.stringify(info),
  ], { cwd, env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` }, stdio: "inherit" });
  t.after(() => {
    if (plugin.exitCode === null) plugin.kill();
    for (const client of server.clients) client.terminate();
    server.close();
  });
  const [socket] = await connected;
  const messages = on(socket, "message", { signal });
  async function next() {
    const { value: [data] } = await messages.next();
    assert.doesNotMatch(data.toString(), /private-test-marker/);
    return JSON.parse(data);
  }
  function send(event, context, settings = {}) {
    const payload = { controller: "Keypad", settings, coordinates: { column: 0, row: 0 }, isInMultiAction: false };
    socket.send(JSON.stringify({ event, action, context, device: "deck", payload }));
  }
  async function image(context, pattern) {
    for (;;) {
      const message = await next();
      if (message.event !== "setImage" || message.context !== context) continue;
      const [mime, data] = message.payload.image.split(",");
      assert.equal(mime, "data:image/svg+xml;base64");
      const svg = Buffer.from(data, "base64").toString();
      assert.doesNotMatch(svg, /NaN|Infinity|private-test-marker/);
      if (pattern.test(svg)) return svg;
    }
  }

  assert.equal((await next()).event, "registerPlugin");
  return { home, cwd, calls, update, busy, send, image };
}

test("installed bundle polls only visible opted-in sources, shares reads, alerts, and recovers", async t => {
  const { home, calls, update, busy, send, image } = await startPlugin(t, "needs-you");
  send("willAppear", "all");
  await image("all", />SET UP</);
  assert.ok(!existsSync(join(home, "code.calls")) && !existsSync(join(home, "claude.calls")));

  send("didReceiveSettings", "all", { copilot: true, claude: true });
  const working = await image("all", />2</);
  assert.match(working, />WORKING</);
  assert.doesNotMatch(working, /stroke-opacity/);
  send("willAppear", "second", { claude: true, motion: "steady" });
  await image("second", />1</);
  assert.deepEqual(calls("code"), ["agent ps --json --log off"]);
  assert.deepEqual(calls("claude"), ["agents --json"]);

  const start = performance.now();
  update([{ sessionId: "a", status: "waiting", waitingFor: "input needed" }]);
  const waiting = await image("all", />\?</);
  assert.ok(performance.now() - start < 3_500, "new input must be visible within a few seconds");
  assert.match(waiting, />CLAUDE</);
  assert.match(waiting, /1 RUN/);
  assert.match(waiting, /stroke-opacity/);
  assert.notEqual(await image("all", />\?</), waiting);
  assert.equal(calls("claude").length, 2);

  writeFileSync(join(home, "claude.json"), "private-test-marker invalid JSON");
  const disconnected = await image("all", />1 OFFLINE</);
  assert.doesNotMatch(disconnected, /stroke-opacity/);
  update(busy);
  await image("all", />2</);
  send("willDisappear", "all");
  send("willDisappear", "second");
  const before = [calls("code"), calls("claude")];
  await delay(2_300);
  assert.deepEqual([calls("code"), calls("claude")], before);
  assert.ok(!existsSync(join(home, "copilot.calls")));
});

test("packaged Agent Status keys focus only allowed apps, share snooze, and cancel a hidden key's hold", async t => {
  const { home, calls, update, send, image } = await startPlugin(t, "needs-you");
  writeFileSync(join(home, "code.json"), JSON.stringify([
    { provider: "copilot", resource: "private-test-marker", status: 24 },
  ]));
  update([{ sessionId: "claude-a", status: "waiting", waitingFor: "input needed" }]);
  send("willAppear", "all", { copilot: true });
  await image("all", />COPILOT</);
  send("didReceiveSettings", "all", { copilot: true, claude: true, claudeApp: "com.mitchellh.ghostty" });
  await image("all", />COPILOT \+1</);
  send("keyDown", "all");
  send("keyUp", "all");
  await image("all", />COPILOT 1\/2</);
  send("keyDown", "all");
  send("keyUp", "all");
  await image("all", />CLAUDE 2\/2</);
  assert.deepEqual(calls("open"), ["-b com.microsoft.VSCode", "-b com.mitchellh.ghostty"]);

  send("willAppear", "claude", { claude: true });
  await image("claude", />\?</);
  send("keyDown", "all");
  await image("all", />COPILOT \+1</);
  await image("claude", /stroke-dasharray/);
  send("keyUp", "all");
  send("keyDown", "claude");
  send("willDisappear", "claude");
  await delay(850);
  send("willAppear", "claude", { claude: true });
  assert.match(await image("claude", />CLAUDE</), /stroke-dasharray/);
  assert.equal(calls("open").length, 2);
});

test("packaged status-line helper and independent Usage keys share only the selected account's limits", async t => {
  const { home, cwd, send, image } = await startPlugin(t, "usage");
  const helper = join(cwd, "bin", "claude-usage.js");
  const env = { HOME: home };
  function report(limits) {
    const input = JSON.stringify({
      name: "private-test-marker", context_window: { used_percentage: 32 }, rate_limits: limits,
    });
    return execFileSync(process.execPath, [helper, "desk"], { env, input, encoding: "utf8" });
  }
  const output = report({
    five_hour: { used_percentage: 0, extra: "private-test-marker" },
    seven_day: { used_percentage: 90 }, other: { used_percentage: 17 },
  });
  assert.match(output, /5h 0%.*7d 90%/);
  assert.doesNotMatch(output, /private-test-marker/);
  const file = join(home, "Library/Caches/com.tedchamb.agent-watch/claude-desk.json");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(saved, {
    observedAt: saved.observedAt,
    rate_limits: { five_hour: { used_percentage: 0 }, seven_day: { used_percentage: 90 } },
  });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  for (const [alias, input] of [["../outside", "{}"], ["desk", "private-test-marker invalid"]]) {
    const bad = spawnSync(process.execPath, [helper, alias], { env, input, encoding: "utf8" });
    assert.notEqual(bad.status, 0);
    assert.doesNotMatch(bad.stdout + bad.stderr, /private-test-marker/);
  }
  const settings = { provider: "claude", account: "desk" };
  send("willAppear", "short");
  await image("short", />SET UP</);
  send("didReceiveSettings", "short", settings);
  assert.match(await image("short", />0%</), />CLAUDE 5H</);

  // A second key must see the same cached reading until the next shared refresh.
  report({ five_hour: { used_percentage: 100 } });
  send("willAppear", "long", { ...settings, window: "seven_day", remaining: true });
  const weekly = await image("long", />10%</);
  assert.match(weekly, />CLAUDE 7D</);
  assert.match(weekly, />LEFT</);
  assert.doesNotMatch(weekly, /stroke-opacity/);
  await image("short", />100%</);
  await image("long", />N\/A</);
  send("didReceiveSettings", "short", { ...settings, account: "other" });
  await image("short", />OFFLINE</);
  send("willDisappear", "short");
  send("willDisappear", "long");
  assert.ok(!existsSync(join(home, "code.calls")) && !existsSync(join(home, "claude.calls")));
  assert.ok(!existsSync(join(home, "copilot.calls")));
});

test("Copilot keys share one account RPC, refresh at reset, and never use Claude's cache", async t => {
  const { home, cwd, send, image, calls } = await startPlugin(t, "usage");
  const report = data => writeFileSync(join(home, "quota.json"), JSON.stringify(data));
  const settings = { provider: "copilot" };
  send("willAppear", "plan");
  await image("plan", />SET UP</);
  assert.ok(!existsSync(join(home, "copilot.calls")));
  report({ quotaSnapshots: {
    premium_interactions: { remainingPercentage: 20, resetDate: new Date(Date.now() + 6_000).toISOString() },
    chat: { remainingPercentage: 37 },
    completions: { usedRequests: 3, entitlementRequests: 4 },
  }, account: "private-test-marker" });
  send("didReceiveSettings", "plan", settings);
  assert.match(await image("plan", />80%</), />COPILOT PREM</);
  report({ quotaSnapshots: { premium_interactions: { remainingPercentage: 100 } } });
  send("willAppear", "chat", { ...settings, copilotLimit: "chat", remaining: true });
  assert.match(await image("chat", />37%</), />COPILOT CHAT</);
  send("willAppear", "code", { ...settings, copilotLimit: "completions" });
  assert.match(await image("code", />75%</), />COPILOT CODE</);
  assert.deepEqual(calls("copilot").map(line => JSON.parse(line)), [{ method: "account.getQuota", params: {} }]);

  execFileSync(process.execPath, [join(cwd, "bin", "claude-usage.js"), "copilot"], {
    env: { HOME: home }, input: JSON.stringify({ rate_limits: { five_hour: { used_percentage: 19 } } }),
  });
  send("willAppear", "claude", { provider: "claude", account: "copilot" });
  assert.match(await image("claude", />19%</), />CLAUDE 5H</);
  await image("plan", />0%</);
  await image("chat", />N\/A</);
  await image("code", />N\/A</);
  assert.equal(calls("copilot").length, 2);
  send("willDisappear", "plan");
  send("willDisappear", "code");
  send("didReceiveSettings", "chat", { provider: "off" });
  await image("chat", />SET UP</);
  report({ signedOut: true });
  send("didReceiveSettings", "chat", settings);
  assert.doesNotMatch(await image("chat", />OFFLINE</), /%/);
  assert.equal(calls("copilot").length, 3);
  assert.ok(!existsSync(join(home, "code.calls")) && !existsSync(join(home, "claude.calls")));
});
