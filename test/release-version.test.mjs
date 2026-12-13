import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/release-version.mjs", import.meta.url));
const manifestPath = "com.tedchamb.agent-watch.sdPlugin/manifest.json";

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "agent-watch-release-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, {
    cwd, encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Release test", GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Release test", GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  }).trim();
  const write = (path, value) => writeFileSync(join(cwd, path), value);
  const read = path => JSON.parse(readFileSync(join(cwd, path), "utf8"));
  const run = mode => spawnSync(process.execPath, [script, mode], { cwd, encoding: "utf8" });
  const ok = mode => {
    const result = run(mode);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = () => {
    git("add", ".");
    git("commit", "--quiet", "-m", "Fixture change");
  };
  git("init", "--quiet", "--initial-branch=main");
  mkdirSync(join(cwd, "com.tedchamb.agent-watch.sdPlugin"));
  mkdirSync(join(cwd, "src"));
  write("package.json", JSON.stringify({ name: "fixture", version: "0.1.0" }));
  write("package-lock.json", JSON.stringify({
    name: "fixture", version: "0.1.0", lockfileVersion: 3,
    packages: { "": { name: "fixture", version: "0.1.0" } },
  }));
  write(manifestPath, JSON.stringify({ Version: "0.1.0.0", Name: "Fixture" }));
  write("src/plugin.ts", "export const value = 1;\n");
  commit();
  return { git, write, read, run, ok, commit };
}

test("releases the first build, bumps all versions, and skips docs and version-only changes", t => {
  const f = fixture(t);
  assert.equal(f.ok("check"), "0.1.0");
  f.git("tag", "v0.1.0");
  assert.equal(f.ok("check"), "");
  assert.equal(f.ok("bump"), "0.1.1");
  assert.equal(f.read("package.json").version, "0.1.1");
  const lock = f.read("package-lock.json");
  assert.equal(lock.version, "0.1.1");
  assert.equal(lock.packages[""].version, "0.1.1");
  assert.equal(f.read(manifestPath).Version, "0.1.1.0");
  f.write("README.md", "Documentation only\n");
  f.commit();
  assert.equal(f.ok("check"), "");
  f.write("src/plugin.ts", "export const value = 2;\n");
  f.commit();
  assert.equal(f.ok("check"), "0.1.1");
});

test("rejects reused release versions and recognizes non-version manifest changes", t => {
  const f = fixture(t);
  f.git("tag", "v0.1.0");
  f.write(manifestPath, JSON.stringify({ Version: "0.1.0.0", Name: "Changed" }));
  f.commit();
  const result = f.run("check");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Set the next release version above v0\.1\.0/);
  f.ok("bump");
  f.commit();
  assert.equal(f.ok("check"), "0.1.1");
});

test("rejects mismatched package, lockfile and manifest versions", t => {
  const f = fixture(t);
  f.write(manifestPath, JSON.stringify({ Version: "0.2.0.0" }));
  for (const mode of ["check", "bump"]) {
    const result = f.run(mode);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /versions must agree before releasing/);
  }
  assert.equal(f.read("package.json").version, "0.1.0");
});
