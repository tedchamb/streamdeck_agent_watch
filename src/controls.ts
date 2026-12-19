import { attentionView, renderAttention } from "./key.ts";
import type { Cursor, Provider, Readings, Settings, Wait } from "./status.ts";

const holdMs = 700;
const snoozeMs = 5 * 60_000;

export class AttentionControls {
  nextFrame = 0;
  private readonly settings: Settings;
  private readonly readings: Readings;
  private shown: Wait | undefined;
  private cursor: Cursor | undefined;
  private press: { timer: NodeJS.Timeout; release: () => void } | undefined;

  constructor(settings: Settings, readings: Readings) {
    this.settings = settings;
    this.readings = readings;
  }

  render(now: number, summary = false) {
    const view = attentionView(this.settings, this.readings, now, this.cursor);
    this.cursor = view.current;
    this.shown = view.first;
    this.nextFrame = view.nextChange;
    if (view.first) {
      if (view.first.snoozedUntil <= now && view.motion !== "steady") this.nextFrame = now;
      else if (!summary) this.nextFrame = Math.min(this.nextFrame, now + 1_000 - (now - view.first.since) % 1_000);
    }
    return renderAttention(view, now, summary);
  }

  keyDown(focus: (provider: Provider) => void, refresh: () => void) {
    const target = this.shown;
    if (!target || this.press) return;
    const start = Date.now();
    const snoozedUntil = target.snoozedUntil;
    let held = false;
    const finish = (hold: boolean) => {
      const now = Date.now();
      const { first, next } = attentionView(this.settings, this.readings, now, this.cursor);
      // A reply, disconnect or another key's hold must not redirect this press.
      if (first !== target || target.snoozedUntil !== snoozedUntil) return;
      if (hold) {
        target.snoozedUntil = snoozedUntil > start ? 0 : now + snoozeMs;
        this.cursor = undefined;
      } else if (next) {
        this.cursor = next;
        focus(next.request.provider);
      }
      refresh();
    };
    const timer = setTimeout(() => {
      held = true;
      finish(true);
    }, holdMs).unref();
    const release = () => {
      if (!held) finish(Date.now() - start >= holdMs);
    };
    this.press = { timer, release };
  }

  keyUp() {
    const press = this.press;
    this.cancel();
    press?.release();
  }

  cancel() {
    clearTimeout(this.press?.timer);
    this.press = undefined;
  }
}
