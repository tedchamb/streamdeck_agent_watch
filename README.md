# Agent Watch

A macOS Stream Deck plugin that shows which coding agents are working, which
need you, and how much of your Claude subscription limits you've used. Only
explicit requests for human input pulse.

## Install and use

Requires **macOS 13 or later** and **Stream Deck 7.1 or later**.

1. Download `com.tedchamb.agent-watch.streamDeckPlugin` from the latest
   [release](https://github.com/tedchamb/streamdeck_agent_watch/releases/latest), a successful
   [Verify build](https://github.com/tedchamb/streamdeck_agent_watch/actions/workflows/verify-build.yml)
   run, or build it below.
2. Double-click the installer and confirm installation in Stream Deck.
3. Drag **Agent Watch > Agent Status** onto a key. In the key settings, enable
   **VS Code Copilot**, **Claude Code**, or both. Add another copy to watch
   providers separately. The settings also show the installed version.
4. For quota readings, add **Agent Watch > Usage** twice and follow
   [Claude usage setup](#claude-usage-setup) below.

## Agent Status

An amber border marks the oldest unsnoozed wait. **?** means a question,
a **padlock** means approval, and **NEEDS YOU** means the tool didn't specify
the reason. `+N` counts other requests. The timer starts when the plugin first
sees a request; `2 RUN` means two other sessions are working. Choose **Pulse**,
**Slow blink**, or **Steady** for the border.

- **Tap** to bring the displayed request's app forward. Copilot uses VS Code.
  For Claude Code, set **Claude app** on each key to Terminal (default),
  iTerm2, Ghostty, VS Code or Claude. The status commands don't identify a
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

### Status sources and privacy

Both sources are off until selected. Visible keys share one local check per
enabled source every two seconds. Hiding the last key for a source stops its
checks. The plugin keeps only session identifiers, status and timing in memory,
not prompts, titles, transcripts, or raw CLI output. It doesn't install hooks,
change agent settings, send answers, or grant permission.

| Source | Requirements and limits |
| --- | --- |
| VS Code Copilot | A running VS Code Agent Host supporting `code agent ps --json --log off`. Only Copilot sessions reported by the host are visible, not standalone Copilot CLI sessions. [InputNeeded](https://microsoft.github.io/agent-host-protocol/reference/session.html#sessionstatus) doesn't distinguish questions from approvals. A session leaving the active list clears the alert without assuming it succeeded. |
| Claude Code | A version supporting [`claude agents --json`](https://code.claude.com/docs/en/agent-view#list-sessions-as-json). Uses live and background session status, including `waitingFor` when provided. |

If a key says **OFFLINE**, check that the corresponding command works and
that the app is running. In addition to the Stream Deck app's `PATH`, the
plugin checks the standard VS Code application location, `~/.local/bin`,
`/opt/homebrew/bin` and `/usr/local/bin`. It retries automatically.

## Claude usage setup

Each **Usage** key displays one subscription limit. Choose **Claude Code** on
both keys, then pick **5 hours** on one and **Weekly (7 days)** on the other.
**USED** and **LEFT** apply to both the percentage and the bar. **IN** shows
the time to reset. Colors always follow **percent used**, even when showing
what's left. Warning and critical colors and thresholds (initially 75% and
90%) are per key and never blink.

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

| Key | Meaning |
| --- | --- |
| **OFFLINE** | The snapshot is missing or unreadable. Check the alias and helper setup. |
| **N/A** | Claude didn't report that window. This is not a zero reading. |
| **STALE** | The reset time passed or the last reading is at least 15 minutes old. Wait for a fresh reading; the key never assumes a reset to zero. |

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

The mockup runs offline with simulated sessions. Codex support and additional
usage sources are still planned in
the [tracking issue](https://github.com/tedchamb/streamdeck_agent_watch/issues/1).

## License

[MIT](LICENSE)
