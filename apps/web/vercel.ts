import { matchers, routes, type Transform, type VercelConfig } from "@vercel/config/v1";

const routerUrl = process.env.TEAMLEAD_APP_WEB_ROUTER_URL;
const ROUTER_HOST = routerUrl ? new URL(routerUrl).hostname : undefined;
const HOSTED_WEB_CHANNEL_COOKIE = "t3code_web_channel";
const latestDomain = process.env.TEAMLEAD_APP_WEB_LATEST_DOMAIN;
const nightlyDomain = process.env.TEAMLEAD_APP_WEB_NIGHTLY_DOMAIN;
const CLEAN_CHANNEL_QUERY_TRANSFORMS = [
  {
    type: "request.query",
    op: "delete",
    target: { key: "channel" },
  },
] satisfies Transform[];

function channelCookie(channel: "latest" | "nightly"): string {
  return [
    `${HOSTED_WEB_CHANNEL_COOKIE}=${channel}`,
    "Path=/",
    "Max-Age=31536000",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
  ].join("; ");
}

export const config: VercelConfig = {
  buildCommand:
    'vp run --filter @t3tools/web build && node ../../scripts/apply-web-brand-assets.ts --channel "${VITE_HOSTED_APP_CHANNEL:-latest}"',
  git: {
    deploymentEnabled: false,
  },
  // Vercel's cached node_modules is linked to the workspace's .pnpm-store.
  installCommand:
    "npm install -g vite-plus && vp exec -w -- env pnpm_config_store_dir=.pnpm-store vp install --ignore-scripts --filter '@t3tools/scripts...' --filter '@t3tools/web...'",
  routes:
    ROUTER_HOST && latestDomain && nightlyDomain
      ? [
          {
            src: "/__t3code/channel",
            has: [matchers.query("channel", "nightly")],
            transforms: CLEAN_CHANNEL_QUERY_TRANSFORMS,
            headers: {
              Location: "/",
              "Set-Cookie": channelCookie("nightly"),
            },
            status: 302,
          },
          {
            src: "/__t3code/channel",
            transforms: CLEAN_CHANNEL_QUERY_TRANSFORMS,
            headers: {
              Location: "/",
              "Set-Cookie": channelCookie("latest"),
            },
            status: 302,
          },
          {
            src: "/(.*)",
            has: [
              matchers.host(ROUTER_HOST),
              matchers.cookie(HOSTED_WEB_CHANNEL_COOKIE, "nightly"),
            ],
            dest: `https://${nightlyDomain}/$1`,
          },
          {
            src: "/(.*)",
            has: [matchers.host(ROUTER_HOST)],
            dest: `https://${latestDomain}/$1`,
          },
        ]
      : [],
  rewrites: [
    // Apple fetches it without an extension; the .json file is served as application/json.
    routes.rewrite(
      "/.well-known/apple-app-site-association",
      "/.well-known/apple-app-site-association.json",
    ),
    routes.rewrite("/(.*)", "/index.html"),
  ],
};
