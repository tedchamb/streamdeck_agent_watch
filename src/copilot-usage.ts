import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { createMessageConnection } from "vscode-jsonrpc/node";

// Use the Copilot SDK's stdio transport for one account RPC, without starting a chat
// or bundling the SDK's native runtime into the Stream Deck plugin.
export async function readCopilotQuota(path: string, signal: AbortSignal): Promise<unknown> {
  const cli = spawn("copilot", ["--headless", "--stdio", "--no-auto-update", "--log-level", "none"], {
    env: { HOME: homedir(), PATH: path, COPILOT_TELEMETRY_DISABLED: "true" },
    stdio: ["pipe", "pipe", "ignore"],
    signal,
    timeout: 15_000,
  });
  const rpc = createMessageConnection(cli.stdout, cli.stdin);
  const dispose = () => rpc.dispose();
  cli.on("error", dispose);
  rpc.onError(dispose);
  rpc.onClose(dispose);
  rpc.listen();
  try {
    return await rpc.sendRequest<unknown>("account.getQuota", {});
  } finally {
    cli.stdin.end();
    rpc.dispose();
  }
}
