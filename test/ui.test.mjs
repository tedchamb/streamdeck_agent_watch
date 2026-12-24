import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { renderKey } from "../src/key.ts";
import { snapshot } from "../src/status.ts";

function page(html) {
  function element(id) {
    return {
      id, children: [], value: "", checked: false, attributes: {},
      append(child) { this.children.push(child); },
      add(option) { this.children.push(option); },
      setAttribute(key, value) { this.attributes[key] = String(value); },
      setPointerCapture() {},
      set innerHTML(markup) {
        this.markup = markup;
        this.children = [...markup.matchAll(/<(span|strong|small)>/g)].map(() => element());
      },
      get innerHTML() { return this.markup; },
    };
  }
  const ids = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, element(id)]));
  const document = {
    createElement: () => element(),
    getElementById: id => ids[id],
    querySelector: selector => ids[selector.slice(1)],
  };
  return { ids, document, matchMedia: () => ({ matches: false }) };
}

test("the bundled inspector saves only chosen project preferences and allows opt-out during invalid edits", () => {
  const plugin = "com.tedchamb.agent-watch.sdPlugin";
  const browser = page(readFileSync(`${plugin}/ui/inspector.html`, "utf8"));
  const { ids } = browser;
  const messages = [];
  let socket;
  const window = {};
  runInNewContext(readFileSync(`${plugin}/bin/inspector.js`, "utf8"), {
    ...browser, window, Option: class {}, URL,
    WebSocket: class {
      constructor(address) {
        assert.equal(address, "ws://127.0.0.1:1234");
        socket = this;
      }
      send(value) { messages.push(JSON.parse(value)); }
    },
  });
  const action = "com.tedchamb.agent-watch.needs-you";
  window.connectElgatoStreamDeckSocket("1234", "key", "registerPropertyInspector",
    JSON.stringify({ plugin: { version: "test" } }), JSON.stringify({ action, payload: { settings: {} } }));
  socket.onopen();
  assert.equal(ids.showProject.checked, false);
  assert.equal(ids.aliasRow.hidden, true);
  const change = (id, value, valid = true) => {
    const before = messages.length;
    const target = ids[id];
    if (typeof value === "boolean") target.checked = value;
    else target.value = value;
    ids.attention.onchange({ target });
    assert.equal(messages.length, before + Number(valid));
    if (!valid) return;
    const { payload, ...envelope } = messages.at(-1);
    assert.deepEqual(envelope, { event: "setSettings", action, context: "key" });
    return payload;
  };
  const defaults = change("claude", true);
  assert.deepEqual(Object.keys(defaults).filter(key => /project/i.test(key)), []);
  const name = "LongProjectName";
  change("projectFilter", ` ${name} `);
  const visible = change("showProject", true);
  assert.deepEqual(visible, { ...defaults, projectFilter: name, showProject: true });
  const rows = [{ sessionId: "a", cwd: `/fictional/${name}`, status: "busy" },
    { sessionId: "b", cwd: "/fictional/LongProjecOther", status: "busy" }];
  const svg = renderKey(visible, { claude: snapshot("claude", rows, 100, undefined, true) }, 100);
  assert.match(svg, />LongProjec</);
  assert.match(svg, />1</);
  assert.deepEqual(change("projectAlias", "Local"), { ...visible, projectAlias: "Local" });
  assert.deepEqual(change("projectFilter", "Other"), { ...defaults, projectFilter: "Other", showProject: true });
  change("projectAlias", "Example");
  assert.deepEqual(change("showProject", false), { ...defaults, projectFilter: "Other" });
  change("projectFilter", "/fictional/incomplete", false);
  assert.match(ids.error.textContent, /not a path/);
  assert.deepEqual(change("claude", false), { ...defaults, claude: false, projectFilter: "Other" });
});

test("all design mockup scenarios, gestures and simulated replies work without external services", t => {
  const html = readFileSync("docs/agent-watch.html", "utf8");
  assert.doesNotMatch(html, /\b(?:src|href|action)\s*=|@import\b|url\(/i);
  const browser = page(html);
  const { ids } = browser;
  const external = [];
  const record = name => function () { external.push(name); };
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_800_000_000_000 });
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\b[^>]*>/gi)];
  assert.equal(scripts.length, 1);
  runInNewContext(scripts[0][1], {
    ...browser, Date, setTimeout, clearTimeout, setInterval,
    fetch: record("fetch"), WebSocket: record("WebSocket"), XMLHttpRequest: record("XHR"),
    navigator: { sendBeacon: record("sendBeacon") }, window: { open: record("open") },
  });
  assert.equal(ids.presets.children.length, 7);
  for (const preset of ids.presets.children) {
    preset.onclick();
    assert.equal(preset.attributes["aria-pressed"], "true");
    for (const layout of [ids.one, ids.four]) {
      layout.onclick({ currentTarget: layout });
      ids.pulse.onchange();
      for (const key of ids.deck.children) {
        key.onclick({ detail: 1 });
        assert.ok(ids.reason.textContent);
        if (!ids.snooze.hidden) {
          key.onpointerdown({ button: 0, pointerId: 1 });
          t.mock.timers.tick(700);
          key.onpointerup();
        }
      }
    }
  }
  ids.presets.children.find(button => button.textContent === "Two waiting").onclick();
  const [all] = ids.deck.children;
  all.onclick({ detail: 1 });
  assert.equal(ids.project.textContent, "Claude / Web");
  all.onclick({ detail: 1 });
  assert.equal(ids.project.textContent, "Codex / API");
  all.onpointerdown({ button: 0, pointerId: 1 });
  t.mock.timers.tick(700);
  all.onpointerup();
  assert.equal(ids.project.textContent, "Codex / API");
  assert.match(ids.reason.textContent, /Snoozed/);
  ids.presets.children.find(button => button.textContent === "Question").onclick();
  ids.snooze.onclick();
  assert.match(ids.reason.textContent, /Snoozed/);
  ids.resolve.onclick();
  assert.equal(ids.reason.textContent, "Working");
  assert.deepEqual(external, []);
});
