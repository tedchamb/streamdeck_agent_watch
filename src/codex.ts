import { realpath } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { codexState, isRecord, projectName } from "./status.ts";

type Thread = {
  id: string; status: unknown; project: string | undefined;
  projectState: "pending" | "known" | "offline";
  resetWait: boolean;
};
type Report = (threads: Thread[] | undefined, checking?: boolean) => void;
type Pending = { receive: (result: unknown) => void; timeout?: NodeJS.Timeout };
export type CodexSchedule = { start: number };
type Task = { kind: "status"; report: Report; projects: () => boolean; schedule: CodexSchedule }
  | { kind: "usage"; report: (result: unknown) => void };
const maxThreadReads = 8;

export function watchCodex(version: string, signal: AbortSignal, report: Report, projects: () => boolean, schedule: CodexSchedule) {
  openCodex(version, signal, { kind: "status", report, projects, schedule });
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
  const pending = new Map<number, Pending>();
  // The protocol has no read cancellation. Reserve a slot until the late reply or disconnect.
  const stalled = new Map<number, string>();
  const waitingProjects = new Set<string>();
  let sequence = 0;
  let closed = false;
  let timer = setTimeout(stop, 2_500);
  let changed = new Set<string>();
  let checking = true;
  let progress: NodeJS.Timeout | undefined;
  let resumeReads: (() => void) | undefined;

  function close() {
    closed = true;
    clearTimeout(timer);
    clearTimeout(progress);
    for (const request of pending.values()) clearTimeout(request.timeout);
    pending.clear();
    signal.removeEventListener("abort", stop);
    socket.terminate();
  }

  function stop() {
    if (closed) return;
    close();
    if (!signal.aborted) task.report(undefined);
  }

  function request(method: string, params: object, receive: (result: unknown) => void, threadId?: string) {
    const id = ++sequence;
    const entry: Pending = { receive };
    if (threadId) {
      entry.timeout = setTimeout(() => {
        stalled.set(id, threadId);
        resolve(id, undefined);
      }, 2_500);
    }
    pending.set(id, entry);
    socket.send(JSON.stringify({ id, method, params }));
  }

  function resolve(id: number, result: unknown) {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timeout);
    entry.receive(result);
  }

  function update(id: string, status: unknown) {
    if (isRecord(status) && status.type === "notLoaded") threads.delete(id);
    else {
      const prior = threads.get(id);
      // A wait can end and resume between two coalesced reports.
      const resetWait = !prior || prior.resetWait || codexState(prior.status) !== codexState(status);
      threads.set(id, { id, status, project: prior?.project, projectState: prior?.projectState ?? "pending", resetWait });
    }
  }

  function publish() {
    if (task.kind !== "status") return;
    clearTimeout(progress);
    progress = undefined;
    const projects = task.projects();
    if (!projects) {
      for (const thread of threads.values()) {
        thread.project = undefined;
        thread.projectState = "pending";
      }
    }
    for (const id of stalled.values()) {
      const thread = threads.get(id);
      if (thread && !thread.project) thread.projectState = "offline";
    }
    task.report([...threads.values()], checking);
    for (const thread of threads.values()) thread.resetWait = false;
  }

  function refresh() {
    clearTimeout(timer);
    timer = setTimeout(stop, 2_500);
    changed = new Set();
    const loaded = new Set<string>();
    const cursors = new Set<string>();
    function page(result: unknown) {
      if (!isRecord(result) || !Array.isArray(result.data)) return stop();
      for (const id of result.data) {
        if (typeof id !== "string" || !id) return stop();
        loaded.add(id);
        if (!threads.has(id)) checking = true;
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
      clearTimeout(timer);
      const ids = [...loaded];
      const requested = new Set<string>();
      const start = task.kind === "status" ? task.schedule.start : 0;
      let index = 0;
      function pump() {
        if (stalled.size === maxThreadReads) {
          // Resume at the first unattempted position instead of starving the same tail on every reconnect.
          if (task.kind === "status" && ids.length) task.schedule.start = (start + index) % ids.length;
          return stop();
        }
        while ((waitingProjects.size || index < ids.length) && pending.size + stalled.size < maxThreadReads) {
          const urgent = waitingProjects.values().next().value;
          const id = urgent ?? ids[(start + index++) % ids.length]!;
          if (urgent) {
            waitingProjects.delete(id);
            if (!threads.has(id) || task.kind !== "status" || !task.projects()) continue;
          }
          if (requested.has(id)) continue;
          if (changed.has(id) && (!threads.has(id) || task.kind !== "status" || !task.projects())) continue;
          if (stalled.size && [...stalled.values()].includes(id)) {
            if (!threads.has(id)) update(id, undefined);
            continue;
          }
          // Metadata only: never resume a thread, subscribe to its turns or answer a request.
          requested.add(id);
          request("thread/read", { threadId: id, includeTurns: false }, result => {
            const thread = isRecord(result) ? result.thread : undefined;
            const match = isRecord(thread) && thread.id === id ? thread : undefined;
            // A timeout marks only this thread unavailable. Newer notifications still win.
            if (!changed.has(id)) update(id, match?.status);
            const current = threads.get(id);
            if (current && task.kind === "status" && task.projects()) {
              if (match) current.project = projectName(match.cwd);
              current.projectState = match || current.project ? "known" : "offline";
            }
            pump();
          }, id);
        }
        if (!pending.size) {
          resumeReads = undefined;
          checking = false;
          publish();
          timer = setTimeout(refresh, 2_000);
        } else {
          // Coalesce replies during slow sweeps. Fast sweeps publish just once, on completion.
          progress ??= setTimeout(publish, 250);
        }
      }
      resumeReads = pump;
      pump();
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
      const current = threads.get(params.threadId);
      const state = codexState(current?.status);
      if ((state === "question" || state === "approval") && current?.projectState === "pending" && task.projects()) {
        waitingProjects.add(params.threadId);
        resumeReads?.();
      } else {
        waitingProjects.delete(params.threadId);
      }
      publish();
    } else if (typeof message.id === "number") {
      if (stalled.delete(message.id)) return resumeReads?.();
      resolve(message.id, message.result);
    }
  });
}
