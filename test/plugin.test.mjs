import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { on, once } from "node:events";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";

async function startPlugin(t, actionName) {
  const home = mkdtempSync(join(tmpdir(), "agent-watch-test-"));
  let stop;
  t.after(async () => {
    try {
      await stop?.();
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const config = [".claude/settings.json", ".copilot/hooks/existing.json", ".codex/config.toml"];
  for (const file of config) {
    mkdirSync(join(home, file, ".."), { recursive: true });
    writeFileSync(join(home, file), `# original ${file}`);
  }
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
  const busy = [{ sessionId: "a", status: "busy", name: "private-test-marker-name", prompt: "private-test-marker-prompt" }];
  update(busy);
  writeFileSync(join(home, "code.json"), JSON.stringify([
    { host: {}, sessions: [{ provider: "copilot", resource: "b", status: 40, title: "private-test-marker-title" }] },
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
    const now = Date.now;
    let offset = 0;
    Date.now = () => now() + offset;
    process.on("message", ms => {
      offset += ms;
      process.send("advanced");
    });
    const cp = require("node:child_process");
    const assert = require("node:assert/strict");
    const spawn = cp.ChildProcess.prototype.spawn;
    cp.ChildProcess.prototype.spawn = function(options) {
      const allowed = {
        code: ["agent", "ps", "--json", "--log", "off"],
        claude: ["agents", "--json"],
        copilot: ["--headless", "--stdio", "--no-auto-update", "--log-level", "none"],
      };
      assert.ok(Object.hasOwn(allowed, options.file), "unexpected child process");
      assert.deepEqual(options.args.slice(1), allowed[options.file]);
      require("node:fs").appendFileSync(process.env.HOME + "/launches", options.file + "\\n");
      return spawn.call(this, options);
    };
    const execFile = cp.execFile;
    cp.execFile = (file, args, options, done) => {
      if (file !== "/usr/bin/open") return execFile(file, args, options, done);
      process.send(args.join(" "));
      done(null);
    };
  `);
  const plugin = spawn(process.execPath, [
    "--require", mockFocus, manifest.CodePath, "-port", String(server.address().port), "-pluginUUID", "test",
    "-registerEvent", "registerPlugin", "-info", JSON.stringify(info),
  ], { cwd, env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const closed = once(plugin, "close");
  let diagnostics = "";
  for (const stream of [plugin.stdout, plugin.stderr]) {
    stream.setEncoding("utf8").on("data", chunk => { diagnostics += chunk; });
  }
  const opened = [];
  plugin.on("message", target => { if (target !== "advanced") opened.push(target); });
  async function advance(ms) {
    const acknowledged = once(plugin, "message", { signal });
    plugin.send(ms);
    const [reply] = await acknowledged;
    assert.equal(reply, "advanced");
  }
  stop = async () => {
    if (plugin.exitCode === null) plugin.kill();
    for (const client of server.clients) client.terminate();
    server.close();
    const [code] = await closed;
    assert.doesNotMatch(diagnostics, /private-test-marker/);
    assert.ok(code === null || code === 0, diagnostics);
    for (const file of config) assert.equal(readFileSync(join(home, file), "utf8"), `# original ${file}`);
    const fixtures = new Set(["bin/copilot", "code.json", "claude.json", "quota.json"]);
    for (const entry of readdirSync(home, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      const name = file.slice(home.length + 1);
      if (fixtures.has(name)) continue;
      if (/^\.(claude|copilot|codex)\//.test(name)) assert.ok(config.includes(name), name);
      assert.equal(readFileSync(file).includes("private-test-marker"), false, name);
    }
  };
  const [socket] = await connected;
  const messages = on(socket, "message", { signal });
  async function next() {
    const { value: [data] } = await messages.next();
    assert.doesNotMatch(data.toString(), /private-test-marker/);
    return JSON.parse(data);
  }
  function send(event, context, settings = {}, name = actionName) {
    const payload = { controller: "Keypad", settings, coordinates: { column: 0, row: 0 }, isInMultiAction: false };
    socket.send(JSON.stringify({ event, action: `${id}.${name}`, context, device: "deck", payload }));
  }
  async function tapToFocus(context) {
    // Stream Deck and Codex use independent sockets; a later Codex message can overtake a tap.
    const focused = once(plugin, "message", { signal });
    send("keyDown", context);
    send("keyUp", context);
    await focused;
  }
  async function image(context, pattern, unexpected) {
    for (;;) {
      const message = await next();
      if (message.event !== "setImage" || message.context !== context) continue;
      const [mime, data] = message.payload.image.split(",");
      assert.equal(mime, "data:image/svg+xml;base64");
      const svg = Buffer.from(data, "base64").toString();
      assert.doesNotMatch(svg, /NaN|Infinity|private-test-marker/);
      if (unexpected) assert.doesNotMatch(svg, unexpected);
      if (pattern.test(svg)) return svg;
    }
  }

  assert.equal((await next()).event, "registerPlugin");
  return { home, cwd, calls, update, busy, send, image, opened, tapToFocus, advance };
}

const scenarios = [];
function test(name, run) {
  scenarios.push({ name, run });
}

test("installed bundle polls only visible opted-in sources, shares reads, alerts, and recovers", async t => {
  const { home, calls, update, busy, send, image, advance } = await startPlugin(t, "needs-you");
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

  update([{ sessionId: "a", status: "waiting", waitingFor: "input needed" }]);
  await advance(2_000);
  const waiting = await image("all", />\?</);
  assert.match(waiting, />CLAUDE</);
  assert.match(waiting, /1 RUN/);
  assert.match(waiting, /stroke-opacity/);
  assert.notEqual(await image("all", />\?</), waiting);
  assert.equal(calls("claude").length, 2);

  writeFileSync(join(home, "claude.json"), "private-test-marker invalid JSON");
  await advance(2_000);
  const disconnected = await image("all", />1 OFFLINE</);
  assert.doesNotMatch(disconnected, /stroke-opacity/);
  update(busy);
  await advance(2_000);
  await image("all", />2</);
  send("willDisappear", "all");
  send("willDisappear", "second");
  // Acknowledge both removals on the WebSocket before advancing the separate IPC clock.
  send("willAppear", "off");
  await image("off", />SET UP</);
  const launches = join(home, "launches");
  const before = readFileSync(launches, "utf8");
  await advance(2_300);
  send("willAppear", "other");
  await image("other", />SET UP</);
  assert.equal(readFileSync(launches, "utf8"), before);
  assert.ok(!existsSync(join(home, "copilot.calls")));
});

test("packaged Agent Status keys focus only allowed apps, share snooze, and cancel a hidden key's hold", async t => {
  const { home, opened, tapToFocus, update, send, image } = await startPlugin(t, "needs-you");
  writeFileSync(join(home, "code.json"), JSON.stringify([
    { provider: "copilot", resource: "private-test-marker", status: 24 },
  ]));
  update([{ sessionId: "claude-a", status: "waiting", waitingFor: "input needed" }]);
  send("willAppear", "all", { copilot: true });
  await image("all", />NEEDS</);
  send("didReceiveSettings", "all", { copilot: true, claude: true, claudeApp: "com.mitchellh.ghostty" });
  await image("all", />COPILOT \+1</);
  await tapToFocus("all");
  await image("all", />COPILOT 1\/2</);
  await tapToFocus("all");
  await image("all", />CLAUDE 2\/2</);
  assert.deepEqual(opened, ["-b com.microsoft.VSCode", "-b com.mitchellh.ghostty"]);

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
  assert.equal(opened.length, 2);
});

test("Agent Summary shares reads and snoozes with Agent Status without counting waits as work", async t => {
  const { send, image, update, calls } = await startPlugin(t, "summary");
  update([
    { sessionId: "a", status: "waiting", waitingFor: "input needed" },
    { sessionId: "b", status: "waiting", waitingFor: "permission prompt" },
    { sessionId: "c", status: "busy" },
  ]);
  send("willAppear", "summary", { copilot: true, claude: true });
  const totals = await image("summary", />2 WORKING</);
  assert.match(totals, />NEEDS YOU</);
  assert.match(totals, />2</);
  send("willAppear", "status", { claude: true }, "needs-you");
  await image("status", />\?</);
  assert.equal(calls("claude").length, 1);
  send("keyDown", "summary");
  await image("status", /<rect x="44"/);
  send("keyUp", "summary");
  send("keyDown", "summary");
  const muted = await image("summary", /stroke-dasharray/);
  assert.match(muted, />2 WORKING</);
  assert.match(muted, />2</);
  send("keyUp", "summary");
  send("willDisappear", "status", {}, "needs-you");
  update([{ sessionId: "a", status: "busy" }]);
  const cleared = await image("summary", />WAITING</);
  assert.match(cleared, />0</);
  assert.match(cleared, />2 WORKING</);
  assert.doesNotMatch(cleared, /stroke-opacity|stroke-dasharray/);
});

test("project keys filter one shared reading and never display full paths or unselected names", async t => {
  const { send, image, update, calls } = await startPlugin(t, "needs-you");
  update([
    { sessionId: "a", cwd: "/private-test-marker/Backend", status: "waiting", waitingFor: "input needed" },
    { sessionId: "b", cwd: "/private-test-marker/Web", status: "busy" },
  ]);
  send("willAppear", "api", { claude: true, projectFilter: "backend", showProject: true, projectAlias: "API" });
  assert.match(await image("api", />API</), />\?</);
  send("willAppear", "web", { claude: true, projectFilter: "web" }, "summary");
  const web = await image("web", />1 WORKING</);
  assert.match(web, />0</);
  assert.doesNotMatch(web, /Web|Backend|stroke-opacity/);
  assert.equal(calls("claude").length, 1);
});

test("standalone Copilot hooks forward only explicit waits and no user content or decisions", async t => {
  const { home, cwd, send, image } = await startPlugin(t, "needs-you");
  const hooks = JSON.parse(readFileSync(join(cwd, "bin", "agent-watch.json"), "utf8")).hooks;
  assert.ok(!hooks.permissionRequest && !hooks.preToolUse);
  const plugins = join(home, "Library/Application Support/com.elgato.StreamDeck/Plugins");
  mkdirSync(plugins, { recursive: true });
  symlinkSync(cwd, join(plugins, "com.tedchamb.agent-watch.sdPlugin"));
  function hook(event, extra = {}) {
    const row = { sessionId: "private-test-marker", timestamp: Date.now(), prompt: "private-test-marker", ...extra };
    const output = execFileSync("/bin/bash", ["-c", hooks[event][0].bash], {
      cwd: home, env: { HOME: home, PATH: dirname(process.execPath) }, input: JSON.stringify(row), encoding: "utf8",
    });
    assert.equal(output, "");
  }
  hook("notification", { notification_type: "permission_prompt" });
  send("willAppear", "terminal", { cli: true, showProject: true });
  await image("terminal", />IDLE</);
  hook("userPromptSubmitted");
  assert.match(await image("terminal", />WORKING</), />COPILOT CLI</);
  hook("notification", { notification_type: "permission_prompt", message: "private-test-marker" });
  assert.match(await image("terminal", /<rect x="44"/), /stroke-opacity/);
  hook("postToolUse", { toolResult: { textResultForLlm: "private-test-marker" } });
  assert.doesNotMatch(await image("terminal", />WORKING</), /stroke-opacity/);
  hook("notification", { notification_type: "elicitation_dialog", cwd: "/private-test-marker/Tools" });
  assert.match(await image("terminal", />\?</), />Tools</);
  hook("agentStop");
  assert.doesNotMatch(await image("terminal", />DONE</), /stroke-opacity/);
  hook("sessionEnd");
  hook("notification", { notification_type: "permission_prompt", timestamp: Date.now() - 60_000 });
  await image("terminal", />IDLE</);
  hook("notification", { notification_type: "elicitation_dialog" });
  await image("terminal", />\?</);
  send("keyDown", "terminal");
  await image("terminal", /stroke-dasharray/);
  send("keyUp", "terminal");
  send("didReceiveSettings", "terminal", {});
  await image("terminal", />SET UP</);
  assert.ok(!existsSync(join(home, "Library/Caches/com.tedchamb.agent-watch/cli.sock")));
  hook("userPromptSubmitted");
  send("didReceiveSettings", "terminal", { cli: true });
  await image("terminal", />IDLE</, /stroke-dasharray|>WORKING<|>\?</);
  hook("notification", { notification_type: "elicitation_dialog" });
  assert.match(await image("terminal", />\?</), /stroke-opacity/);
});

async function codexServer(t, home, respond) {
  const listener = createServer();
  const server = new WebSocketServer({ server: listener });
  const calls = [];
  let connections = 0;
  server.on("connection", socket => {
    connections++;
    socket.on("message", async raw => {
      const { method, id, params } = JSON.parse(raw);
      assert.ok(["initialize", "initialized", "thread/loaded/list", "thread/read", "account/rateLimits/read"].includes(method));
      calls.push(method);
      if (method === "initialized") return;
      const result = method === "initialize" ? { userAgent: "test" } : await respond(method, params, socket);
      socket.send(JSON.stringify({ id, result }));
    });
  });
  t.after(() => {
    for (const socket of server.clients) socket.terminate();
    server.close();
    listener.close();
  });
  const dir = join(home, ".codex", "app-server-control");
  mkdirSync(dir, { recursive: true });
  const path = join(home, "s");
  listener.listen(path);
  await once(listener, "listening");
  symlinkSync(path, join(dir, "app-server-control.sock"));
  return { calls, clients: server.clients, connections: () => connections };
}

test("Codex shares one passive connection, honors newer alerts and clears them on disconnect", async t => {
  const { home, send, image, opened, tapToFocus } = await startPlugin(t, "needs-you");
  const id = "private-test-marker";
  let status = { type: "active", activeFlags: ["waitingOnUserInput"] };
  const server = await codexServer(t, home, (method, params, socket) => {
    if (method === "thread/loaded/list") {
      return params.cursor ? { data: [id], nextCursor: null } : { data: [id], nextCursor: "page" };
    }
    assert.equal(method, "thread/read");
    assert.deepEqual(params, { threadId: id, includeTurns: false });
    if (server.calls.filter(m => m === "thread/read").length === 1) {
      socket.send(JSON.stringify({ method: "thread/status/changed", params: { threadId: id, status } }));
      return { thread: { id, status: { type: "idle" }, cwd: "/private-test-marker/Tasks" } };
    }
    return { thread: { id, status, preview: "private-test-marker" } };
  });
  send("willAppear", "codex");
  await image("codex", />SET UP</);
  assert.equal(server.connections(), 0);
  send("didReceiveSettings", "codex", { codex: true, codexApp: "com.openai.codex", showProject: true });
  assert.match(await image("codex", />Tasks</), />CODEX</);
  assert.deepEqual(server.calls, ["initialize", "initialized", "thread/loaded/list", "thread/loaded/list", "thread/read"]);
  send("willAppear", "both", { codex: true, copilot: true });
  assert.match(await image("both", /1 RUN/), />CODEX</);
  assert.equal(server.connections(), 1);
  const [socket] = server.clients;
  await tapToFocus("codex");
  assert.deepEqual(opened, ["-b com.openai.codex"]);
  socket.send(JSON.stringify({ method: "item/tool/requestUserInput", id: 88, params: {} }));
  status = { type: "active", activeFlags: ["waitingOnApproval"] };
  socket.send(JSON.stringify({ method: "thread/status/changed", params: { threadId: id, status } }));
  assert.match(await image("codex", /<rect x="44"/), /stroke-opacity/);
  socket.terminate();
  assert.doesNotMatch(await image("codex", />OFFLINE</), /stroke-opacity/);
  assert.match(await image("both", /1 OFFLINE/), />WORKING</);
  status = { type: "idle" };
  await image("codex", />IDLE</);
  assert.equal(server.connections(), 2);
  const [reconnected] = server.clients;
  const closed = once(reconnected, "close", { signal: AbortSignal.timeout(2_000) });
  send("willDisappear", "codex");
  send("willDisappear", "both");
  await closed;
});

test("Codex bounds stalled reads without losing healthy threads or newer notifications", async t => {
  const { home, send, image } = await startPlugin(t, "needs-you");
  const ids = Array.from({ length: 100 }, (_, i) => String(i));
  const stalled = Promise.withResolvers();
  let outstanding = 0, peak = 0;
  let sweep = 0;
  const server = await codexServer(t, home, async (method, { threadId, includeTurns }) => {
    if (method === "thread/loaded/list") return { data: ++sweep === 1 ? ids : ids.slice(0, -1) };
    assert.equal(method, "thread/read");
    assert.equal(includeTurns, false);
    peak = Math.max(peak, ++outstanding);
    if (threadId === "0" || threadId === "1") await stalled.promise;
    else await delay(5);
    outstanding--;
    return { thread: { id: threadId, status: { type: "active", activeFlags: [] } } };
  });
  send("willAppear", "many", { codex: true });
  assert.match(await image("many", />1 OFFLINE</), />98</);
  const [socket] = server.clients;
  const status = { type: "active", activeFlags: ["waitingOnUserInput"] };
  socket.send(JSON.stringify({ method: "thread/status/changed", params: { threadId: "0", status } }));
  assert.match(await image("many", /97 RUN/), />\?</);
  assert.ok(peak <= 8, `peak concurrent reads: ${peak}`);
  assert.equal(server.connections(), 1);
  stalled.resolve();
  await new Promise(resolve => setImmediate(resolve));
  socket.send(JSON.stringify({ method: "thread/closed", params: { threadId: "3" } }));
  assert.match(await image("many", /96 RUN/), />\?</);
});

test("Codex reaches healthy threads after a full window of stalled reads forces a reconnect", async t => {
  const { home, send, image } = await startPlugin(t, "needs-you");
  const ids = Array.from({ length: 9 }, (_, i) => String(i));
  const server = await codexServer(t, home, (method, { threadId }) => {
    if (method === "thread/loaded/list") return { data: ids };
    if (threadId !== "8") return new Promise(() => {});
    return { thread: { id: threadId, status: { type: "active", activeFlags: ["waitingOnUserInput"] } } };
  });
  send("willAppear", "many", { codex: true });
  await image("many", />OFFLINE</);
  await image("many", />\?</);
  assert.equal(server.connections(), 2);
});

test("a newly notified Codex wait outside the current scan gets the next available project lookup", async t => {
  const { home, send, image } = await startPlugin(t, "needs-you");
  const ids = Array.from({ length: 100 }, (_, i) => String(i));
  const reads = [];
  const slow = Promise.withResolvers();
  await codexServer(t, home, async (method, { threadId, includeTurns }, socket) => {
    if (method === "thread/loaded/list") return { data: ids };
    assert.equal(includeTurns, false);
    reads.push(threadId);
    if (threadId === "7") {
      const status = { type: "active", activeFlags: ["waitingOnUserInput"] };
      socket.send(JSON.stringify({ method: "thread/status/changed", params: { threadId: "new", status } }));
    } else if (threadId !== "new") await slow.promise;
    return { thread: { id: threadId, status: { type: "idle" }, cwd: "/fictional/Tools" } };
  });
  send("willAppear", "filtered", { codex: true, projectFilter: "Tools" });
  await image("filtered", />\?</, />IDLE</);
  assert.deepEqual(reads.slice(0, 9), [...ids.slice(0, 8), "new"]);
  slow.resolve();
});

test("Codex keeps unmatched projects checking until queued notification metadata arrives", async t => {
  const { home, send, image } = await startPlugin(t, "needs-you");
  const ids = Array.from({ length: 9 }, (_, i) => String(i));
  await codexServer(t, home, async (method, { threadId }, socket) => {
    if (method === "thread/loaded/list") return { data: ids };
    if (threadId === "0") {
      const status = { type: "active", activeFlags: ["waitingOnUserInput"] };
      socket.send(JSON.stringify({ method: "thread/status/changed", params: { threadId: "8", status } }));
    }
    if (threadId === "8") await delay(600);
    return { thread: { id: threadId, status: { type: "active", activeFlags: [] },
      cwd: threadId === "8" ? "/fictional/Tools" : "/fictional/Other" } };
  });
  send("willAppear", "project", { codex: true, projectFilter: "Tools" });
  await image("project", />CHECKING</);
  await image("project", />\?</, />IDLE</);
});

test("a new Codex notification waits for project metadata without flashing offline", async t => {
  const { home, send, image } = await startPlugin(t, "needs-you");
  const status = { type: "active", activeFlags: ["waitingOnUserInput"] };
  let loaded = false;
  const server = await codexServer(t, home, method => method === "thread/loaded/list"
    ? { data: loaded ? ["a"] : [] }
    : { thread: { id: "a", status, cwd: "/fictional/Tools" } });
  send("willAppear", "filtered", { codex: true, projectFilter: "Tools" });
  await image("filtered", />IDLE</);
  loaded = true;
  const [socket] = server.clients;
  socket.send(JSON.stringify({ method: "thread/status/changed", params: { threadId: "a", status } }));
  await image("filtered", />CHECKING</, />OFFLINE</);
  await image("filtered", />\?</, />OFFLINE|>IDLE</);
});

test("a stalled project lookup degrades filtered keys without hiding the live wait", async t => {
  const { home, send, image } = await startPlugin(t, "needs-you");
  const stalled = Promise.withResolvers();
  const status = { type: "active", activeFlags: ["waitingOnUserInput"] };
  let reads = 0;
  await codexServer(t, home, async (method, params, socket) => {
    if (method === "thread/loaded/list") return { data: ["a"] };
    if (++reads === 1) {
      socket.send(JSON.stringify({ method: "thread/status/changed", params: { threadId: "a", status } }));
      await stalled.promise;
    }
    return { thread: { id: "a", status, cwd: "/fictional/Tools" } };
  });
  send("willAppear", "filtered", { codex: true, projectFilter: "Tools" });
  send("willAppear", "all", { codex: true });
  await image("all", />\?</);
  await image("filtered", />OFFLINE</, />IDLE</);
  send("didReceiveSettings", "filtered", {});
  await image("filtered", />SET UP</);
  send("didReceiveSettings", "filtered", { codex: true, projectFilter: "Tools" });
  await image("filtered", />OFFLINE</, />IDLE</);
  stalled.resolve();
  await image("filtered", />\?</, />IDLE</);
  assert.equal(reads, 2);
});

test("a working read between Codex questions clears the snooze even before progress publishes", async t => {
  const { home, send, image } = await startPlugin(t, "needs-you");
  const status = { type: "active", activeFlags: ["waitingOnUserInput"] };
  let sweep = 0;
  await codexServer(t, home, async (method, { threadId }, socket) => {
    if (method === "thread/loaded/list") {
      sweep++;
      return { data: ["a", "b"] };
    }
    if (threadId === "b") {
      if (sweep === 2) await delay(500);
      return { thread: { id: "b", status: { type: "idle" } } };
    }
    if (sweep === 2) {
      setTimeout(() => socket.send(JSON.stringify({ method: "thread/status/changed", params: { threadId, status } })), 50);
      return { thread: { id: threadId, status: { type: "active", activeFlags: [] } } };
    }
    return { thread: { id: threadId, status } };
  });
  send("willAppear", "key", { codex: true });
  await image("key", />\?</);
  send("keyDown", "key");
  await image("key", /stroke-dasharray/);
  send("keyUp", "key");
  assert.match(await image("key", /stroke-opacity/), />0:00</);
});

test("slow consecutive Codex sweeps keep a continuous wait snoozed", async t => {
  const { home, send, image, advance } = await startPlugin(t, "needs-you");
  const ids = Array.from({ length: 16 }, (_, i) => String(i));
  let sweep = 0;
  const firstAlert = Promise.withResolvers();
  const secondProgress = Promise.withResolvers();
  let batch = [];
  const server = await codexServer(t, home, async (method, { threadId }) => {
    if (method === "thread/loaded/list") {
      sweep++;
      return { data: ids };
    }
    const ready = Promise.withResolvers();
    batch.push(ready);
    if (batch.length === 8) {
      if (sweep === 1 && threadId === "15") await firstAlert.promise;
      if (sweep === 2 && threadId === "15") await secondProgress.promise;
      await advance(1_650);
      for (const pending of batch) pending.resolve();
      batch = [];
    }
    await ready.promise;
    const status = threadId === "0" ? { type: "active", activeFlags: ["waitingOnUserInput"] }
      : sweep > 1 && (threadId === "7" || threadId === "15") ? { type: "idle" } : { type: "active", activeFlags: [] };
    return { thread: { id: threadId, status } };
  });
  send("willAppear", "slow", { codex: true });
  assert.doesNotMatch(await image("slow", />\?</), /15 RUN/);
  firstAlert.resolve();
  await image("slow", /15 RUN/);
  send("keyDown", "slow");
  await image("slow", /stroke-dasharray/);
  send("keyUp", "slow");
  assert.match(await image("slow", /14 RUN/), /stroke-dasharray/);
  secondProgress.resolve();
  assert.match(await image("slow", /13 RUN/), /stroke-dasharray/);
  assert.equal(server.connections(), 1);
});

test("both Codex Usage keys share one quota-only request without reading any threads", async t => {
  const { home, send, image } = await startPlugin(t, "usage");
  const server = await codexServer(t, home, (method, params) => {
    assert.equal(method, "account/rateLimits/read");
    assert.equal(params.excludeResetCreditDetails, true);
    return { rateLimitsByLimitId: { codex: {
      primary: { windowDurationMins: 10_080, usedPercent: 62 },
      secondary: { windowDurationMins: 300, usedPercent: 79 },
    } }, accountId: "private-test-marker" };
  });
  send("willAppear", "short", { provider: "codex" });
  assert.match(await image("short", />79%</), />CODEX 5H</);
  send("willAppear", "long", { provider: "codex", window: "seven_day", remaining: true });
  const week = await image("long", />38%</);
  assert.match(week, />CODEX 7D</);
  assert.match(week, />LEFT</);
  assert.doesNotMatch(week, /stroke-opacity/);
  assert.deepEqual(server.calls, ["initialize", "initialized", "account/rateLimits/read"]);
  assert.equal(server.connections(), 1);
});

test("packaged status-line helper and independent Usage keys share only the selected account's limits", async t => {
  const { home, cwd, send, image, advance } = await startPlugin(t, "usage");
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
  await advance(5_000);
  await image("short", />100%</);
  await image("long", />N\/A</);
  send("didReceiveSettings", "short", { ...settings, account: "other" });
  await image("short", />OFFLINE</);
  send("willDisappear", "short");
  send("willDisappear", "long");
  assert.match(report({ five_hour: { used_percentage: 23 } }), /5h 23%/);
  assert.ok(!existsSync(join(home, "code.calls")) && !existsSync(join(home, "claude.calls")));
  assert.ok(!existsSync(join(home, "copilot.calls")));
});

test("Copilot keys share one account RPC, refresh at reset, and never use Claude's cache", async t => {
  const { home, cwd, send, image, calls, advance } = await startPlugin(t, "usage");
  const report = data => writeFileSync(join(home, "quota.json"), JSON.stringify(data));
  const settings = { provider: "copilot" };
  send("willAppear", "plan");
  await image("plan", />SET UP</);
  assert.ok(!existsSync(join(home, "copilot.calls")));
  report({ quotaSnapshots: {
    premium_interactions: { remainingPercentage: 20, resetDate: new Date(Date.now() + 60_000).toISOString() },
    chat: { remainingPercentage: 37 },
    completions: { usedRequests: 3, entitlementRequests: 4 },
  }, account: "private-test-marker-account" });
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
  await advance(60_000);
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

describe("packaged plugin", { concurrency: 10 }, () => {
  for (const { name, run } of scenarios) it(name, run);
});
