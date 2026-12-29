# TeamLead V2 dashboard

An optional web client for [TeamLead Core](https://github.com/ronnymraz/teamlead-core). Start a team from the sidebar, review its proposed assignments, open worker threads, and check which changes have passed review.

**This is an unofficial fork based on the [T3 Code source](https://github.com/pingdotgg/t3code/tree/54edf6af83e72fefa86c2977afdd762b9075101c). It is independent of T3 Tools, Inc. and has no affiliation, endorsement, or maintenance from that company.**

## Get started

1. [Install TeamLead Core](https://github.com/ronnymraz/teamlead-core#install-once-on-this-mac) on the machine that runs your providers. You can use Core in a regular chat without this dashboard.
2. Check that your desktop app and server are compatible with this branch. Follow the [development guide](./docs/operations/00_development.md#first-checkout) to install Vite+.
3. Build the web client from this branch in a fresh directory.

```sh
git clone --branch teamlead/v2 --single-branch https://github.com/ronnymraz/t3code_teamlead.git teamlead-dashboard
cd teamlead-dashboard
vp i
cd apps/web
vp build
```

4. In the desktop app, select **View → Use Custom Frontend…** and browse to the built `apps/web/dist` folder. A custom frontend can access your conversations and run commands with your desktop permissions. Only load code you trust. See [custom frontends](./docs/user/custom-frontends.md) for compatibility and how to switch back.
5. Open a project, choose **New TeamLead**, and describe your goal after `$teamlead-v2`. Review the proposed assignments before approving them.

## Follow a team

Open **TeamLead board** to switch sessions, inspect results, or return to the lead. Pause and stop requests can take time to reach a busy provider. Check the lead and worker threads for confirmation. See the [Core guide](https://github.com/ronnymraz/teamlead-core#optional-custom-web-client) for details.

Keep project memory, board state, and backups local. Installing a new frontend leaves that data in place.

## License and attribution

The [MIT License](./LICENSE) covers the source code. The upstream [trademark policy](./TRADEMARK.md) covers branding separately. This branch publishes source for a custom frontend. It does not provide an official desktop or mobile release.
