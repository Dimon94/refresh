# CLI reference (`refresh`)

The `refresh` command runs and manages Refresh servers, background services, remote access, threads, workflows, and diagnostics. Run `refresh --help` or `refresh <command> --help` for full flags.

See [Install Refresh](./install.md) for the build path and desktop CLI setup.

## Running and connecting

| Command                            | Description                                                                                                                      |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `refresh [path]` / `refresh start` | Start a foreground server and open the web app (optionally in a project directory).                                              |
| `refresh serve`                    | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                     |
| `refresh app [path]`               | Open a directory as a project/thread in the running desktop app.                                                                 |
| `refresh up`                       | Interactive setup for remote access (T3 Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `refresh connect`                  | Manage T3 Connect (`refresh connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                |
| `refresh status`                   | Show how other devices can reach this host (`--json`).                                                                           |
| `refresh pair`                     | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                    |

## Background service and updates

| Command                    | Description                                                                                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `refresh service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md).                 |
| `refresh update [version]` | Update `refresh` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                               |
| `refresh install`          | Install the standalone runtime launcher. Desktop builds set up the `refresh` command in Settings. To install the background service, run `refresh service install`. |
| `refresh uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.t3/userdata` and `service.env`).                                                        |

## Threads, projects, and workflows

| Command            | Description                                                                                                                                                                                                                                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `refresh thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `settle`, `unsettle`, `list`; supports `--wait`, `--json`, `--worktree`, `--local`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-refresh-thread). |
| `refresh project`  | Manage projects on the host (e.g. `refresh project add <path> --track <folder>`).                                                                                                                                                                                |
| `refresh workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                                                           |

## Environments, auth, themes, and policy

| Command               | Description                                                                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `refresh environment` | Name this environment on every device (`refresh environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `refresh auth`        | Manage pairing codes, sessions, and T3 Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                     |
| `refresh theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                        |
| `refresh policy`      | Validate, inspect, sign, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`, `sign`).                                    |

## Diagnostics and maintenance

| Command                 | Description                                                                                                |
| ----------------------- | ---------------------------------------------------------------------------------------------------------- |
| `refresh doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `refresh browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `refresh browser open`  | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.   |
| `refresh trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `refresh triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the T3 triage playbook.                    |
| `refresh feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
