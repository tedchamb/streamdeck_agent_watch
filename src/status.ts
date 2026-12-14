export const providers = ["copilot", "cli", "claude", "codex"] as const;
export type Provider = typeof providers[number];
const vscode = { label: "VS Code", id: "com.microsoft.VSCode" } as const;
export const terminals = [
  { label: "Terminal", id: "com.apple.Terminal" },
  { label: "iTerm2", id: "com.googlecode.iterm2" },
  { label: "Ghostty", id: "com.mitchellh.ghostty" },
  vscode,
] as const;
export const claudeApps = [...terminals, { label: "Claude", id: "com.anthropic.claudefordesktop" }] as const;
export const codexApps = [...terminals, { label: "Codex", id: "com.openai.codex" }] as const;
export type Settings = {
  copilot?: boolean;
  cli?: boolean;
  cliApp?: typeof terminals[number]["id"];
  claude?: boolean;
  claudeApp?: typeof claudeApps[number]["id"];
  codex?: boolean;
  codexApp?: typeof codexApps[number]["id"];
  motion?: "pulse" | "blink" | "steady";
};

export function focusApp(provider: Provider, settings: Settings) {
  if (provider === "copilot") return vscode;
  if (provider === "cli") return terminals.find(app => app.id === (settings.cliApp ?? terminals[0].id));
  if (provider === "codex") return codexApps.find(app => app.id === (settings.codexApp ?? terminals[0].id));
  const id = settings.claudeApp ?? claudeApps[0].id;
  return claudeApps.find(app => app.id === id);
}

export const staleAfterMs = 5_000;

type Reason = "input" | "question" | "approval";
type Activity = Reason | "working" | "idle" | "done" | "failed";
export type Wait = {
  state: "waiting";
  provider: Provider;
  id: string;
  reason: Reason;
  since: number;
  snoozedUntil: number;
};
export type Cursor = { oldest: Wait; request: Wait };
type Session = Wait | { state: Exclude<Activity, Reason>; since: number };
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

function codexState(status: unknown): Activity | undefined {
  if (!isRecord(status)) return undefined;
  if (status.type === "idle") return "idle";
  if (status.type === "systemError") return "failed";
  if (status.type !== "active" || !Array.isArray(status.activeFlags)) return undefined;
  if (status.activeFlags.includes("waitingOnApproval")) return "approval";
  if (status.activeFlags.includes("waitingOnUserInput")) return "question";
  return "working";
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
    if (duplicate?.state === "waiting") return;
    const last = prior?.get(id);
    if (waiting(state)) {
      // A continuous wait shares its identity and snooze across polls and visible keys.
      result.sessions.set(id, last?.state === "waiting" && last.reason === state
        ? last : { state: "waiting", provider, id, reason: state, since: at, snoozedUntil: 0 });
      return;
    }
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
      const id = typeof row.resource === "string" ? row.resource.replace(/^(github[.-]?)?copilot([.-]?cli)?:\/+/i, "") : undefined;
      add(id, copilotState(flags));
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
    } else if (provider === "codex") {
      if (!isRecord(row.status) || row.status.type !== "notLoaded") add(row.id, codexState(row.status));
    } else if (provider === "cli") {
      const state = row.state;
      if (state === "working" || state === "idle" || state === "question" || state === "approval" ||
        state === "failed" || state === "done") add(row.id, state);
      else result.offline = true;
    } else if (row.state !== "stopped") {
      const processId = Number.isInteger(row.pid) && typeof row.startedAt === "number"
        ? `${row.pid}:${row.startedAt}` : undefined;
      add(row.sessionId ?? row.id ?? processId, claudeState(row));
    }
  }
  return result;
}

export function summarize(selected: Provider[], readings: Readings, now: number, cursor?: Cursor) {
  const waits: Wait[] = [];
  let working = 0, offline = 0;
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
    for (const [id, session] of source.sessions) {
      // The live host is authoritative when hooks report the same Copilot SDK session.
      if (provider === "cli" && selected.includes("copilot") && readings.copilot &&
        now - readings.copilot.at < staleAfterMs && readings.copilot.sessions.has(id)) continue;
      if (session.state === "waiting") waits.push(session);
      else if (session.state === "working") working++;
      else if (session.state === "failed") failed = true;
      else if (session.state === "done" && now - session.since < 5_000) finished = true;
    }
  }
  const active = waits.filter(wait => wait.snoozedUntil <= now);
  const choices = active.length ? active : waits;
  choices.sort((a, b) => a.since - b.since || providers.indexOf(a.provider) - providers.indexOf(b.provider) || a.id.localeCompare(b.id));
  // Reset the cycle when the oldest eligible request changes, including when a snooze expires.
  const oldest = choices[0];
  const index = cursor && cursor.oldest === oldest ? choices.indexOf(cursor.request) : -1;
  const current = index < 0 ? undefined : cursor;
  const first = current?.request ?? oldest;
  const request = choices[index + 1] ?? oldest;
  const next = oldest && request && { oldest, request };
  const position = index >= 0 && choices.length > 1 ? `${index + 1}/${choices.length}` : undefined;
  return { first, current, next, position, pending: waits.length, working, offline, checking, failed, finished };
}
