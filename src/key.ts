import { projectName, providers, summarize, type Cursor, type Provider, type Readings, type Settings } from "./status.ts";
import { resetIn, usageLifetime, usageReading, type UsageData, type UsageOptions } from "./usage.ts";

const amber = "#ffcb54";
const blue = "#74d6ff";
const gray = "#a1acb7";
const lock = '<path d="M54 65V54a18 18 0 0 1 36 0v11" fill="none" stroke="currentColor" stroke-width="7"/><rect x="44" y="62" width="56" height="42" rx="7"/><path d="M72 80v9" stroke="#261a06" stroke-width="7" stroke-linecap="round"/>';

function providerLabel(provider: Provider) {
  return provider === "cli" ? "COPILOT CLI" : provider.toUpperCase();
}

function text(label: string, y: number, size: number) {
  const escaped = label.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<text x="72" y="${y}" font-size="${size}">${escaped}</text>`;
}

function key(label: string, symbol: string, caption: string, color: string, opacity?: number | "snoozed") {
  const stroke = opacity === "snoozed" ? 'stroke-dasharray="14 9"' : `stroke-opacity="${opacity?.toFixed(2)}"`;
  const border = opacity === undefined ? "" :
    `<rect x="5" y="5" width="134" height="134" rx="19" fill="none" stroke="${amber}" stroke-width="7" ${stroke}/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144" font-family="Helvetica" font-weight="bold" text-anchor="middle">
    <rect width="144" height="144" fill="${border ? "#261a06" : "#080c11"}"/>
    ${border}<g fill="#f3f7fa">${text(label, 30, label.length > 12 ? 13 : label.length > 10 ? 16 : 18)}</g>
    <g color="${color}" fill="${color}">${symbol}${text(caption, 126, caption.length > 10 ? 16 : 18)}</g>
  </svg>`;
}

function elapsed(ms: number) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}`;
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

function borderOpacity(motion: Settings["motion"], now: number) {
  if (motion === "steady") return 1;
  if (motion === "blink") return now % 3_000 < 1_500 ? 1 : 0.12;
  return 0.6 + 0.4 * Math.cos(now * 2 * Math.PI / 1_500);
}

export function attentionView(settings: Settings, readings: Readings, now: number, cursor?: Cursor) {
  const selected = providers.filter(provider => settings[provider] === true);
  const filter = typeof settings.projectFilter === "string" ? settings.projectFilter.trim() : "";
  const summary = summarize(selected, readings, now, cursor, filter);
  const alias = filter && projectName(settings.projectAlias);
  const name = settings.showProject === true ? alias || summary.project || projectName(filter) : undefined;
  const project = name && Array.from(name).slice(0, 10).join("");
  const label = selected.length === 1 ? providerLabel(selected[0]!) : "AGENTS";
  return { ...summary, project, label, providerCount: selected.length, motion: settings.motion };
}

export function renderKey(settings: Settings, readings: Readings, now: number, summary = false) {
  return renderAttention(attentionView(settings, readings, now), now, summary);
}

export function renderAttention(view: ReturnType<typeof attentionView>, now: number, summary = false) {
  if (!view.providerCount) return key(summary ? "SUMMARY" : "AGENTS", text("+", 99, 78), "SET UP", blue);
  const { label, first, pending, position, working, offline, checking, failed, finished } = view;
  const count = working > 99 ? "99+" : String(working);
  const border = !first ? undefined : first.snoozedUntil > now ? "snoozed" : borderOpacity(view.motion, now);
  if (summary && (pending || working || (!checking && offline < view.providerCount))) {
    const target = first ? (view.project || providerLabel(first.provider)) + (position ? ` ${position}` : "") : "";
    const detail = target || (failed ? "FAILED" : offline ? `${offline} OFFLINE` : checking ? "CHECKING" : finished ? "DONE" : view.project || "");
    const color = first ? amber : failed ? "#ff777b" : working ? blue : finished ? "#65ebac" : gray;
    const total = text(pending > 99 ? "99+" : String(pending), 87, 64);
    return key(first ? "NEEDS YOU" : "WAITING", total + text(detail, 105, detail.length > 12 ? 10 : 12), `${count} WORKING`, color, border);
  }
  const withProject = (symbol: string) => view.project
    ? `<g transform="translate(12 3) scale(0.83)">${symbol}</g>${text(view.project, 105, 12)}` : symbol;
  if (first) {
    const more = position ? ` ${position}` : pending > 1 ? ` +${pending - 1}` : "";
    const symbol = first.reason === "approval" ? lock : first.reason === "question" ? text("?", 103, 88)
      : text("NEEDS", 69, 30) + text("YOU", 100, 30);
    const caption = elapsed(now - first.since) + (working ? `  ${count} RUN` : "");
    return key(providerLabel(first.provider) + more, withProject(symbol), caption, amber, border);
  }
  if (failed) return key(label, text("X", 101, 78), working ? `${count} WORKING` : "FAILED", "#ff777b");
  if (working) return key(offline ? "WORKING" : label, withProject(text(count, 103, working > 9 ? 66 : 86)),
    offline ? `${offline} OFFLINE` : "WORKING", blue);
  if (checking) return key(label, text("...", 87, 58), "CHECKING", gray);
  if (offline) return key(label, '<path d="M47 72h50" stroke="#a1acb7" stroke-width="8"/>',
    offline === view.providerCount ? "OFFLINE" : `${offline} OFFLINE`, gray);
  if (finished) return key(label, '<path d="M39 72l22 22 45-46" stroke="#65ebac" stroke-width="10" fill="none"/>', "DONE", "#65ebac");
  return key(label, withProject('<circle cx="72" cy="72" r="24" stroke="#a1acb7" stroke-width="7" fill="none"/>'), "IDLE", gray);
}

const usageLabels = {
  five_hour: "CLAUDE 5H", seven_day: "CLAUDE 7D",
  premium_interactions: "COPILOT PREM", chat: "COPILOT CHAT", completions: "COPILOT CODE",
};

function usageLimit(options: UsageOptions) {
  return options.provider === "copilot" ? options.copilotLimit : options.window;
}

export function nextUsageFrame(options: UsageOptions, data: UsageData, now: number) {
  if (typeof data === "string") return Infinity;
  const reading = usageReading(data, usageLimit(options), now);
  if (typeof reading === "string") return now < data.observedAt ? data.observedAt : Infinity;
  const expires = data.observedAt + usageLifetime;
  if (reading.resets_at === undefined) return expires;
  const remaining = reading.resets_at * 1_000 - now;
  return Math.min(expires, now + (remaining % 60_000 || 60_000));
}

export function renderUsageKey(options: UsageOptions, data: UsageData, now: number) {
  if (options.provider === "off") return key("USAGE", text("%", 97, 72), "SET UP", blue);
  const limit = usageLimit(options);
  const label = options.provider === "codex" ? (options.window === "five_hour" ? "CODEX 5H" : "CODEX 7D") : usageLabels[limit];
  const reading = usageReading(data, limit, now);
  if (typeof reading === "string") {
    return key(label, text(reading, 87, reading.length > 5 ? 23 : 36), "USAGE", gray);
  }
  const used = reading.used_percentage;
  const value = options.remaining ? 100 - used : used;
  const color = used >= options.critical ? options.criticalColor : used >= options.warning ? options.warningColor : blue;
  const percent = value > 0 && value < 1 ? "<1%" : value > 99 && value < 100 ? ">99%" : `${Math.round(value)}%`;
  const bar = `<rect x="12" y="99" width="120" height="8" rx="4" fill="#303943"/>
    <rect x="12" y="99" width="${(1.2 * value).toFixed(2)}" height="8" rx="4"/>`;
  const mode = options.remaining ? "LEFT" : "USED";
  const reset = reading.resets_at === undefined ? "" : `IN ${resetIn(reading.resets_at * 1_000 - now)}`;
  return key(label, text(percent, 76, 49) + text(mode, 93, 15) + bar, reset, color);
}
