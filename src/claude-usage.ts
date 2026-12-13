import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseUsage, usageDefaults, usageFile, usageReading, validAccount } from "./usage.ts";

function fail(message: string) {
  console.error(`Agent Watch: ${message}`);
  process.exitCode = 1;
}

function collect() {
  const account = process.argv[2] ?? usageDefaults.account;
  if (process.argv.length > 3 || !validAccount(account)) return fail("expected one optional local account alias");
  let input: unknown;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof Error && "code" in error)) throw error;
    return fail("could not read Claude Code status-line JSON");
  }
  const now = Date.now();
  const data = parseUsage(input, now);
  if (!data) return fail("invalid Claude Code status-line data");
  const path = join(homedir(), usageFile(account));
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    try {
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
    return fail("could not save the local usage snapshot");
  }

  const label = (window: "five_hour" | "seven_day") => {
    const limit = usageReading(data, window, now);
    return typeof limit === "string" ? limit : `${limit.used_percentage}%`;
  };
  console.log(`Claude: 5h ${label("five_hour")} | 7d ${label("seven_day")}`);
}

collect();
