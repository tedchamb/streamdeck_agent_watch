import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { cliSocket, hookState } from "./copilot-cli.ts";
import { isRecord, projectName } from "./status.ts";

function forward() {
  let input: unknown;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof Error && "code" in error)) throw error;
    console.error("Agent Watch: invalid Copilot CLI hook input");
    return;
  }
  if (!isRecord(input) || typeof input.sessionId !== "string" || !Number.isSafeInteger(input.timestamp)) {
    console.error("Agent Watch: missing Copilot CLI session metadata");
    return;
  }
  const state = hookState(process.argv[2] ?? "", input);
  if (!state) return;
  const socket = connect(cliSocket);
  socket.setTimeout(500, () => socket.destroy());
  socket.on("error", error => {
    // With no visible CLI key the listener is intentionally absent.
    if (!("code" in error) || (error.code !== "ENOENT" && error.code !== "ECONNREFUSED")) {
      console.error("Agent Watch: cannot deliver Copilot CLI status");
    }
  });
  socket.on("connect", () => {
    socket.end(JSON.stringify({
      id: input.sessionId, state, at: input.timestamp, pid: process.ppid, project: projectName(input.cwd),
    }));
  });
}

forward();
