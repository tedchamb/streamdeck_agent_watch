import { lstatSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import { connect, createServer } from "node:net";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { isRecord, projectName } from "./status.ts";

const cache = "Library/Caches/com.tedchamb.agent-watch";
const directory = join(homedir(), cache);
const absolute = join(directory, "cli.sock");
// cwd resolves symlinks such as /var -> /private/var. Resolve HOME too before
// shortening long paths to fit macOS's 104-byte Unix socket address.
export const cliSocket = Buffer.byteLength(absolute) < 104 ? absolute
  : relative(process.cwd(), join(realpathSync(homedir()), cache, "cli.sock"));
const states = ["idle", "working", "approval", "question", "done", "failed", "ended"] as const;
type State = typeof states[number];
type Signal = { id: string; state: State; at: number; pid: number; project?: string };
const maxAge = 15 * 60_000;

export function hookState(event: string, input: Record<string, unknown>): State | undefined {
  if (input.agentId || input.agent_id || input.parentAgentId || input.parent_agent_id) return undefined;
  switch (event) {
    case "sessionStart": return "idle";
    case "userPromptSubmitted":
    case "postToolUse":
    case "postToolUseFailure": return "working";
    case "notification":
      if (input.notification_type === "permission_prompt") return "approval";
      if (input.notification_type === "elicitation_dialog") return "question";
      return undefined;
    case "agentStop": return "done";
    case "errorOccurred": return input.recoverable === false ? "failed" : undefined;
    case "sessionEnd": return "ended";
    default: return undefined;
  }
}

function isSignal(value: unknown): value is Signal {
  return isRecord(value) && typeof value.id === "string" && value.id.length > 0 && value.id.length <= 256 &&
    states.some(state => state === value.state) && typeof value.at === "number" && Number.isSafeInteger(value.at) &&
    typeof value.pid === "number" && Number.isSafeInteger(value.pid) && value.pid > 1 && value.pid <= 2_147_483_647;
}

function running(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && (error.code === "ESRCH" || error.code === "EPERM"))) throw error;
    return false;
  }
}

export function watchCli(signal: AbortSignal, report: (rows: Signal[] | undefined) => void, projects: () => boolean) {
  const latest = new Map<string, Signal>();
  let timer: NodeJS.Timeout | undefined;
  function publish() {
    if (signal.aborted) return;
    const now = Date.now();
    const live: Signal[] = [];
    for (const [id, entry] of latest) {
      if (!projects()) delete entry.project;
      if (now - entry.at >= maxAge) latest.delete(id);
      else if (entry.state !== "ended") {
        if (running(entry.pid)) live.push(entry);
        else entry.state = "ended";
      }
    }
    report(live);
  }

  const server = createServer(socket => {
    let body = "";
    socket.setTimeout(1_000, () => socket.destroy());
    socket.setEncoding("utf8");
    socket.on("error", () => socket.destroy());
    socket.on("data", chunk => {
      body += chunk;
      if (body.length > 1_024) socket.destroy();
    });
    socket.on("end", () => {
      if (signal.aborted || !body) return;
      let row: unknown;
      try {
        row = JSON.parse(body);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return;
      }
      if (!isSignal(row) || row.at > Date.now() + 5_000 || row.at <= (latest.get(row.id)?.at ?? 0)) return;
      const { id, state, at, pid } = row;
      const project = projects() && projectName(row.project);
      latest.set(id, { id, state, at, pid, ...(project && { project }) });
      publish();
    });
  });
  function stop() {
    clearInterval(timer);
    signal.removeEventListener("abort", stop);
    if (server.listening) server.close();
    if (!signal.aborted) report(undefined);
  }
  signal.addEventListener("abort", stop, { once: true });
  server.on("error", stop);
  server.on("listening", () => {
    if (signal.aborted) return stop();
    publish();
    timer = setInterval(publish, 2_000);
  });
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const dir = lstatSync(directory);
    if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0) return stop();
    const old = lstatSync(cliSocket, { throwIfNoEntry: false });
    if (!old) {
      server.listen(cliSocket);
      return;
    }
    if (!old.isSocket() || old.uid !== dir.uid) return stop();
    // Only remove a stale socket left by a crashed plugin, never a live listener.
    const probe = connect(cliSocket);
    probe.once("connect", () => { probe.end(); stop(); });
    probe.once("error", error => {
      if (signal.aborted) return;
      if (!("code" in error) || error.code !== "ECONNREFUSED") return stop();
      try {
        if (lstatSync(cliSocket).ino !== old.ino) return stop();
        unlinkSync(cliSocket);
        server.listen(cliSocket);
      } catch (cause) {
        if (!(cause instanceof Error && "code" in cause)) throw cause;
        stop();
      }
    });
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
    stop();
  }
}
