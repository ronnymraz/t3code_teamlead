# CLI reference (`teamlead-app`)

The `teamlead-app` command runs and manages T3 Code servers, background services, remote access, threads, workflows, and diagnostics. Run `teamlead-app --help` or `teamlead-app <command> --help` for full flags.

See [Install TeamLead](./install.md#command-line) for setup. Connect commands require a configured relay.

## Running and connecting

| Command                                      | Description                                                                                                                      |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `teamlead-app [path]` / `teamlead-app start` | Start a foreground server and open the web app (optionally in a project directory).                                              |
| `teamlead-app serve`                         | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                     |
| `teamlead-app app [path]`                    | Open a directory as a project/thread in the running desktop app.                                                                 |
| `teamlead-app up`                            | Interactive setup for remote access (T3 Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `teamlead-app connect`                       | Manage T3 Connect (`teamlead-app connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).           |
| `teamlead-app status`                        | Show how other devices can reach this host (`--json`).                                                                           |
| `teamlead-app pair`                          | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                    |

## Background service and updates

| Command                         | Description                                                                                                                                         |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `teamlead-app service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `teamlead-app update [version]` | Update `teamlead-app` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                          |
| `teamlead-app install`          | Install this version as the `teamlead-app` command. To install the background service, run `teamlead-app service install`.                          |
| `teamlead-app uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.teamlead-app/userdata` and `service.env`).                              |

## Threads, projects, and workflows

| Command                 | Description                                                                                                                                                                                                                |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `teamlead-app thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-t3-thread). |
| `teamlead-app project`  | Manage projects on the host (e.g. `teamlead-app project add <path> --track <folder>`).                                                                                                                                     |
| `teamlead-app workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                     |

## Environments, auth, themes, and policy

| Command                    | Description                                                                                                                                                                                     |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `teamlead-app environment` | Name this environment on every device (`teamlead-app environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `teamlead-app auth`        | Manage pairing codes, sessions, and T3 Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                          |
| `teamlead-app theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                             |
| `teamlead-app policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).                                                       |

## Diagnostics and maintenance

| Command                      | Description                                                                                                |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `teamlead-app doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `teamlead-app browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `teamlead-app browser open`  | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.   |
| `teamlead-app trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `teamlead-app triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the T3 triage playbook.                    |
| `teamlead-app feedback`      | Review local agent feedback reports with `teamlead-app feedback list [--json]`.                            |
