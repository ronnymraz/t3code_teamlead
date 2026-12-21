# FAQ

## Is T3 Code a harness?

No. A harness turns an LLM into an agent (tools, execution loop, and results)—like Claude Code's Agent SDK or Codex App Server. T3 Code drives those harnesses through one fast interface; it does not work without at least one installed agent.

Bring your own: Claude Code, Codex, Grok Build, OpenCode, Google Antigravity, Kiro, Pi, Muse Code, fx, or any [ACP agent](./providers-acp.md). See [Provider setup](./install.md#providers). (Longer read: [What is a harness?](https://t3.gg/blog/post/what-is-a-harness))

## Why use T3 Code instead of Claude Code or the Codex app?

- **Bring your own subscription**: Use Claude, Codex, and every other agent you already have installed in one place.
- **Remote-first**: Pair devices with a host on your LAN or Tailscale network.
- **Native mobile app**: Approve steps, review PRs, and steer threads from iOS and Android.
- **Open source (MIT)**: Fork the source code under your own branding if you ever want something different.

## Can I use T3 Code with my Claude Code subscription?

Yes.

## How much does T3 Code cost?

TeamLead is free to use. Your model or agent provider may charge subscription or usage fees.

## Can I fork or redistribute T3 Code?

Yes. The [MIT License](https://github.com/ronnymraz/t3code_teamlead/blob/main/LICENSE) covers the source code only. Public forks must use their own branding and clearly state that they are unofficial and independent of T3 Tools, Inc. See [TRADEMARK.md](https://github.com/ronnymraz/t3code_teamlead/blob/main/TRADEMARK.md).

## Why is my Claude 5-hour limit draining so fast?

Since v0.1.7, Claude in T3 Code drains your 5-hour limit at the same rate as Claude Code directly (an earlier Anthropic Agent SDK discrepancy has been resolved). If you still see it, [update T3 Code](./updating.md) on the machine running your agents.

## How do I use T3 Code remotely?

Enable network access on the host and pair your other device over your LAN or Tailscale network. See [Remote access](./remote-access.md).

## How do I use T3 Code on my phone?

Open a one-time pairing link in your phone’s browser or a [TeamLead mobile build](./install.md#mobile-app). Your computer runs the agents and must stay on. See [Remote access](./remote-access.md).

## Will I get banned for using my subscription?

No. T3 Code stays within the TOS of Claude Code, Codex, Google Antigravity, Grok Build, and official ACP bindings.

## Can I add a bunch of accounts for one provider?

T3 Code does not rotate accounts to work around limits. For [new TeamLead workers](./teamlead.md#worker-accounts), you can explicitly allow separate local subscriptions you have permission to use. Follow your provider’s terms and your organization’s project access rules. Adding a separate work/personal account is supported ([Codex](./providers-codex.md#use-multiple-accounts), [Claude](./providers-claude.md#multiple-accounts-and-presets)). For larger pools managed externally (e.g. via [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)), T3 Code can display pooled limits under Usage ([Connect a hub](./usage.md#connect-a-cliproxyapi-hub)).

## Can I use an API key or OpenRouter instead of a subscription?

Yes. Add another provider instance in **Settings → Providers** with its own environment variables and endpoint (your subscription setup stays untouched). See [OpenRouter for Claude](./providers-claude.md#openrouter-and-local-routers) and [Providers](./install.md#providers).

## Does T3 Code support local models?

No. T3 Code focuses on frontier coding agents.

## Does my code go to T3 servers?

Code and prompts go from your host to your chosen provider. Direct pairing connects your devices to your host over your own network.

TeamLead ships with product analytics and relay tracing off. See [Product usage data](./telemetry.md).

## Worktrees are eating my disk. How do I clean them up?

Enable automatic cleanup or run **Delete now** in **Settings → Worktrees → Cleanup**. See [Storage cleanup](./project-settings.md#storage-cleanup).

## Is there voice input?

Yes—on-device speech on iOS, Android, and macOS 26+ desktop, or via a paired environment on web/desktop/mobile. See [Voice input](./voice-input.md).

## Does it work on Windows, Mac, and Linux?

Yes, all three (desktop app and CLI). Note: there is no standalone `teamlead-app` binary for Intel Macs (use the desktop app there), and Windows users can also run agents inside WSL. See [Install](./install.md).

## Why is my provider not showing up?

Usually the provider CLI is not installed, not signed in, or not on the `PATH` of the **server machine** (especially with version managers). Authenticate on the server machine first (e.g. `codex login` or `claude auth login`) and set **Binary path** in **Settings → Providers** if needed.
