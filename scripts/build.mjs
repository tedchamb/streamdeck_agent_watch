import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { build } from "esbuild";
import { renderKey, renderUsageKey } from "../src/key.ts";
import { usageDefaults } from "../src/usage.ts";

const plugin = "com.tedchamb.agent-watch.sdPlugin";
const bin = `${plugin}/bin`;
const imgs = `${plugin}/imgs`;
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const manifest = JSON.parse(readFileSync(`${plugin}/manifest.json`, "utf8"));
if (manifest.Version !== `${version}.0`) throw new Error("The plugin and npm package versions must match");
for (const dir of [bin, imgs, "dist"]) mkdirSync(dir, { recursive: true });

writeFileSync(`${bin}/package.json`, '{"type":"commonjs"}\n');
const { metafile } = await build({
  entryPoints: ["src/plugin.ts", "src/claude-usage.ts", "src/copilot-hook.ts"], outdir: bin, bundle: true,
  platform: "node", target: "node24", format: "cjs", metafile: true,
});
await build({
  entryPoints: ["src/inspector.ts"], outfile: `${bin}/inspector.js`, bundle: true,
  platform: "browser", target: "es2022",
});

copyFileSync("LICENSE", `${bin}/LICENSE.txt`);
const hooks = {};
for (const event of ["sessionStart", "userPromptSubmitted", "notification", "postToolUse",
  "postToolUseFailure", "agentStop", "errorOccurred", "sessionEnd"]) {
  hooks[event] = [{
    type: "command",
    bash: `[ -S "$HOME/Library/Caches/com.tedchamb.agent-watch/cli.sock" ] || exec /bin/cat > /dev/null; ` +
      `exec node "$HOME/Library/Application Support/com.elgato.StreamDeck/Plugins/${plugin}/bin/copilot-hook.js" ${event}`,
    timeoutSec: 2,
    ...(event === "notification" && { matcher: "permission_prompt|elicitation_dialog" }),
  }];
}
writeFileSync(`${bin}/agent-watch.json`, JSON.stringify({ version: 1, hooks }, null, 2));
const packages = new Set();
for (const input of Object.keys(metafile.inputs)) {
  const name = input.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1];
  if (name) packages.add(name);
}
const notices = [...packages].sort().map(name => {
  const files = name === "vscode-jsonrpc" ? ["License.txt", "thirdpartynotices.txt"] : ["LICENSE"];
  return [name, ...files.map(file => readFileSync(`node_modules/${name}/${file}`, "utf8"))].join("\n");
});
writeFileSync(`${bin}/THIRD-PARTY-NOTICES.txt`, notices.join("\n\n"));

writeFileSync(`${imgs}/setup.svg`, renderKey({}, {}, 0));
writeFileSync(`${imgs}/summary-setup.svg`, renderKey({}, {}, 0, true));
writeFileSync(`${imgs}/summary.svg`, `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20" fill="white">
  <circle cx="4" cy="4" r="2"/><circle cx="4" cy="10" r="2"/><circle cx="4" cy="16" r="2"/>
  <path d="M9 4h9M9 10h6M9 16h8" stroke="white" stroke-width="2.5" stroke-linecap="round"/>
</svg>`);
writeFileSync(`${imgs}/usage-setup.svg`, renderUsageKey(usageDefaults, "CHECKING", 0));
writeFileSync(`${imgs}/usage.svg`, `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="white" stroke-width="2">
  <circle cx="5" cy="5" r="3"/><circle cx="15" cy="15" r="3"/><path d="M3 17L17 3"/>
</svg>`);
for (const [name, size] of [["attention", 20], ["category", 28]]) {
  writeFileSync(`${imgs}/${name}.svg`, `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 28 28">
    <path d="M18 4a11 11 0 1 0 6 7M14 9v6" fill="none" stroke="white" stroke-width="2.4" stroke-linecap="round"/>
    <circle cx="14" cy="19" r="1.5" fill="white"/><circle cx="23" cy="5" r="3.5" fill="white"/>
  </svg>`);
}
for (const [suffix, size] of [["", "256"], ["@2x", "512"]]) {
  execFileSync("sips", ["-s", "format", "png", "-z", size, size, "src/plugin-icon.svg", "--out", `${imgs}/plugin${suffix}.png`]);
}
