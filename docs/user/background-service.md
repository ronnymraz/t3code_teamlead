# Running T3 Code in the background

Run T3 Code as a background user service on Linux, macOS, or Windows so your host stays reachable without keeping a terminal open.

## Manage the service

Install the [`teamlead-app` CLI](./install.md#command-line) on the host machine to manage its background service.

| Task                                    | Command                                                                       |
| --------------------------------------- | ----------------------------------------------------------------------------- |
| Set up access from other devices        | `teamlead-app up`                                                             |
| Check how other devices reach it        | `teamlead-app status`                                                         |
| Install and start (or repair)           | `teamlead-app service install`                                                |
| Check status and log path               | `teamlead-app service status`                                                 |
| Update to a newer release               | `teamlead-app update`                                                         |
| Restart                                 | `teamlead-app service restart`                                                |
| Stop and remove from startup            | `teamlead-app service uninstall`                                              |
| Remove service, launcher, and downloads | `teamlead-app uninstall` (keeps `~/.teamlead-app/userdata` and `service.env`) |

- Pairing codes are never written to logs. Run `teamlead-app pair` or `teamlead-app up` on the host to connect a device.
- `teamlead-app update` asks before restarting (pass `--yes` in scripts). Pin a version with `teamlead-app update 0.0.42`, switch tracks with `--channel nightly`, or downgrade with `--allow-downgrade`.

## Local network access

New services bind to localhost only. Run `teamlead-app up --lan` (sets `TEAMLEAD_APP_LAN=true` in `service.env`) to listen on LAN and Tailscale addresses for direct desktop/mobile connections, or `teamlead-app up --no-lan` to disable it. Anyone on that network can reach the port (gated by pairing). `TEAMLEAD_APP_HOST` overrides `TEAMLEAD_APP_LAN`. Hosted `app.t3.codes` always uses T3 Connect.

## Configure the service environment

Add `KEY=VALUE` entries to `service.env` in your TeamLead home directory (`~/.teamlead-app/service.env` by default). Values are literal (quote spaces or `#`, with no shell expansion) and survive installs and updates.

```dotenv
TEAMLEAD_APP_PORT=4773
TEAMLEAD_APP_HOST=127.0.0.1
```

- `PATH`, `TEAMLEAD_APP_HOME`, `T3_BOOT_SERVICE_UNIT`, and `T3_SERVICE_LAUNCHER_CONTEXT` cannot be overridden here.
- Run `teamlead-app service restart` after editing (and `chmod 600 ~/.teamlead-app/service.env` if it holds secrets).

## Platform support

- **Linux**: Requires systemd user services with lingering enabled so T3 Code starts at boot and survives logout.
- **macOS**: Starts at login, stops at logout. Keep the Mac logged in and awake for unattended access. If agents can't read Desktop/Documents/Downloads, grant Full Disk Access to the `teamlead-app` path in `~/Library/LaunchAgents/io.arcantus.teamlead.service.plist`. That path stays the same across updates, so the grant carries over. A service installed by an older version moves to it on its next update and needs the grant once more.
- **Windows**: Runs windowless via Task Scheduler (`teamlead-app-<domain>-<user>`) while signed in and auto-restarts on exit. Lock the screen instead of signing out for unattended access.

> Note: Signing out of T3 Connect does not stop or uninstall the background service.

## Keep the server responsive under memory pressure (Linux)

On Linux, agents run at lower priority than the server, but heavy memory use can still trigger the OOM killer. Run as your normal user:

```sh
teamlead-app service protect
```

It previews system changes, asks for confirmation and `sudo`, and optionally protects Tailscale and SSH too. Run `teamlead-app service restart` for OOM-killer protection to take effect, or `teamlead-app service protect --undo` to remove it.

When the host is in trouble, the sidebar (or a pill at the bottom of the thread
list on mobile) says so: **Low on memory** (this can happen before
memory runs out), **Almost out of disk space** (where T3 Code keeps its data and
worktrees), or **Machine overloaded** (work waiting for a CPU or for the disk).
A machine that is merely busy shows nothing. With several machines in trouble,
one notice covers them all. On Linux the warning names the agents using the most
memory or CPU, and you can force stop one there to free the machine for the
rest. Their threads also show a warning icon in the thread list.

You can hide the notice until the problem clears, for an hour, or until tomorrow
(on mobile, swipe the pill away to hide it until the problem clears). Hiding
lasts only on that device, and a different problem always shows. A notice hidden
until the problem clears also shows again if the problem comes back later, or if
no device was connected to that machine for a while. The thread warning icons
stay. A machine running an older T3
Code can't tell when a problem clears, so there only the timed choices are
offered and a swipe hides the pill for an hour.

## Troubleshooting

Run `teamlead-app service status` on the host to see the log path and health checks:

| Status                                 | Fix                                                                                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `linger-disabled`                      | Run `sudo loginctl enable-linger "$(id -un)"` (or `ssh -t your-server '...'`), then retry setup as your normal user. Never run T3 Code as root. |
| `linger-unavailable`                   | Check `loginctl show-user "$(id -un)" --property=Linger` and verify `systemd-logind`.                                                           |
| `user-manager-unavailable`             | Run `systemctl --user status` in a login session to verify systemd user support.                                                                |
| `service-disabled` / `service-stopped` | Check the log and `systemctl --user status teamlead-app.service`, then run `teamlead-app service install`.                                      |
| `restart-pending`                      | Run `teamlead-app service restart` to switch to the newly installed version.                                                                    |

For T3 Connect issues, see [T3 Connect troubleshooting](./t3-connect-troubleshooting.md).

## Reclaim database space

T3 Code automatically prunes old internal history while keeping conversations. Older databases that still hold freed space show a **Reclaim** button in **Settings → Maintenance** when at least 1 GiB is reclaimable (pauses the server/agents during repair).

For manually started servers (or CLI use), stop any hand-started server or desktop app and run:

```sh
teamlead-app doctor          # Interactive repair (auto-stops/restarts a background service)
teamlead-app doctor --dry-run
teamlead-app doctor --fix    # Non-interactive recommended repairs
```

- Needs free disk space of ~2× active data size (in `TMPDIR`/`/var/tmp` and beside the database). Large databases can take over an hour.
- `teamlead-app doctor` optionally offers to remove the legacy pre-0.1.0 `state.sqlite` backup only when all active projects and threads exist in the current database (`--fix` never deletes it automatically).
