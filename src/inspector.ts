import type { RegistrationInfo } from "@elgato/streamdeck";
import { claudeApps, codexApps, projectName, providers, terminals, type Settings } from "./status.ts";
import { copilotLimits, usageDefaults, usageError, type UsageOptions, type UsageSettings } from "./usage.ts";

type KeySettings = Settings & UsageSettings;

function connectElgatoStreamDeckSocket(port: string, uuid: string, event: string, info: string, actionInfo: string) {
  const { plugin }: RegistrationInfo = JSON.parse(info);
  const { action, payload }: { action: string; payload: { settings: KeySettings } } = JSON.parse(actionInfo);
  document.querySelector("#version")!.textContent = `Installed version: ${plugin.version}`;
  const usage = action.endsWith(".usage");
  document.querySelector<HTMLElement>("#summaryHint")!.hidden = !action.endsWith(".summary");
  const controls = document.querySelector<HTMLFieldSetElement>(usage ? "#usage" : "#attention")!;
  controls.hidden = false;
  const input = (id: string) => document.querySelector<HTMLInputElement>(`#${id}`)!;
  const select = (id: string) => document.querySelector<HTMLSelectElement>(`#${id}`)!;
  const error = document.querySelector("#error")!;
  const command = document.querySelector<HTMLTextAreaElement>("#command")!;
  command.onfocus = () => command.select();
  const motion = select("motion");
  const filter = input("projectFilter");
  const alias = input("projectAlias");
  const showProject = input("showProject");
  const focusApps = { cli: terminals, claude: claudeApps, codex: codexApps };
  const focusProviders = ["cli", "claude", "codex"] as const;
  for (const provider of focusProviders) {
    for (const app of focusApps[provider]) select(`${provider}App`).add(new Option(app.label, app.id));
  }
  function showFocus() {
    let problem = "";
    document.querySelector<HTMLElement>("#aliasRow")!.hidden = !filter.value.trim() || !showProject.checked;
    if ([filter, alias].some(field => field.value.trim() &&
      (/[/\\]/.test(field.value) || projectName(field.value) !== field.value.trim().normalize()))) {
      problem = "Enter a project name or short label, not a path.";
    }
    for (const provider of focusProviders) {
      const enabled = input(provider).checked;
      document.querySelector<HTMLElement>(`#${provider}Focus`)!.hidden = !enabled;
      if (enabled && !select(`${provider}App`).value) problem = "Choose an app to focus for each selected provider.";
    }
    error.textContent = problem;
    return !problem;
  }
  const copilotLimit = select("copilotLimit");
  for (const limit of copilotLimits) copilotLimit.add(new Option(limit.name, limit.id));
  const defaultMotion = matchMedia("(prefers-reduced-motion: reduce)").matches ? "steady" : "pulse";
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);

  function validate(options: UsageOptions) {
    document.querySelector<HTMLElement>("#windowUsage")!.hidden = options.provider !== "claude" && options.provider !== "codex";
    document.querySelector<HTMLElement>("#codexHint")!.hidden = options.provider !== "codex";
    document.querySelector<HTMLElement>("#claudeUsage")!.hidden = options.provider !== "claude";
    document.querySelector<HTMLElement>("#claudeSetup")!.hidden = options.provider !== "claude";
    document.querySelector<HTMLElement>("#copilotUsage")!.hidden = options.provider !== "copilot";
    document.querySelector<HTMLElement>("#copilotHint")!.hidden = options.provider !== "copilot";
    const problem = usageError(options);
    error.textContent = problem ?? "";
    command.value = problem || options.provider !== "claude" ? "" : `node "$HOME/Library/Application Support/com.elgato.StreamDeck/Plugins/com.tedchamb.agent-watch.sdPlugin/bin/claude-usage.js" ${options.account}`;
    return !problem;
  }

  let saved = payload.settings;
  function show(settings: KeySettings) {
    saved = settings;
    if (!usage) {
      filter.value = settings.projectFilter ?? "";
      alias.value = settings.projectAlias ?? "";
      showProject.checked = settings.showProject === true;
      for (const provider of providers) input(provider).checked = settings[provider] === true;
      for (const provider of focusProviders) {
        select(`${provider}App`).value = settings[`${provider}App`] ?? focusApps[provider][0].id;
      }
      showFocus();
      motion.value = settings.motion ?? defaultMotion;
      return;
    }
    const options = { ...usageDefaults, ...settings };
    select("provider").value = options.provider;
    copilotLimit.value = options.copilotLimit;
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
  controls.onchange = event => {
    let next: KeySettings;
    if (usage) {
      const provider = select("provider").value;
      const limit = copilotLimits.find(option => option.id === copilotLimit.value);
      if (provider === "copilot" && !limit) {
        error.textContent = "Select a Copilot limit.";
        return;
      }
      const options: UsageOptions = {
        provider: provider === "copilot" || provider === "claude" || provider === "codex" ? provider : "off",
        copilotLimit: limit?.id ?? usageDefaults.copilotLimit,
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
      } else if (options.provider === "off" && saved.provider !== "off") {
        // Invalid edits must never prevent opting out.
        next = { ...saved, provider: "off" };
        show(next);
      } else {
        return;
      }
    } else {
      if (event.target === filter || !showProject.checked) alias.value = "";
      if (!showFocus()) {
        // An invalid text edit must not prevent disabling a source.
        if (!providers.some(provider => event.target === input(provider) && !input(provider).checked)) return;
        for (const provider of providers) {
          if (!input(provider).checked) saved[provider] = false;
        }
        show(saved);
      }
      const cliApp = terminals.find(option => option.id === select("cliApp").value);
      const claudeApp = claudeApps.find(option => option.id === select("claudeApp").value);
      const codexApp = codexApps.find(option => option.id === select("codexApp").value);
      next = {
        copilot: input("copilot").checked,
        ...(filter.value.trim() && { projectFilter: filter.value.trim() }),
        ...(showProject.checked && { showProject: true }),
        ...(filter.value.trim() && alias.value.trim() && { projectAlias: alias.value.trim() }),
        cli: input("cli").checked,
        ...(cliApp && { cliApp: cliApp.id }),
        claude: input("claude").checked,
        codex: input("codex").checked,
        ...(claudeApp && { claudeApp: claudeApp.id }),
        ...(codexApp && { codexApp: codexApp.id }),
        motion: motion.value === "steady" || motion.value === "blink" ? motion.value : "pulse",
      };
    }
    saved = next;
    socket.send(JSON.stringify({ event: "setSettings", action, context: uuid, payload: next }));
  };
}

Object.assign(window, { connectElgatoStreamDeckSocket });
