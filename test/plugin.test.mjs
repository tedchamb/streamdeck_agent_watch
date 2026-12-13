import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { on, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";

test("installed bundle polls only visible opted-in sources, shares reads, alerts, and recovers", async t => {
  const home = mkdtempSync(join(tmpdir(), "agent-watch-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = "com.tedchamb.agent-watch";
  execFileSync("/usr/bin/unzip", ["-q", `dist/${id}.streamDeckPlugin`, "-d", home]);
  const cwd = join(home, `${id}.sdPlugin`);
  const manifest = JSON.parse(readFileSync(join(cwd, "manifest.json"), "utf8"));
  const bin = join(home, "bin");
  mkdirSync(bin);
  for (const command of ["code", "claude"]) {
    writeFileSync(join(bin, command), `#!/bin/sh
echo "$*" >> "$HOME/${command}.calls"
cat "$HOME/${command}.json"
`, { mode: 0o755 });
  }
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
  const plugin = spawn(process.execPath, [
    manifest.CodePath, "-port", String(server.address().port), "-pluginUUID", "test",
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
    socket.send(JSON.stringify({ event, action: manifest.Actions[0].UUID, context, device: "deck", payload }));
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
});
