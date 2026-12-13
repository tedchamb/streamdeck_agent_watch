export const providers = ["copilot", "claude"] as const;
export type Provider = typeof providers[number];
export type Settings = { copilot?: boolean; claude?: boolean; motion?: "pulse" | "blink" | "steady" };
export const staleAfterMs = 5_000;

type Reason = "input" | "question" | "approval";
type Activity = Reason | "working" | "idle" | "done" | "failed";
type Session = { state: Activity; since: number };
export type Snapshot = { at: number; offline: boolean; sessions: Map<string, Session> };
export type Readings = Partial<Record<Provider, Snapshot>>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function waiting(state: Activity): state is Reason {
  return state === "input" || state === "question" || state === "approval";
}

// Agent Host's InputNeeded includes InProgress. Testing either bit alone would pulse for ordinary work.
const inProgress = 1 << 3;
const inputNeeded = inProgress | (1 << 4);
const archived = 1 << 6;

function copilotState(flags: number): Activity | undefined {
  if ((flags & inputNeeded) === inputNeeded) return "input";
  if (flags & inProgress) return "working";
  if (flags & 2) return "failed";
  if (flags & 1) return "idle";
  return undefined;
}

function claudeState(row: Record<string, unknown>): Activity | undefined {
  if (row.state === "failed") return "failed";
  if (row.state === "done") return "done";
  if (row.status === "waiting") {
    if (row.waitingFor === "permission prompt" || row.waitingFor === "sandbox request") return "approval";
    if (row.waitingFor === "input needed") return "question";
    return "input";
  }
  if (row.status === "busy" || row.state === "working") return "working";
  if (row.status === "idle") return "idle";
  if (row.state === "blocked") return "input";
  return undefined;
}

export function snapshot(provider: Provider, rows: unknown, at: number, previous?: Snapshot): Snapshot {
  const result: Snapshot = { at, sessions: new Map(), offline: false };
  if (!Array.isArray(rows)) return { ...result, offline: true };
  const prior = previous && at - previous.at < staleAfterMs ? previous.sessions : undefined;

  function add(id: unknown, state: Activity | undefined) {
    if (typeof id !== "string" || !id || !state) {
      result.offline = true;
      return;
    }
    const duplicate = result.sessions.get(id);
    if (duplicate && waiting(duplicate.state)) return;
    const last = prior?.get(id);
    // Previously completed background sessions aren't new completions on startup.
    if (state === "done" && (!last || last.state === "idle")) state = "idle";
    if (state === "idle" && (last?.state === "working" || last?.state === "done")) state = "done";
    result.sessions.set(id, last?.state === state ? last : { state, since: at });
  }

  function copilot(row: unknown) {
    if (!isRecord(row) || typeof row.provider !== "string") {
      result.offline = true;
      return;
    }
    if (!/^(github[.-]?)?copilot([.-]?cli)?$/i.test(row.provider)) return;
    const flags = row.status;
    if (typeof flags !== "number" || !Number.isInteger(flags) || flags < 0 || flags > 0xffffffff) {
      result.offline = true;
    } else if (!(flags & archived)) {
      add(row.resource, copilotState(flags));
    }
  }

  for (const row of rows) {
    if (provider === "copilot") {
      // Auto-discovery returns one envelope per host; single-host output is a flat list.
      if (isRecord(row) && ("host" in row || "sessions" in row)) {
        if (row.error != null || !Array.isArray(row.sessions)) result.offline = true;
        else row.sessions.forEach(copilot);
      } else {
        copilot(row);
      }
    } else if (!isRecord(row)) {
      result.offline = true;
    } else if (row.state !== "stopped") {
      const processId = Number.isInteger(row.pid) && typeof row.startedAt === "number"
        ? `${row.pid}:${row.startedAt}` : undefined;
      add(row.sessionId ?? row.id ?? processId, claudeState(row));
    }
  }
  return result;
}

export function summarize(selected: Provider[], readings: Readings, now: number) {
  let first: { provider: Provider; reason: Reason; since: number } | undefined;
  let working = 0, pending = 0, offline = 0;
  let checking = false, failed = false, finished = false;
  for (const provider of selected) {
    const source = readings[provider];
    if (!source) {
      checking = true;
      continue;
    }
    if (now - source.at >= staleAfterMs) {
      offline++;
      continue;
    }
    if (source.offline) offline++;
    for (const { state, since } of source.sessions.values()) {
      if (waiting(state)) {
        pending++;
        if (!first || since < first.since) first = { provider, reason: state, since };
      } else if (state === "working") working++;
      else if (state === "failed") failed = true;
      else if (state === "done" && now - since < 5_000) finished = true;
    }
  }
  return { first, pending, working, offline, checking, failed, finished };
}
