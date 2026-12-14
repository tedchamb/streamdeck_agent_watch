import { realpath } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { isRecord, projectName } from "./status.ts";

type Thread = { id: string; status: unknown; project: string | undefined };
type Report = (threads: Thread[] | undefined) => void;
type Task = { kind: "status"; report: Report; projects: () => boolean } | { kind: "usage"; report: (result: unknown) => void };

export function watchCodex(version: string, signal: AbortSignal, report: Report, projects: () => boolean) {
  openCodex(version, signal, { kind: "status", report, projects });
}

export function readCodexQuota(version: string, signal: AbortSignal, report: (result: unknown) => void) {
  openCodex(version, signal, { kind: "usage", report });
}

function openCodex(version: string, signal: AbortSignal, task: Task) {
  const home = process.env.CODEX_HOME || join(homedir(), ".codex");
  // Codex can publish a symlink when the advertised path exceeds macOS's socket path limit.
  realpath(join(home, "app-server-control", "app-server-control.sock"), (error, path) => {
    if (signal.aborted) return;
    if (error) return task.report(undefined);
    observe(path, version, signal, task);
  });
}

function observe(path: string, version: string, signal: AbortSignal, task: Task) {
  const socket = new WebSocket("ws+unix:///codex:/", {
    createConnection: () => connect({ path }), handshakeTimeout: 2_500, perMessageDeflate: false,
  });
  const threads = new Map<string, Thread>();
  const pending = new Map<number, (result: unknown) => void>();
  let sequence = 0;
  let closed = false;
  let timer = setTimeout(stop, 2_500);
  let changed = new Set<string>();

  function close() {
    closed = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    socket.terminate();
  }

  function stop() {
    if (closed) return;
    close();
    if (!signal.aborted) task.report(undefined);
  }

  function request(method: string, params: object, receive: (result: unknown) => void) {
    const id = ++sequence;
    pending.set(id, receive);
    socket.send(JSON.stringify({ id, method, params }));
  }

  function update(id: string, status: unknown) {
    if (isRecord(status) && status.type === "notLoaded") threads.delete(id);
    else threads.set(id, { id, status, project: threads.get(id)?.project });
  }

  function refresh() {
    clearTimeout(timer);
    timer = setTimeout(stop, 2_500);
    changed = new Set();
    const loaded = new Set<string>();
    const cursors = new Set<string>();
    function finish() {
      clearTimeout(timer);
      if (task.kind === "status") task.report([...threads.values()]);
      timer = setTimeout(refresh, 2_000);
    }
    function page(result: unknown) {
      if (!isRecord(result) || !Array.isArray(result.data)) return stop();
      for (const id of result.data) {
        if (typeof id !== "string" || !id) return stop();
        loaded.add(id);
      }
      const cursor = result.nextCursor;
      if (cursor != null) {
        if (typeof cursor !== "string" || cursors.has(cursor)) return stop();
        cursors.add(cursor);
        return request("thread/loaded/list", { cursor }, page);
      }
      for (const id of threads.keys()) {
        if (!loaded.has(id) && !changed.has(id)) threads.delete(id);
      }
      for (const id of loaded) {
        if (changed.has(id)) continue;
        // Metadata only: never resume a thread, subscribe to its turns or answer a request.
        request("thread/read", { threadId: id, includeTurns: false }, result => {
          const thread = isRecord(result) ? result.thread : undefined;
          // A newer notification can arrive before the reply to an older read.
          const match = isRecord(thread) && thread.id === id ? thread : undefined;
          if (!changed.has(id)) update(id, match?.status);
          const current = threads.get(id);
          if (current) current.project = task.kind === "status" && task.projects() ? projectName(match?.cwd) : undefined;
          if (!pending.size) finish();
        });
      }
      if (!pending.size) finish();
    }
    request("thread/loaded/list", {}, page);
  }

  signal.addEventListener("abort", stop, { once: true });
  socket.on("error", stop);
  socket.on("close", stop);
  socket.on("open", () => {
    request("initialize", {
      clientInfo: { name: "agent_watch", title: "Agent Watch", version },
      capabilities: {
        experimentalApi: false, requestAttestation: false,
        optOutNotificationMethods: ["thread/started", "thread/name/updated", "item/agentMessage/delta"],
      },
    }, result => {
      if (!isRecord(result)) return stop();
      socket.send(JSON.stringify({ method: "initialized" }));
      if (task.kind === "usage") {
        clearTimeout(timer);
        timer = setTimeout(stop, 15_000);
        request("account/rateLimits/read", { excludeResetCreditDetails: true }, result => {
          close();
          task.report(result);
        });
        return;
      }
      refresh();
    });
  });
  socket.on("message", raw => {
    if (closed) return;
    let message: unknown;
    try {
      message = JSON.parse(raw.toString());
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return stop();
    }
    if (!isRecord(message)) return stop();
    if ("method" in message) {
      if (task.kind !== "status" || "id" in message ||
        (message.method !== "thread/status/changed" && message.method !== "thread/closed")) return;
      const { params } = message;
      if (!isRecord(params) || typeof params.threadId !== "string" || !params.threadId) return stop();
      changed.add(params.threadId);
      if (message.method === "thread/closed") threads.delete(params.threadId);
      else update(params.threadId, params.status);
      task.report([...threads.values()]);
    } else if (typeof message.id === "number") {
      const receive = pending.get(message.id);
      pending.delete(message.id);
      receive?.(message.result);
    }
  });
}
