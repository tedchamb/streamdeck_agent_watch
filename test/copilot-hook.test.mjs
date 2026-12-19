import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const bin = resolve("com.tedchamb.agent-watch.sdPlugin/bin");

test("generated tool hooks skip Node entirely without a listener", t => {
  const home = mkdtempSync(join(tmpdir(), "hook-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { hooks } = JSON.parse(readFileSync(join(bin, "agent-watch.json"), "utf8"));
  writeFileSync(join(home, "node"), "#!/bin/sh\nexit 42\n", { mode: 0o755 });
  const input = JSON.stringify({ toolResult: "x".repeat(256 * 1024) });
  for (const event of ["postToolUse", "postToolUseFailure"]) {
    assert.equal(execFileSync("/bin/bash", ["-c", hooks[event][0].bash], {
      env: { HOME: home, PATH: home }, cwd: home, input, encoding: "utf8",
    }), "");
  }
});

test("the hook sends only metadata and the listener drops projects, exited processes and expired events", async t => {
  const home = mkdtempSync(join(tmpdir(), "cli-"));
  const cwd = process.cwd();
  const original = process.env.HOME;
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    if (original === undefined) delete process.env.HOME;
    else process.env.HOME = original;
    process.chdir(cwd);
    rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  process.chdir(home);
  const { cliSocket, watchCli } = await import("../src/copilot-cli.ts");
  const directory = join(home, "Library/Caches/com.tedchamb.agent-watch");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const listener = createServer();
  t.after(() => { if (listener.listening) listener.close(); });
  listener.listen(cliSocket);
  await once(listener, "listening");
  const timestamp = Date.now();
  const helper = spawn(process.execPath, [join(bin, "copilot-hook.js"), "notification"], { env: { HOME: home } });
  const exited = once(helper, "exit");
  helper.stdin.end(JSON.stringify({
    sessionId: "example", timestamp, notification_type: "permission_prompt", cwd: "/example/Tools",
    prompt: "fictional prompt", message: "fictional message", toolResult: "fictional output",
  }));
  const [socket] = await once(listener, "connection", { signal: AbortSignal.timeout(3_000) });
  let body = "";
  for await (const chunk of socket) body += chunk;
  assert.deepEqual(await exited, [0, null]);
  const row = { id: "example", state: "approval", at: timestamp, pid: process.pid, project: "Tools" };
  assert.deepEqual(JSON.parse(body), row);
  await new Promise(resolve => listener.close(resolve));

  chmodSync(directory, 0o755);
  const rejected = [];
  watchCli(controller.signal, rows => rejected.push(rows), () => true);
  assert.deepEqual(rejected, [undefined]);
  chmodSync(directory, 0o700);
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: timestamp });
  let alive = true, projects = true, live;
  t.mock.method(process, "kill", (pid, signal) => {
    assert.equal(pid, process.pid);
    assert.equal(signal, 0);
    if (!alive) throw Object.assign(new Error("exited"), { code: "ESRCH" });
    return true;
  });
  const ready = Promise.withResolvers();
  watchCli(controller.signal, rows => { live = rows; ready.resolve(); }, () => projects);
  await ready.promise;
  assert.deepEqual(live, []);
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  async function deliver(entry) {
    const client = connect(cliSocket);
    client.end(JSON.stringify(entry));
    await once(client, "close");
  }
  await deliver(row);
  assert.deepEqual(live, [row]);
  projects = false;
  t.mock.timers.tick(2_000);
  assert.equal(live[0].project, undefined);
  projects = true;
  alive = false;
  t.mock.timers.tick(2_000);
  assert.deepEqual(live, []);
  alive = true;
  await deliver({ ...row, at: timestamp - 1 });
  assert.deepEqual(live, []);
  await deliver({ ...row, at: Date.now() });
  t.mock.timers.tick(898_000);
  assert.equal(live.length, 1);
  t.mock.timers.tick(2_000);
  assert.deepEqual(live, []);
});
