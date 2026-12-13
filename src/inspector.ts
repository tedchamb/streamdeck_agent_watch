import type { RegistrationInfo } from "@elgato/streamdeck";
import type { Settings } from "./status.ts";
import { usageDefaults, usageError, type UsageOptions, type UsageSettings } from "./usage.ts";

type KeySettings = Settings & UsageSettings;

function connectElgatoStreamDeckSocket(port: string, uuid: string, event: string, info: string, actionInfo: string) {
  const { plugin }: RegistrationInfo = JSON.parse(info);
  const { action, payload }: { action: string; payload: { settings: KeySettings } } = JSON.parse(actionInfo);
  document.querySelector("#version")!.textContent = `Installed version: ${plugin.version}`;
  const usage = action.endsWith(".usage");
  const controls = document.querySelector<HTMLFieldSetElement>(usage ? "#usage" : "#attention")!;
  controls.hidden = false;
  const input = (id: string) => document.querySelector<HTMLInputElement>(`#${id}`)!;
  const select = (id: string) => document.querySelector<HTMLSelectElement>(`#${id}`)!;
  const error = document.querySelector("#error")!;
  const command = document.querySelector<HTMLTextAreaElement>("#command")!;
  command.onfocus = () => command.select();
  const motion = select("motion");
  const defaultMotion = matchMedia("(prefers-reduced-motion: reduce)").matches ? "steady" : "pulse";
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);

  function validate(options: UsageOptions) {
    const problem = usageError(options);
    error.textContent = problem ?? "";
    command.value = problem ? "" : `node "$HOME/Library/Application Support/com.elgato.StreamDeck/Plugins/com.tedchamb.agent-watch.sdPlugin/bin/claude-usage.js" ${options.account}`;
    return !problem;
  }

  let saved = payload.settings;
  function show(settings: KeySettings) {
    saved = settings;
    if (!usage) {
      input("copilot").checked = settings.copilot === true;
      input("claude").checked = settings.claude === true;
      motion.value = settings.motion ?? defaultMotion;
      return;
    }
    const options = { ...usageDefaults, ...settings };
    select("provider").value = options.provider;
    input("account").value = options.account;
    select("window").value = options.window;
    select("display").value = options.remaining ? "remaining" : "used";
    for (const key of ["warning", "critical", "warningColor", "criticalColor"] as const) {
      input(key).value = String(options[key]);
    }
    validate(options);
  }
  show(payload.settings);
  socket.onopen = () => {
    socket.send(JSON.stringify({ event, uuid }));
    controls.disabled = false;
  };
  socket.onclose = () => {
    controls.disabled = true;
    error.textContent = "Disconnected from Stream Deck. Reselect the key to reconnect.";
  };
  socket.onmessage = ({ data }) => {
    const message: { event: string; payload: { settings: KeySettings } } = JSON.parse(data);
    if (message.event === "didReceiveSettings") show(message.payload.settings);
  };
  controls.onchange = () => {
    let next: KeySettings;
    if (usage) {
      const options: UsageOptions = {
        provider: select("provider").value === "claude" ? "claude" : "off",
        account: input("account").value,
        window: select("window").value === "seven_day" ? "seven_day" : "five_hour",
        remaining: select("display").value === "remaining",
        warning: input("warning").valueAsNumber,
        critical: input("critical").valueAsNumber,
        warningColor: input("warningColor").value,
        criticalColor: input("criticalColor").value,
      };
      if (validate(options)) {
        next = options;
      } else if (options.provider === "off" && saved.provider === "claude") {
        // Invalid edits must never prevent opting out.
        next = { ...saved, provider: "off" };
        show(next);
      } else {
        return;
      }
    } else {
      next = {
        copilot: input("copilot").checked,
        claude: input("claude").checked,
        motion: motion.value === "steady" || motion.value === "blink" ? motion.value : "pulse",
      };
    }
    saved = next;
    socket.send(JSON.stringify({ event: "setSettings", action, context: uuid, payload: next }));
  };
}

Object.assign(window, { connectElgatoStreamDeckSocket });
