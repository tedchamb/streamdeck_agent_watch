import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

const packagePath = "package.json";
const lockPath = "package-lock.json";
const manifestPath = "com.tedchamb.agent-watch.sdPlugin/manifest.json";
const versionFiles = [packagePath, lockPath, manifestPath];
const installerPaths = [
  "src", "scripts/build.mjs", "com.tedchamb.agent-watch.sdPlugin",
  ...versionFiles, "tsconfig.json", "LICENSE",
];

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const parse = version => {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error(`Expected a numeric major.minor.patch version, got ${version}`);
  }
  return version.split(".").map(Number);
};

function withoutVersion(path, value) {
  if (path === manifestPath) {
    delete value.Version;
  } else {
    delete value.version;
    if (path === lockPath) delete value.packages[""].version;
  }
  return value;
}

const [pkg, lock, manifest] = versionFiles.map(path => JSON.parse(readFileSync(path, "utf8")));
const [major, minor, patch] = parse(pkg.version);
if (lock.version !== pkg.version || lock.packages[""].version !== pkg.version ||
    manifest.Version !== `${pkg.version}.0`) {
  throw new Error("Package, lockfile and plugin manifest versions must agree before releasing");
}

const mode = process.argv[2];
if (mode === "bump") {
  const next = `${major}.${minor}.${patch + 1}`;
  pkg.version = lock.version = lock.packages[""].version = next;
  manifest.Version = `${next}.0`;
  for (const [path, value] of [[packagePath, pkg], [lockPath, lock], [manifestPath, manifest]]) {
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  }
  console.log(next);
} else if (mode === "check") {
  const latest = git("tag", "--merged", "HEAD", "--sort=-v:refname")
    .split("\n").find(tag => /^v\d+\.\d+\.\d+$/.test(tag));
  if (latest) {
    const changed = git("diff", "--name-only", "--no-renames", latest, "HEAD", "--", ...installerPaths)
      .split("\n").filter(Boolean);
    const installerChanged = changed.some(path => !versionFiles.includes(path) ||
      !isDeepStrictEqual(
        withoutVersion(path, JSON.parse(git("show", `${latest}:${path}`))),
        withoutVersion(path, JSON.parse(git("show", `HEAD:${path}`))),
      ));
    if (!installerChanged) process.exit(0);
    const [releasedMajor, releasedMinor, releasedPatch] = parse(latest.slice(1));
    if (major < releasedMajor || (major === releasedMajor && (minor < releasedMinor ||
        (minor === releasedMinor && patch <= releasedPatch)))) {
      throw new Error(`Set the next release version above ${latest}; found ${pkg.version}`);
    }
  }
  console.log(pkg.version);
} else {
  throw new Error("Usage: node scripts/release-version.mjs <check|bump>");
}
