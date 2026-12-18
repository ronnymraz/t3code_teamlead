# Install T3 Code

T3 Code runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install T3 Code on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch T3 Code first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Command line

Follow the [development runbook](https://github.com/ronnymraz/t3code_teamlead/blob/main/docs/operations/00_development.md#first-checkout) to run TeamLead from source. With the TeamLead CLI installed, run `teamlead-app` on the host to start the server and open its web app.

### Intel Macs

There is no standalone Intel Mac CLI archive. Follow the development runbook above to run the server from source.

## Desktop app

Check [TeamLead releases](https://github.com/ronnymraz/t3code_teamlead/releases) for packaged builds. If your platform has no release yet, use the development runbook above.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). T3 Code manages its own server runtime inside WSL automatically.

## Mobile app

TeamLead has no store listing yet. Open the host’s one-time pairing link in your phone’s browser or use a TeamLead mobile build. Keep the host awake and connected to the same LAN or Tailscale network. See [Remote access](./remote-access.md).

## Providers

Open **Settings → Providers** (web or desktop), select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**.

| Provider         | Install and authenticate                                                                                                                | Guide                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**        | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**       | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Grok Build**   | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./providers-grok.md)         |
| **Antigravity**  | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./providers-opencode.md)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)               |
| **Pi**           | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                   |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                                             | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during T3 Code's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
TEAMLEAD_APP_CODEX_PROBE_TIMEOUT_MS=60000 TEAMLEAD_APP_CLAUDE_PROBE_TIMEOUT_MS=60000 teamlead-app serve
```

| Provider     | Environment variable                         |
| ------------ | -------------------------------------------- |
| Codex        | `TEAMLEAD_APP_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `TEAMLEAD_APP_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `TEAMLEAD_APP_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `TEAMLEAD_APP_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `TEAMLEAD_APP_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `TEAMLEAD_APP_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `TEAMLEAD_APP_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `TEAMLEAD_APP_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `TEAMLEAD_APP_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `TEAMLEAD_APP_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how T3 Code works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating T3 Code](./updating.md): keep apps, servers, and providers up to date.
