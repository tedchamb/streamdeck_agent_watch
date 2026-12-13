import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { build } from "esbuild";
import { renderKey } from "../src/key.ts";

const plugin = "com.tedchamb.agent-watch.sdPlugin";
const bin = `${plugin}/bin`;
const imgs = `${plugin}/imgs`;
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const manifest = JSON.parse(readFileSync(`${plugin}/manifest.json`, "utf8"));
if (manifest.Version !== `${version}.0`) throw new Error("The plugin and npm package versions must match");
for (const dir of [bin, imgs, "dist"]) mkdirSync(dir, { recursive: true });

writeFileSync(`${bin}/package.json`, '{"type":"commonjs"}\n');
const { metafile } = await build({
  entryPoints: ["src/plugin.ts"], outfile: `${bin}/plugin.js`, bundle: true,
  platform: "node", target: "node24", format: "cjs", metafile: true,
});
await build({
  entryPoints: ["src/inspector.ts"], outfile: `${bin}/inspector.js`, bundle: true,
  platform: "browser", target: "es2022",
});

copyFileSync("LICENSE", `${bin}/LICENSE.txt`);
const packages = new Set();
for (const input of Object.keys(metafile.inputs)) {
  const name = input.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1];
  if (name) packages.add(name);
}
const notices = [...packages].sort().map(name => `${name}\n${readFileSync(`node_modules/${name}/LICENSE`, "utf8")}`);
writeFileSync(`${bin}/THIRD-PARTY-NOTICES.txt`, notices.join("\n\n"));

writeFileSync(`${imgs}/setup.svg`, renderKey({}, {}, 0));
for (const [name, size] of [["attention", 20], ["category", 28]]) {
  writeFileSync(`${imgs}/${name}.svg`, `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 28 28">
    <path d="M18 4a11 11 0 1 0 6 7M14 9v6" fill="none" stroke="white" stroke-width="2.4" stroke-linecap="round"/>
    <circle cx="14" cy="19" r="1.5" fill="white"/><circle cx="23" cy="5" r="3.5" fill="white"/>
  </svg>`);
}
for (const [suffix, size] of [["", "256"], ["@2x", "512"]]) {
  execFileSync("sips", ["-s", "format", "png", "-z", size, size, "src/plugin-icon.svg", "--out", `${imgs}/plugin${suffix}.png`]);
}
