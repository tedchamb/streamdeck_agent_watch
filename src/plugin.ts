import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import streamDeck, {
  SingletonAction, type DidReceiveSettingsEvent, type KeyAction, type WillAppearEvent, type WillDisappearEvent,
} from "@elgato/streamdeck";
import { renderKey } from "./key.ts";
import { providers, snapshot, staleAfterMs, type Provider, type Readings, type Settings } from "./status.ts";

const commands = {
  copilot: ["code", "agent", "ps", "--json", "--log", "off"],
  claude: ["claude", "agents", "--json"],
} as const;

// macOS GUI apps usually don't inherit the user's terminal PATH.
const path = [
  process.env.PATH || "/usr/bin:/bin", join(homedir(), ".local/bin"),
  "/Applications/Visual Studio Code.app/Contents/Resources/app/bin", "/opt/homebrew/bin", "/usr/local/bin",
].join(":");

type Display = { action: KeyAction<Settings>; settings: Settings; image?: string };
type Poll = { next: number; pending?: AbortController };
const visible = new Map<string, Display>();
const polls = new Map<Provider, Poll>();
const readings: Readings = {};
let timer: NodeJS.Timeout | undefined;

function read(provider: Provider, poll: Poll, start: number) {
  const [command, ...args] = commands[provider];
  const controller = new AbortController();
  poll.pending = controller;
  poll.next = start + 2_000;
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
    const previous = readings[provider];
    const next = snapshot(provider, data, now, previous);
    if (next.offline && !previous?.offline) {
      streamDeck.logger.warn(`${provider}: ${failure ?? "host unavailable or invalid session data"}`);
    }
    readings[provider] = next;
  });
}

function draw(display: Display, now: number) {
  const svg = renderKey(display.settings, readings, now);
  if (svg === display.image) return;
  display.image = svg;
  display.action.setImage(`data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`).catch(() => {
    delete display.image;
    streamDeck.logger.error("Could not update the Needs You key");
  });
}

function tick() {
  clearTimeout(timer);
  const now = Date.now();
  for (const provider of providers) {
    const poll = polls.get(provider);
    if (![...visible.values()].some(display => display.settings[provider] === true)) {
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
  for (const display of visible.values()) draw(display, now);
  if (polls.size) timer = setTimeout(tick, 250);
}

class NeedsYou extends SingletonAction<Settings> {
  override readonly manifestId = "com.tedchamb.agent-watch.needs-you";

  override onWillAppear({ action, payload }: WillAppearEvent<Settings>) {
    if (action.isKey()) {
      visible.set(action.id, { action, settings: payload.settings });
      tick();
    }
  }

  override onDidReceiveSettings({ action, payload }: DidReceiveSettingsEvent<Settings>) {
    const display = visible.get(action.id);
    if (display) {
      display.settings = payload.settings;
      tick();
    }
  }

  override onWillDisappear({ action }: WillDisappearEvent<Settings>) {
    visible.delete(action.id);
    tick();
  }
}

streamDeck.actions.registerAction(new NeedsYou());
void streamDeck.connect();
