# Agent Watch

A macOS Stream Deck plugin that shows which coding agents are working, which
need you, and how much of your Copilot, Claude and Codex allowances you've used.
Only explicit requests for human input pulse.

## Install and use

Requires **macOS 13 or later** and **Stream Deck 7.1 or later**.

1. Download `com.tedchamb.agent-watch.streamDeckPlugin` from the latest
   [release](https://github.com/tedchamb/streamdeck_agent_watch/releases/latest), a successful
   [Verify build](https://github.com/tedchamb/streamdeck_agent_watch/actions/workflows/verify-build.yml)
   run, or build it below.
2. Double-click the installer and confirm installation in Stream Deck.
3. Drag **Agent Watch > Agent Status** onto a key. In the key settings, enable
   **VS Code Copilot**, **Copilot CLI**, **Claude Code**, **OpenAI Codex**, or any combination.
   Add another copy to watch providers separately. The settings also show the
   installed version.
4. For quota readings, drag **Agent Watch > Usage** onto a key and choose
   [GitHub Copilot](#copilot-usage-setup), [Claude Code](#claude-usage-setup)
   or [OpenAI Codex](#codex-usage-setup).
   Add a copy for each limit you want to see.

## Agent Summary

Drag **Agent Watch > Agent Summary** onto its own key and choose the sources
to include. Select all four for a combined view. The large number is the
total waiting for you, including snoozed requests. The bottom line counts
working sessions separately. A session waiting for input isn't also working.

The provider below the total is the target for tap, cycle and hold, just as
on **Agent Status**. Snoozes and source checks are shared across both actions.
When all waits are snoozed the border is dashed, not pulsing. To see a
request's reason and elapsed time, place an **Agent Status** key beside it.

## Agent Status

An amber border marks the oldest unsnoozed wait. **?** means a question,
a **padlock** means approval, and **NEEDS YOU** means the tool didn't specify
the reason. `+N` counts other requests. The timer starts when the plugin first
sees a request; `2 RUN` means two other sessions are working. Choose **Pulse**,
**Slow blink**, or **Steady** for the border.

- **Tap** to bring the displayed request's app forward. VS Code sessions use VS Code.
  For Copilot CLI, Claude Code and Codex, select the app you use on each key: Terminal
  (default), iTerm2, Ghostty, VS Code or the provider's app. The sources don't identify a
  focusable chat or terminal tab, so select the session in the app. Agent Watch
  never attaches to a session, types a reply or grants permission.
- **Tap again** to cycle through that key's unsnoozed requests, oldest first.
  While cycling, `2/3` means the second of three requests. Each key cycles
  independently. With nothing waiting, a press does nothing.
- **Hold for 0.7 seconds** to snooze only the displayed request for five
  minutes across all keys. Other requests still alert. When all are snoozed,
  the border is steady and dashed. Tap to cycle those waits or hold again to
  unmute the displayed one. The timer still shows total time waiting.

Snoozes are in memory and apply only to a continuous wait. A reply, resume,
cancellation, disconnect or change of reason clears the snooze. Hiding the
last key watching a provider or restarting the plugin also clears its snoozes.

Blue shows the working count. A dim circle means idle, a brief green check
means a turn finished, a red X means failure, and a gray dash means status is
unavailable. An unavailable source cannot keep an old alert pulsing.

### Projects

On **Agent Status** or **Agent Summary**, leave **Project** blank for all
sessions, or type one exact project name. Matching ignores case and happens
before counting, choosing the oldest wait, cycling or snoozing. Sessions
without a known project don't match a filter. Different folders with the
same final name match together.

**Show project on key** is off by default. Enable it to see the waiting
request's project or the common project of the working sessions. A filtered
key can use a **Short label** instead. Names on the key are limited to ten
characters; matching uses the full name. Only your chosen filter, label and
display preference are saved in Stream Deck settings.

VS Code supplies its project display name, falling back to the project URI
or first working directory. Other providers use the last folder of their
working directory. Agent Watch never uses a chat title as a project.

### Status sources and privacy

All sources are off until selected. Visible keys share a local connection or
check per enabled source. Hiding the last key for a source stops its checks.
The plugin keeps session and process identifiers, status, timing and requested
project names in memory, not full paths, prompts, titles, transcripts or raw
CLI output. It doesn't install hooks,
change agent settings, send answers, or grant permission.

| Source | Requirements and limits |
| --- | --- |
| VS Code Copilot | A running VS Code Agent Host supporting `code agent ps --json --log off`. Only Copilot sessions reported by the host are visible, not standalone Copilot CLI sessions. [InputNeeded](https://microsoft.github.io/agent-host-protocol/reference/session.html#sessionstatus) doesn't distinguish questions from approvals. A session leaving the active list clears the alert without assuming it succeeded. |
| Copilot CLI | Requires the [optional hook file](#standalone-copilot-cli). When both Copilot sources report the same SDK session ID, the live VS Code reading wins on combined keys. |
| Claude Code | A version supporting [`claude agents --json`](https://code.claude.com/docs/en/agent-view#list-sessions-as-json). Uses live and background session status, including `waitingFor` when provided. |
| OpenAI Codex | Threads loaded on the shared local [Codex app server](https://learn.chatgpt.com/docs/app-server#track-thread-status-changes). An active turn is working unless it explicitly reports `waitingOnApproval` (lock) or `waitingOnUserInput` (question). |

Codex uses a local Unix socket under `~/.codex` (or `CODEX_HOME` if set for
Stream Deck). Use a current Codex CLI with its shared background server, or
run `codex app-server --listen unix://` and connect with `codex --remote unix://`.
Agent Watch doesn't start a server or change your settings. A missing or
disconnected server shows **OFFLINE**. A connected server with no active
threads shows **IDLE**.

Only clients using that same server are visible. This excludes private
`--no-daemon` sessions, other servers, saved history and ordinary ChatGPT
chats. Don't assume every IDE or desktop session uses the shared server.
Agent Watch listens for status changes and checks loaded thread summaries
without requesting turns. It discards previews and titles, never resumes a
thread, and never responds to server requests. If one thread's summary times
out, other threads remain visible. **1 OFFLINE** counts the affected source,
not the number of missing threads. The plugin retries after a late reply
or reconnects if all eight read slots stall. If a project lookup stalls,
filtered keys can show **OFFLINE** while unfiltered keys still show alerts.
To reconnect manually, hide every Agent Status and Agent Summary key watching
Codex, then show them again. This clears Codex snoozes.

If a key says **OFFLINE**, check that the corresponding command works and
that the app is running. In addition to the Stream Deck app's `PATH`, the
plugin checks the standard VS Code application location, `~/.local/bin`,
`/opt/homebrew/bin` and `/usr/local/bin`. It retries automatically. If the
VS Code or Claude status command keeps failing, retries start after two
seconds and double up to one minute. A successful check restores normal
polling. To retry immediately, hide all Agent Status and Agent Summary keys
watching that source, then show one again. This also clears its snoozes.

### ChatGPT desktop and web

**Ordinary ChatGPT chats are not monitored.** As of December 2026, we found
no documented, opt-in interface for a local plugin to list existing ChatGPT
chats and track both requests for input and their resolution. Agent Watch
doesn't scrape windows, read chat history or guess from an app notification.

On macOS, open ChatGPT's [Activity view](https://learn.chatgpt.com/docs/notifications)
with **Command+Option+U** when available. It can show running chats and those
waiting for you. Desktop settings also let you enable question and permission
notifications separately from turn completions.

[Chat, Work and Codex](https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex)
can share a desktop app without exposing the same events. The Codex key sees
only threads loaded on its local app server. [Work and Codex hooks](https://learn.chatgpt.com/docs/hooks#hooks-with-cloud-orchestration)
depend on where the task runs. [API session webhooks](https://developers.openai.com/api/docs/guides/agents-api/sessions/webhooks)
describe sessions managed through the API, not a feed of personal ChatGPT chats.

### Standalone Copilot CLI

Enable **Copilot CLI** on an Agent Status key and choose the terminal you use.
This is independent of Copilot Usage. To opt in to [Copilot CLI hooks](https://docs.github.com/en/copilot/reference/hooks-reference),
review the bundled `agent-watch.json`, then copy it into your personal hooks
directory. It requires `node` 24 or later on the CLI's `PATH`. For the default
Copilot home, after installing the plugin:

```sh
mkdir -p "$HOME/.copilot/hooks"
cp -n "$HOME/Library/Application Support/com.elgato.StreamDeck/Plugins/com.tedchamb.agent-watch.sdPlugin/bin/agent-watch.json" "$HOME/.copilot/hooks/agent-watch.json"
```

If you set `COPILOT_HOME`, use its `hooks` directory instead. The current
hook file skips starting Node when the listener socket is absent. `cp -n`
skips existing files. To update an older copy, compare it with the bundled
file and replace only the Agent Watch entries, preserving local changes.
Start a new session and check `/env` for the hooks. Submit a prompt with
the key visible to verify it shows **WORKING**. Only `permission_prompt` and
`elicitation_dialog` notifications trigger alerts. A prompt or completed
tool means work is underway; stopping or ending the turn clears the wait.
The helper never makes permission decisions or writes model context.

The helper forwards only status metadata and the final working-folder name
through a private local socket. The name is retained only for project-aware keys.
Only events received while a CLI key is visible are tracked; **IDLE** means
no observed activity, not a guarantee the hooks are installed. A session
leaves the display when its process exits or the session ends. An ended
record stays in memory to ignore older events. All records expire after
15 minutes without another signal or when the last CLI key is hidden.
To stop the hooks, remove only the Agent Watch entries, or delete the
copied `agent-watch.json` if it contains no other hooks.

## Usage

Each **Usage** key displays one account limit. The provider is off by default.
**USED** and **LEFT** apply to both the percentage and the bar. **IN** shows
the time to reset when the provider reports it. Colors always follow **percent
used**, even when showing what's left. Warning and critical colors and
thresholds (initially 75% and 90%) are per key and never blink.

| Key | Meaning |
| --- | --- |
| **OFFLINE** | The source couldn't be read. Check the Copilot CLI sign-in, Claude helper and alias, or Codex server and sign-in. |
| **N/A** | The provider didn't report a usable finite allowance for this limit. This is not a zero reading. |
| **STALE** | The reset time passed or the last reading is at least 15 minutes old. The key waits for a fresh reading rather than assuming a reset to zero. |

### Copilot usage setup

1. Install [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli)
   and sign in with `copilot login`. This is separate from **Agent Status**,
   which watches VS Code. The CLI account can differ from the VS Code account.
2. In **Usage**, choose **GitHub Copilot** and a **Limit**: **Premium
   interactions** (`PREM`), **Chat** (`CHAT`) or **Code completions** (`CODE`).
   Not every plan has a finite allowance for every limit.

Agent Watch asks the installed CLI for the active account's
[quota snapshots](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/usage-and-billing#account-quota-and-premium-interactions)
using the SDK's `account.getQuota` RPC over standard input and output. It uses
the percentage left, or the reported used and included requests if the
percentage is missing. The bar stops at 100% of the included allowance. The
reset time comes from the plan, including monthly resets when supplied.
The key does not treat session spending, context usage, or the CLI's short-term
rate limits as account allowances.

Visible Copilot keys share one query every five minutes and refresh at a
reported reset. Failed queries back off to at most 15 minutes. Hiding or
disabling the last Copilot Usage key cancels the query and clears the in-memory
readings. The CLI may contact GitHub for the quota. Agent Watch doesn't open
a chat, send a prompt, ask for a token, or save the account response to disk.
If the CLI doesn't support this RPC, the key shows **OFFLINE**.

### Codex usage setup

Choose **OpenAI Codex** on two **Usage** keys, then select **5 hours** and
**Weekly (7 days)**. Use a signed-in shared local Codex server as described
under [Status sources](#status-sources-and-privacy). The status key is not
required. Codex may contact its service to read your account's [rate
limits](https://learn.chatgpt.com/docs/app-server#6-rate-limits-chatgpt).

Agent Watch displays only the bucket reported by Codex, not a separate
ChatGPT estimate, credit balance or model-specific bucket. On plans with a
[shared ChatGPT and Codex allowance](https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-usage-limits),
the reading can reflect both services. Compare it with **Settings > Usage**
in ChatGPT; don't add the two readings together.

Windows are matched by duration (300 or 10,080
minutes), not by position. Either may be **N/A**. Visible keys share one
`account/rateLimits/read` request every five minutes and at the next reported
reset, with backoff on errors. A Usage key alone does not list threads.

### Claude usage setup

For side-by-side limits choose **Claude Code** on two keys, then pick
**5 hours** on one and **Weekly (7 days)** on the other.

The source is Claude Code's [status-line data](https://code.claude.com/docs/en/statusline#rate-limit-usage),
not the model context window, API throughput or token counts. Claude Code can
report these windows on Pro, Max and Ultra after the first API response. Either
window can be absent. The helper needs `node` (24 or later) on the status
line's `PATH`. Agent Watch never edits Claude settings.

**If you already have a status line**, keep it. For a shell script that already
reads the JSON into `input`, add this immediately after that read. It sends a
copy to the helper without consuming stdin again or changing your normal output:

```sh
if ! printf '%s\n' "$input" | node "$HOME/Library/Application Support/com.elgato.StreamDeck/Plugins/com.tedchamb.agent-watch.sdPlugin/bin/claude-usage.js" default >/dev/null; then
  printf '%s\n' 'Agent Watch usage update failed' >&2
fi
```

**If you don't have a status line**, merge this field into your Claude Code
settings, preserving other settings. The helper also prints a short usage
summary in Claude Code:

```json
{
  "statusLine": {
    "type": "command",
    "command": "node \"$HOME/Library/Application Support/com.elgato.StreamDeck/Plugins/com.tedchamb.agent-watch.sdPlugin/bin/claude-usage.js\" default"
  }
}
```

Use `default` for one account. For separate Claude configurations, give each
a different local alias and use it both in the **Account** field and as the
helper's last argument. **Connect Claude Code** in the key settings shows the
command for that alias. Use a short label, not an email or credential.
Sessions with the same alias replace the same reading; usage is never summed.

The helper writes only the two reported percentages, reset timestamps and
observation time to a private file under `~/Library/Caches/com.tedchamb.agent-watch/`.
It runs on status-line events, not on a Stream Deck timer. Visible keys share
one local read per alias about every five seconds and back off on errors.
To stop collection, remove the helper call from the status line; switching
off the keys stops reads, not Claude's status-line events.

The status line doesn't report sign-out separately. If updates stop after
sign-out, the previous reading expires normally.

## Build and test

On macOS with Node.js 24 or later:

```sh
npm ci
npm test
```

This type-checks, bundles, validates and packages the plugin, then tests both
actions and the status-line helper in a simulated Stream Deck with fictional
inputs. `npm run package` builds the installer alone at
`dist/com.tedchamb.agent-watch.streamDeckPlugin`. The manifest version is the
npm package version with a fourth `.0` component.

The [Verify build workflow](.github/workflows/verify-build.yml) runs on macOS
with Node.js 24 for pull requests and pushes to `main`. It builds, validates
and packages the plugin, then runs the tests against that build. The verified
installer is available directly from **Artifacts** on the run summary.

On pushes to `main`, the workflow also publishes the installer as a GitHub
release when files that go into it (`src/`, `scripts/build.mjs`, the `.sdPlugin`
folder, `package.json`, `package-lock.json`, `tsconfig.json` or `LICENSE`) changed
since the latest `v*` release tag. The first push without a release tag publishes
the initial release. Docs, tests, workflows and version-only bumps don't trigger
subsequent releases.

The tag points to the commit that was built, using its `package.json` version.
After publishing, the workflow raises the patch version in `package.json`,
`package-lock.json` and the manifest on `main` for the next release. The workflow
needs permission to push that commit to `main`.

To choose a new minor or major version, run
`npm version <version> --no-git-tag-version` and set the manifest's `Version`
to the same version with `.0` appended. The next release with installer changes
will use that version.

## Dependency updates

[Dependabot](.github/dependabot.yml) checks npm packages and GitHub Actions
daily, with a three-day cooldown for new versions. Security updates aren't
delayed by this schedule or cooldown.

## Try the design

Download [the interactive mockup](docs/agent-watch.html) and open it in a
browser. Switch between one key and four, try **Two waiting**, then tap a key
to cycle through requests or hold it to snooze. **Simulate reply** shows what
happens when work resumes.

The mockup runs offline with simulated sessions. Further work is tracked in
the [tracking issue](https://github.com/tedchamb/streamdeck_agent_watch/issues/1).

## License

[MIT](LICENSE)
