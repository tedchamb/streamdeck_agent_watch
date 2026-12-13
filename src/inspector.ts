import type { RegistrationInfo } from "@elgato/streamdeck";
import type { Settings } from "./status.ts";

function connectElgatoStreamDeckSocket(port: string, uuid: string, event: string, info: string, actionInfo: string) {
  const { plugin }: RegistrationInfo = JSON.parse(info);
  const { action, payload }: { action: string; payload: { settings: Settings } } = JSON.parse(actionInfo);
  document.querySelector("#version")!.textContent = `Installed version: ${plugin.version}`;
  const controls = document.querySelector("fieldset")!;
  const copilot = document.querySelector<HTMLInputElement>("#copilot")!;
  const claude = document.querySelector<HTMLInputElement>("#claude")!;
  const motion = document.querySelector("select")!;
  const defaultMotion = matchMedia("(prefers-reduced-motion: reduce)").matches ? "steady" : "pulse";
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);

  function show(settings: Settings) {
    copilot.checked = settings.copilot === true;
    claude.checked = settings.claude === true;
    motion.value = settings.motion ?? defaultMotion;
  }
  show(payload.settings);
  socket.onopen = () => {
    socket.send(JSON.stringify({ event, uuid }));
    controls.disabled = false;
  };
  socket.onclose = () => {
    controls.disabled = true;
    document.querySelector("#error")!.textContent = "Disconnected from Stream Deck. Reselect the key to reconnect.";
  };
  socket.onmessage = ({ data }) => {
    const message: { event: string; payload: { settings: Settings } } = JSON.parse(data);
    if (message.event === "didReceiveSettings") show(message.payload.settings);
  };
  controls.onchange = () => {
    const settings: Settings = {
      copilot: copilot.checked,
      claude: claude.checked,
      motion: motion.value === "steady" || motion.value === "blink" ? motion.value : "pulse",
    };
    socket.send(JSON.stringify({ event: "setSettings", action, context: uuid, payload: settings }));
  };
}

Object.assign(window, { connectElgatoStreamDeckSocket });
