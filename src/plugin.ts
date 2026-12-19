import { execFile } from "node:child_process";
import { readFile } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import streamDeck, {
  SingletonAction, type DidReceiveSettingsEvent, type KeyAction, type KeyDownEvent, type KeyUpEvent,
  type WillAppearEvent, type WillDisappearEvent,
} from "@elgato/streamdeck";
import { AttentionControls } from "./controls.ts";
import { readCodexQuota, watchCodex, type CodexSchedule } from "./codex.ts";
import { watchCli } from "./copilot-cli.ts";
import { readCopilotQuota } from "./copilot-usage.ts";
import { nextUsageFrame, renderUsageKey } from "./key.ts";
import {
  focusApp, providers, snapshot, staleAfterMs, statusRetryDelay, type Provider, type Readings, type Settings,
} from "./status.ts";
import {
  parseCodexUsage, parseCopilotUsage, parseUsage, usageDefaults, usageError, usageFile,
  type UsageData, type UsageOptions, type UsageSettings, type UsageSnapshot,
} from "./usage.ts";

const commands = {
  copilot: ["code", "agent", "ps", "--json", "--log", "off"],
  claude: ["claude", "agents", "--json"],
} as const;

// macOS GUI apps usually don't inherit the user's terminal PATH.
const path = [
  process.env.PATH || "/usr/bin:/bin", join(homedir(), ".local/bin"),
  "/Applications/Visual Studio Code.app/Contents/Resources/app/bin", "/opt/homebrew/bin", "/usr/local/bin",
].join(":");

type ActionSettings = Settings | UsageSettings;
type Display<T extends ActionSettings> = {
  action: KeyAction<T>;
  settings: T;
  image?: string;
  renderedAt?: number;
  controls?: AttentionControls;
  usageFrame?: { data: UsageData; next: number };
};
type Poll = { next: number; pending?: AbortController; codex?: CodexSchedule; retryDelay?: number };
const polls = new Map<Provider, Poll>();
const readings: Readings = {};
let timer: NodeJS.Timeout | undefined;

function wantsProjects(provider: Provider) {
  return [attention, summary].some(action => [...action.visible.values()].some(({ settings }) =>
    settings[provider] === true && (settings.showProject === true || !!settings.projectFilter)));
}

function invalidateStatus(provider?: Provider) {
  for (const action of [attention, summary]) {
    for (const { settings, controls } of action.visible.values()) {
      if (controls && (!provider || settings[provider])) controls.nextFrame = 0;
    }
  }
}

function publish(provider: Provider, data: unknown, failure?: string, checking = false) {
  const previous = readings[provider];
  const next = snapshot(provider, data, Date.now(), previous, wantsProjects(provider));
  if (checking) next.checking = true;
  if (next.offline && !previous?.offline) {
    streamDeck.logger.warn(`${provider}: ${failure ?? "host unavailable or invalid session data"}`);
  }
  readings[provider] = next;
  invalidateStatus(provider);
  return next;
}

function read(provider: Provider, poll: Poll, start: number) {
  const controller = new AbortController();
  poll.pending = controller;
  poll.next = start + 2_000;
  if (provider === "codex" || provider === "cli") {
    const report = (rows: unknown[] | undefined, checking = false) => {
      if (!rows) {
        delete poll.pending;
        poll.next = Date.now() + 2_000;
      }
      publish(provider, rows, rows ? undefined : "local status connection unavailable", checking);
    };
    const projects = () => wantsProjects(provider);
    if (provider === "cli") watchCli(controller.signal, report, projects);
    else watchCodex(streamDeck.info.plugin.version, controller.signal, report, projects, poll.codex ??= { start: 0 });
    return;
  }
  const [command, ...args] = commands[provider];
  execFile(command, args, {
    env: { ...process.env, PATH: path }, signal: controller.signal, timeout: 2_500, maxBuffer: 4 * 1024 * 1024,
  }, (error, stdout) => {
    if (controller.signal.aborted) return;
    delete poll.pending;
    const now = Date.now();
    let data: unknown;
    let failure: string | undefined;
    if (error) {
      // CLI errors and JSON parse exceptions can include private session text.
      failure = error.code === "ENOENT" ? "CLI not found" : "status command failed or timed out";
    } else if (now - start >= staleAfterMs) {
      failure = "status response expired";
    } else {
      try {
        data = JSON.parse(stdout);
      } catch (cause) {
        if (!(cause instanceof SyntaxError)) throw cause;
        failure = "invalid status JSON";
      }
    }
    const reading = publish(provider, data, failure);
    poll.retryDelay = statusRetryDelay(reading, poll.retryDelay);
    if (poll.retryDelay) poll.next = now + poll.retryDelay;
  });
}

function draw<T extends ActionSettings>(display: Display<T>, svg: string) {
  if (svg === display.image) return;
  display.image = svg;
  display.action.setImage(`data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`).catch(() => {
    delete display.image;
    streamDeck.logger.error("Could not update the Agent Watch key");
  });
}

function tick() {
  clearTimeout(timer);
  const now = Date.now();
  const visible = [...attention.visible.values(), ...summary.visible.values()];
  for (const provider of providers) {
    const poll = polls.get(provider);
    if (!visible.some(display => display.settings[provider] === true)) {
      poll?.pending?.abort();
      polls.delete(provider);
      delete readings[provider];
    } else if (!poll) {
      const initial = { next: now };
      polls.set(provider, initial);
      read(provider, initial, now);
    } else if (!poll.pending && now >= poll.next) {
      read(provider, poll, now);
    }
  }
  for (const display of visible) {
    display.controls ??= new AttentionControls(display.settings, readings);
    if (display.image && display.renderedAt !== undefined && now >= display.renderedAt && now < display.controls.nextFrame) continue;
    display.renderedAt = now;
    draw(display, display.controls.render(now, display.action.manifestId === summary.manifestId));
  }
  if (polls.size) timer = setTimeout(tick, 250);
}

type UsageSource = { data: UsageData; next: number; delay: number; pending?: AbortController };
const accounts = new Map<string, UsageSource>();
const quotaInterval = 5 * 60_000;
const claudeInterval = 5_000;
let usageTimer: NodeJS.Timeout | undefined;

function readUsage(key: string, options: UsageOptions, source: UsageSource) {
  source.next = Infinity;
  const accountQuery = options.provider === "copilot" || options.provider === "codex";
  function complete(data: UsageSnapshot | undefined) {
    if (accounts.get(key) !== source) return;
    delete source.pending;
    const now = Date.now();
    if (!data) {
      if (source.data !== "OFFLINE") {
        streamDeck.logger.warn(options.provider === "codex"
          ? "Cannot read Codex usage. Check the local app server and Codex sign-in."
          : options.provider === "copilot"
          ? "Cannot read Copilot usage. Check that GitHub Copilot CLI is installed and signed in."
          : "Cannot read Claude usage. Check the status-line helper and account alias.");
      }
      source.data = "OFFLINE";
      source.next = now + source.delay;
      source.delay = Math.min(accountQuery ? 15 * 60_000 : 60_000, source.delay * 2);
      return tickUsage();
    }
    source.data = data;
    source.delay = accountQuery ? quotaInterval : claudeInterval;
    source.next = now + source.delay;
    if (accountQuery) {
      for (const limit of Object.values(data.rate_limits)) {
        const reset = limit.resets_at;
        if (reset !== undefined && reset * 1_000 > now) source.next = Math.min(source.next, reset * 1_000);
      }
    }
    tickUsage();
  }

  if (accountQuery) {
    const controller = new AbortController();
    source.pending = controller;
    if (options.provider === "codex") {
      readCodexQuota(streamDeck.info.plugin.version, controller.signal, result => {
        complete(parseCodexUsage(result, Date.now()));
      });
      return;
    }
    // RPC errors can contain account information. Only report the fixed diagnostic above.
    void readCopilotQuota(path, controller.signal).then(
      result => complete(parseCopilotUsage(result, Date.now())),
      () => complete(undefined),
    );
    return;
  }
  readFile(join(homedir(), usageFile(options.account)), "utf8", (error, contents) => {
    let data: UsageSnapshot | undefined;
    if (!error) {
      try {
        data = parseUsage(JSON.parse(contents));
      } catch (cause) {
        if (!(cause instanceof SyntaxError)) throw cause;
      }
    }
    complete(data);
  });
}

function tickUsage() {
  clearTimeout(usageTimer);
  const now = Date.now();
  const active = new Set<string>();
  for (const display of usage.visible.values()) {
    const options = { ...usageDefaults, ...display.settings };
    const error = usageError(options);
    if (error || options.provider === "off") {
      if (display.image && display.usageFrame) continue;
      if (error && !display.image) streamDeck.logger.warn(error);
      display.usageFrame = { data: "CHECKING", next: Infinity };
      draw(display, renderUsageKey(usageDefaults, "CHECKING", now));
      continue;
    }
    const key = options.provider === "claude" ? `claude:${options.account}` : options.provider;
    active.add(key);
    let source = accounts.get(key);
    if (!source) {
      const delay = options.provider === "claude" ? claudeInterval : quotaInterval;
      source = { data: "CHECKING", next: now, delay };
      accounts.set(key, source);
    }
    if (now >= source.next) readUsage(key, options, source);
    if (display.image && display.renderedAt !== undefined && now >= display.renderedAt &&
      display.usageFrame?.data === source.data && now < display.usageFrame.next) continue;
    display.renderedAt = now;
    display.usageFrame = { data: source.data, next: nextUsageFrame(options, source.data, now) };
    draw(display, renderUsageKey(options, source.data, now));
  }
  for (const [key, source] of accounts) {
    if (!active.has(key)) {
      accounts.delete(key);
      source.pending?.abort();
    }
  }
  if (active.size) usageTimer = setTimeout(tickUsage, 1_000);
}

class WatchAction<T extends ActionSettings> extends SingletonAction<T> {
  override readonly manifestId: string;
  readonly visible = new Map<string, Display<T>>();
  private readonly refresh: () => void;

  constructor(id: string, refresh: () => void) {
    super();
    this.manifestId = `com.tedchamb.agent-watch.${id}`;
    this.refresh = refresh;
  }

  override onWillAppear({ action, payload }: WillAppearEvent<T>) {
    if (action.isKey()) {
      this.visible.get(action.id)?.controls?.cancel();
      this.visible.set(action.id, { action, settings: payload.settings });
      this.refresh();
    }
  }

  override onDidReceiveSettings({ action, payload }: DidReceiveSettingsEvent<T>) {
    const display = this.visible.get(action.id);
    if (display) {
      display.controls?.cancel();
      delete display.controls;
      delete display.usageFrame;
      display.settings = payload.settings;
      this.refresh();
    }
  }

  override onWillDisappear({ action }: WillDisappearEvent<T>) {
    this.visible.get(action.id)?.controls?.cancel();
    this.visible.delete(action.id);
    this.refresh();
  }
}

class AgentAction extends WatchAction<Settings> {
  override onKeyDown({ action }: KeyDownEvent<Settings>) {
    const display = this.visible.get(action.id);
    if (!display?.controls) return;
    display.controls.keyDown(provider => {
      const target = focusApp(provider, display.settings);
      const alert = () => {
        streamDeck.logger.warn(target ? `Could not open ${target.label}` : "Reselect the focus app in key settings");
        action.showAlert().catch(() => streamDeck.logger.error("Could not display the focus error"));
      };
      if (!target) return alert();
      execFile("/usr/bin/open", ["-b", target.id], { timeout: 5_000 }, error => {
        if (error) alert();
      });
    }, () => {
      invalidateStatus();
      tick();
    });
  }

  override onKeyUp({ action }: KeyUpEvent<Settings>) {
    this.visible.get(action.id)?.controls?.keyUp();
  }
}

const attention = new AgentAction("needs-you", tick);
const summary = new AgentAction("summary", tick);
const usage = new WatchAction<UsageSettings>("usage", tickUsage);
streamDeck.actions.registerAction(attention);
streamDeck.actions.registerAction(summary);
streamDeck.actions.registerAction(usage);
void streamDeck.connect();
