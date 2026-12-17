const { appendFileSync, readFileSync } = require("node:fs");
const { parseEnv } = require("node:util");

// EAS skips dotenv for some commands. Fingerprinting and building must see the same public config.
const env = parseEnv(readFileSync(".env.local", "utf8"));
if (process.argv[2] === "android" && !env.TEAMLEAD_APP_ANDROID_GOOGLE_SERVICES_FILE) {
  throw new Error("TEAMLEAD_APP_ANDROID_GOOGLE_SERVICES_FILE is missing from the EAS environment");
}
for (const key of [
  "TEAMLEAD_APP_ANDROID_GOOGLE_SERVICES_FILE",
  "TEAMLEAD_APP_CLERK_PUBLISHABLE_KEY",
  "TEAMLEAD_APP_CLERK_JWT_TEMPLATE",
  "TEAMLEAD_APP_RELAY_URL",
  "TEAMLEAD_APP_MOBILE_OTLP_TRACES_URL",
  "TEAMLEAD_APP_MOBILE_OTLP_TRACES_DATASET",
  "TEAMLEAD_APP_MOBILE_OTLP_TRACES_TOKEN",
]) {
  const value = env[key];
  if (!value) continue;
  if (/[\r\n]/.test(value)) throw new Error(`${key} must be a single line`);
  appendFileSync(process.env.GITHUB_ENV, `${key}=${value}\n`);
}
