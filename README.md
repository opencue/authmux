<p align="center">
  <img src="./logo.png" alt="authmux logo" width="220" />
</p>

<h1 align="center">authmux</h1>

<p align="center">
  multi-account Codex auth switching for local CLI workflows
</p>

<p align="center">
  save named auth snapshots, switch accounts instantly, and keep each terminal pinned to the right login
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/authmux">
    <img alt="npm version" src="https://img.shields.io/npm/v/authmux?color=cb3837&label=npm" />
  </a>
  <a href="https://www.npmjs.com/package/authmux">
    <img alt="npm downloads" src="https://img.shields.io/npm/dm/authmux?color=0b7285&label=downloads%2Fmonth" />
  </a>
  <a href="https://github.com/recodeee/authmux">
    <img alt="node version" src="https://img.shields.io/node/v/authmux?color=3c873a&label=node" />
  </a>
  <a href="https://github.com/recodeee/authmux/commits/main">
    <img alt="last commit" src="https://img.shields.io/github/last-commit/recodeee/authmux?color=5865f2&label=last%20commit" />
  </a>
  <a href="https://github.com/recodeee/authmux/blob/main/LICENSE">
    <img alt="license" src="https://img.shields.io/github/license/recodeee/authmux?color=9acd32&label=license" />
  </a>
</p>

<p align="center">
  <a href="#how-it-works">About</a>
  ·
  <a href="#install-npm">Install</a>
  ·
  <a href="#usage">Usage</a>
  ·
  <a href="#command-reference">Commands</a>
  ·
  <a href="#auto-switch-behavior">Auto-switch</a>
  ·
  <a href="#managed-background-service">Service</a>
</p>

A command-line tool that lets you manage and switch between multiple Codex accounts instantly, no more constant logins and logouts.

> [!WARNING]
> Not affiliated with OpenAI or Codex. Not an official tool.

## How it Works

Codex stores your authentication session in a single `auth.json` file. This tool works by creating named snapshots of that file for each of your accounts. When you want to switch, `authmux` swaps the active `~/.codex/auth.json` with the snapshot you select, instantly changing your logged-in account.

`authmux` also keeps a lightweight per-terminal session memory (scoped by shell parent PID by default), so older terminals keep using their original snapshot even if a different terminal logs into another account later.

## Requirements

- Node.js 18 or newer

## Install (npm)

```sh
npm i -g authmux
```

During global install, the package asks for permission to add an optional shell hook
(`~/.bashrc` or `~/.zshrc`) that auto-runs a silent snapshot sync after successful
official `codex login`.

On later global updates, if the hook is already installed, `authmux` refreshes the
hook block automatically to the latest template (no manual remove/setup needed).
The refreshed hook always wraps `codex` in your shell so sync/restore still run even if
another shell config already defined `codex` as a function.

- Choose `y` to enable fully automatic login snapshot capture.
- Choose `n` (default) to skip.
- Set `CODEX_AUTH_SKIP_POSTINSTALL=1` to always suppress this prompt.
- Set `CODEX_AUTH_SKIP_TTY_RESTORE=1` to keep the hook from restoring terminal modes after `codex` exits.
- Set `CODEX_AUTH_SESSION_KEY=<id>` to explicitly scope session-memory identity (optional; default uses shell PPID).
- For a calmer Codex footer, prefer a focused `[tui] status_line` such as:

  ```toml
  [tui]
  status_line = ["model-with-reasoning", "git-branch", "context-remaining"]
  ```

  This remains a manual Codex config choice; `authmux` does not rewrite `~/.codex/config.toml`.

## Usage

```sh
# login to Codex and immediately snapshot the refreshed auth session
authmux login [name]

# headless/remote login flow + snapshot
authmux login [name] --device-auth

# force overwrite when reusing a name across different detected identities
authmux login [name] --force

# save the current logged-in token as a named account
authmux save <name>

# force overwrite a name even when it currently maps to a different email
authmux save <name> --force

# switch active account
authmux use <name>

# or pick interactively
authmux use

# list accounts
authmux list

# bare list shows the saved account/snapshot name first,
# then the account type and remaining 5h/weekly quota percentages
# (the active row is marked with `*`)
#   admin@compastor.com  type=ChatGPT seat (Business)  5h=1%  weekly=22%
# * recodee@portasmosonmagyarovar.hu  type=Usage based (Codex)  5h=99%  weekly=44%

# list accounts with mapping metadata (email/account/user/usage)
authmux list --details

# show current account name
authmux current

# check for a newer release and update globally
authmux update

# check only (no install)
authmux update --check

# reinstall latest even if already up to date
authmux update --reinstall

# remove accounts (interactive multi-select)
authmux remove

# remove by selector or all
authmux remove <query>
authmux remove --all

# show auto-switch + service status
authmux status

# auto-switch configuration
authmux config auto enable
authmux config auto disable
authmux config auto --5h 12 --weekly 8

# usage source configuration
authmux config api enable
authmux config api disable

# daemon runtime (internal/service use)
authmux daemon --once
authmux daemon --watch

# optional shell hook helpers
authmux hook-install
authmux hook-status
authmux hook-remove
```

### Command reference

- `authmux save <name> [--force]` – Validates `<name>`, ensures `auth.json` exists, then snapshots it to `~/.codex/accounts/<name>.json`. By default, it blocks overwriting a name when the existing snapshot email differs from current auth. If `name` is omitted, it first tries reusing the active snapshot name when identity matches; otherwise it infers one from auth email.
- `authmux login [name] [--device-auth] [--force]` – Runs `codex login` (optionally with device auth), waits for refreshed auth snapshot detection, then saves it. If `name` is omitted, it always infers one from auth email with unique-suffix handling for multi-workspace identities.
- `authmux use [name]` – Accepts a name or launches an interactive selector with the current account pre-selected, writes `~/.codex/auth.json` as a regular file from the chosen snapshot, and records the active name.
- `authmux list [--details]` – Lists all saved snapshots alphabetically. In the default view, each row starts with the saved account/snapshot name, followed by `type=`, `5h=`, and `weekly=` values, and the active row is marked with `*`. `type=` renders Codex usage-based plans as `Usage based (Codex)` and ChatGPT seat plans with their tier, such as Plus, Business, Pro, or Max. `--details` adds per-snapshot mapping metadata (email, account id, user id, raw plan, usage metadata, and friendly type) for easier session/account troubleshooting.
- `authmux current` – Prints the active account name, or a friendly message if none is active.
- `authmux update [--check] [--reinstall] [-y]` – Checks npm for newer release metadata. `--check` prints current/latest/status only. `--reinstall` forces reinstall even when already up to date. `-y` skips confirmation prompts.
- `authmux remove [query|--all]` – Removes snapshots interactively or by selector. If the active account is removed, the best remaining account is activated automatically.
- `authmux status` – Prints auto-switch state, managed service status, active thresholds, and usage mode.
- `authmux config auto ...` – Enables/disables managed auto-switch and updates threshold percentages.
- `authmux config api enable|disable` – Chooses usage source mode (`api` or `local`).
- `authmux daemon --once|--watch` – Runs the auto-switch loop once or continuously.
- `authmux hook-install [-f <path>]` – Installs or refreshes an optional shell hook in your rc file to restore session-pinned snapshot before each `codex` run, refresh authmux session memory after each `codex` exit, and restore common terminal modes before returning to your prompt.
- `authmux hook-status [-f <path>]` – Shows whether the optional login auto-snapshot hook is installed for the selected rc file.
- `authmux hook-remove [-f <path>]` – Removes the optional shell hook.

### Auto-switch behavior

When auto-switch is enabled, the daemon evaluates the active account and switches when either threshold is crossed:

- `5h` remaining `< threshold5h` (default `10%`)
- `weekly` remaining `< thresholdWeekly` (default `5%`)

Usage refresh is hybrid:

1. API mode (`config api enable`): query ChatGPT usage endpoint for each account.
2. Local fallback: active account usage can fall back to local session rollout logs when API data is unavailable.

### Managed background service

`authmux config auto enable` installs a managed watcher per OS:

- Linux: user `systemd` service
- macOS: LaunchAgent
- Windows: Scheduled Task

`authmux status` reports whether the managed watcher is active.

## Claude Code Parallel Accounts

Run multiple Claude Code subscriptions simultaneously in separate terminals — each with its own credentials and usage limits.

### Quick setup (CLI)

```sh
# Add profiles
authmux parallel --add work
authmux parallel --add personal

# Install shell aliases into ~/.bashrc or ~/.zshrc
authmux parallel --install

# Reload shell
source ~/.bashrc  # or ~/.zshrc

# Authenticate each in separate terminals
claude-work       # logs in, credentials saved to ~/.claude-accounts/work
claude-personal   # logs in, credentials saved to ~/.claude-accounts/personal

# Force a fresh OAuth login for one profile and reject duplicate account picks
authmux parallel --login work --fresh --require-distinct
```

### Quick setup (standalone script)

```sh
./scripts/claude-parallel-setup.sh work personal client
source ~/.bashrc
```

### Commands

```sh
authmux parallel --add <name>     # Create a new profile
authmux parallel --login <name>   # Refresh Claude OAuth inside that profile
authmux parallel --login <name> --fresh --require-distinct  # Reset stale Claude auth first and fail if it matches another profile
authmux parallel --login <name> --fresh --switch-account    # Move the profile to a different Anthropic account
authmux parallel --remove <name>  # Remove a profile
authmux parallel --list           # List all profiles
authmux parallel --sessions       # List per-session Claude config copies
authmux parallel --clean-sessions # Remove stale inactive session copies
authmux parallel --doctor         # Check wrappers, profiles, duplicates, sessions
authmux parallel --aliases        # Print aliases (without installing)
authmux parallel --install        # Write aliases to shell rc file
```

### How it works

Each profile gets its own config directory at `~/.claude-accounts/<name>`. Shell aliases/functions launch Claude from a per-session copy of that profile, so already-open sessions keep their original credentials even after a later `/login`. If a session refreshes login credentials, Authmux syncs the changed Claude auth files back to `~/.claude-accounts/<name>` so future `claude-<name>` launches use the new login. That sync is serialized with a per-profile lock and writes auth files atomically with `0600` permissions. If another session already changed the canonical profile, Authmux keeps the session copy for recovery instead of overwriting newer credentials.

`authmux parallel --sessions` shows live and stale session copies under `~/.claude-accounts-sessions`, and `authmux parallel --clean-sessions` removes inactive stale copies. `authmux parallel --doctor` checks that wrappers use the session-isolated runner, profiles have credentials, duplicates are visible, and stale sessions can be cleaned. `authmux parallel --install` writes Bash/Zsh aliases or Fish autoload functions based on `$SHELL`. Login and logout commands bypass Cue so refreshed OAuth tokens are written back to the right account directory. Generated login wrappers use `authmux parallel --login <name> --fresh --require-distinct`, which backs up stale Claude auth first and rejects a login that resolves to another configured profile. Run profiles in separate terminal tabs or tmux panes for true parallel usage.

Each profile remembers the Anthropic account it belongs to (`.authmux-account.json`: account, e-mail and organization id, no tokens). `--login` fills in that e-mail, and a login that lands on another account is undone with a message naming both; pass `--switch-account` when you do want to move the profile. Sessions start with that organization preselected for `/login`, and a session that was signed in to another account is not copied back over the profile's own login. A profile that shares its account with another one gets no record until it is logged in again. `--doctor` reports a profile that is signed in to the wrong account.

`authmux parallel --list` warns when two profiles contain the same Claude credentials or the same fresh Claude OAuth account UUID. Those profiles are not independent: logging in or out of one can invalidate the other because Claude sees them as the same account session. Re-run `authmux parallel --login <name> --fresh --require-distinct --switch-account` and choose a different Anthropic account for any profile that should have its own subscription/session. If `.claude.json` is older than the active credentials, Authmux marks it as `claudeAccountState=stale` and does not use that stale UUID for duplicate-account detection.

### Notes

- Requires a separate Anthropic subscription (different email) per profile.
- Works on macOS and Linux. For Windows, use PowerShell functions with `$env:CLAUDE_CONFIG_DIR`.
- To share settings across profiles, symlink specific files between config dirs.
- Check Anthropic's terms of service for compliance.

---

Notes:

- Works on macOS/Linux/Windows (regular-file auth snapshot activation).
- Requires Node 18+.
- Running bare `authmux` shows the help screen and also displays an update notice when a newer npm release is available.
- Running bare `authmux` now prompts to install updates immediately when a newer npm release is available (`[Y/n]`, Enter defaults to yes).

## Star History

<a href="https://www.star-history.com/?repos=opencue%2Fauthmux&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=opencue/authmux&amp;type=Date&amp;theme=dark">
    <img alt="GitHub Star History for opencue/authmux" src="https://api.star-history.com/svg?repos=opencue/authmux&amp;type=Date">
  </picture>
</a>
