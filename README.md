<p align="center">
  <a href="https://github.com/ronnymraz/t3code_teamlead">
    <img src="./assets/prod/teamlead-web-icon-192x192.png" width="80" height="80" alt="TeamLead logo" />
  </a>
</p>

<h1 align="center">TeamLead</h1>

**TeamLead is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code).** T3 Tools, Inc. does not sponsor, endorse, or maintain TeamLead and has no affiliation with it.

<p align="center">
  <a href="https://github.com/ronnymraz/t3code_teamlead/releases"><strong>Releases</strong></a> ·
  <a href="./docs/user/install.md">Installation</a> ·
  <a href="./docs/README.md">Docs</a>
</p>

<p align="center">
  <a href="https://github.com/ronnymraz/t3code_teamlead">
    <img src="./.github/readme/hero.webp" width="100%" alt="TeamLead on desktop with a finished Claude thread, next to the phone app asking to approve a command from Codex" />
  </a>
</p>

TeamLead runs the coding agents on your machine and gives them one fast interface. Start a thread at your desk, then approve the next step from your phone.

It works with Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent. If an agent is set up on your computer, TeamLead can control it.

## What you get

- **Your subscriptions.** TeamLead does not resell tokens. It drives the agents you are already signed in to.
- **Every agent in one place.** Change models in the middle of a thread. Let Claude hand a task to Codex.
- **Desktop, web, and phone.** One server, and every client shows the same threads. Mobile clients are available in source form.
- **Remote ready.** Run agents on any machine. [Connect over your local network or Tailscale](./docs/user/remote-access.md).
- **Git built in.** Each thread can work in its own worktree. Review the diff, then commit, push, and open a pull request with one button.
- **Fast.** Performance is a feature here. We measure it, and we treat a dropped frame as a bug.
- **Open.** Source code is MIT licensed. If you don't like something, fork it under your own branding (see [Trademarks and forks](#trademarks-and-forks)).

## Install

Follow the [development runbook](./docs/operations/00_development.md#first-checkout) to run TeamLead from source. Packaged builds will appear on the [TeamLead releases page](https://github.com/ronnymraz/t3code_teamlead/releases).

For a phone or a second computer, use [direct pairing](./docs/user/remote-access.md) on your LAN or Tailscale network.

### Sign in to an agent

TeamLead needs one agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`.

[Provider setup](./docs/user/install.md#providers) has the steps for each agent.

## What does TeamLead cost?

TeamLead is open source. You use your own provider accounts and pay any subscription or usage fees directly to those providers.

## Documentation

- [Install and first run](./docs/user/install.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the full list.

## Contributing

- Report TeamLead issues in [this repository](https://github.com/ronnymraz/t3code_teamlead/issues).
- Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout). The [architecture overview](./docs/internals/01_architecture.md) explains how it works.

## License

The source code in this repository is licensed under the [MIT License](./LICENSE).

## Trademarks and forks

The MIT license covers the source code only. T3 Tools, Inc. retains its rights to the T3 Code name, wordmark, logos, icons, and trade dress. Public forks and redistributed builds must use their own branding and clearly state their unofficial status. See [TRADEMARK.md](./TRADEMARK.md).
