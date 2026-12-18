export const upstream = "T3 Code";
export const fork = "TeamLead";

// Keep the driver's scope identical to the scanner's, including new upstream files.
export const sourcePatterns = (
  "astro bat c cc cjs cmd cpp cs css go h htm html java js json jsonc jsx kt kts m md mdx mjs mm mts " +
  "nsh php plist podspec properties ps1 py rb rs sh strings swift toml ts tsx txt vue webmanifest xml yaml yml"
)
  .split(" ")
  .map((extension) => `*.${extension}`);

export const catalogPath = /^apps\/(?:desktop|web|mobile)\/src\/i18n\/translations\/[^/]+\.json$/;

const excluded = [
  /(^|\/)(?:\.repos|\.teamlead|\.agents|\.claude|\.cursor|assets|generated|\.generated|node_modules|vendor)\//i,
  /(^|\/)(?:LICENSE(?:[.-].*)?|TRADEMARK\.md|CHANGELOG[^/]*|AGENTS\.md|CLAUDE\.md|SKILL\.md|UPSTREAM\.md)$/i,
  /(^|[./_-])(?:auto-?generated|generated|gen|graphql|lock|snap)\./i,
  /(^|\/)(?:package-lock\.json|pnpm-lock\.yaml|routeTree\.gen\.ts)$/,
  /^scripts\/rebrand\/|^docs\/operations\/06_rebrand\.md$/,
  /^(?:\.github|evals|skills|infra|packaging|patches|docs\/internals)\//,
  /^(?:CONTRIBUTING|SECURITY)\.md$/,
  /^apps\/marketing\//,
  /^scripts\/generate-release-notes\.ts$/,
  // English is generated. The other locales contain hand-written translations.
  /\/i18n\/translations\/en\.json$/,
  // Instructions, tool descriptions, prompts and recorded conversations require evals.
  /^apps\/server\/(?:testkit\/fixtures|src\/(?:mcp|triage|textGeneration))\//,
  /^apps\/server\/src\/orchestration-v2\/(?:RestartBackgroundNote|pullRequestWatch|Adapters\/claudePreparedCompaction)\./,
  /^packages\/contracts\/src\/orchestrationV2\./,
  /^(?:apps\/server|packages\/provider-[^/]+)\/.*\/(?:\w*Instructions|\w*Prompts?|mcpExtensionSource)\.(?:test\.)?ts$/i,
  // These fixtures exercise external vocabulary, OAuth encoding and MCP titles.
  /^apps\/server\/src\/speech\/SpeechService\.test\.ts$/,
  /^packages\/client-runtime\/src\/authorization\/remote\.test\.ts$/,
  /^packages\/shared\/src\/(?:paletteSearch|speech|t3McpToolPresentation)\.test\.ts$/,
  // Desktop identity and installation paths must move together with keychain storage.
  /^apps\/desktop\/resources\/installer\.nsh$/,
  /^apps\/desktop\/src\/app\/DesktopAppIdentity\.test\.ts$/,
  /^apps\/desktop\/src\/app\/Desktop(?:LegacyLocalStorage|UserData)\./,
];

export function inScope(path: string, reportSvg = false) {
  return (
    ((reportSvg && path.endsWith(".svg")) ||
      sourcePatterns.some((pattern) => path.endsWith(pattern.slice(1)))) &&
    !excluded.some((rule) => rule.test(path))
  );
}

const generatedHeader =
  /@generated\b|auto[- ]?generated\b|(?:^|[\s*/<!-])(?:this file (?:is|was) )?generated(?: by| from| file|[.!])|do not edit\b/im;
export const protectedLine =
  /(?:fork of|derived from|based on|official version of) (?:the )?T3 Code\b|T3 Code(?:['’]s trademarks| contributors| team\b| version before)|It really helps T3 Code grow|Send feedback about T3 Code to the T3 team|Written by T3 Code: runs|CODEX_CLIENT_NAME =/i;

function isIdentity(path: string, line: string) {
  if (/\b(?:APP_BASE_NAME|APP_DISPLAY_NAME|APP_BUNDLE_ID|APP_PROTOCOL_SCHEMES)\s*=/.test(line))
    return true;
  if (
    path.endsWith("/McpAppFrame.browser.test.tsx") &&
    line.includes("needs a newer T3 Code server")
  )
    return true;
  if (path === "scripts/build-desktop-artifact.ts" && /"T3 Code(?: \(Nightly\))?"/.test(line))
    return true;
  if (
    path.startsWith("apps/desktop/") &&
    /Name=T3 Code|T3 Code \((?:Dev|Alpha|Beta|Nightly)\)/.test(line)
  )
    return true;
  return /\b(?:productName|appId|bundleIdentifier|bundleId|protocolScheme|scheme|uuid|userData|keychainService|safeStorageName)["']?\s*[:=]\s*["']T3 Code/.test(
    line,
  );
}

const contextString =
  /\bcontext\s*[:=]\s*\{?\s*(?:"(?:[^"\\]|\\.)*|'(?:[^'\\]|\\.)*|`(?:[^`\\]|\\.)*)$/;
const linkedProject = /github\.com\/pingdotgg\/t3code\b|\bt3\.codes\b/i;

function isUpstreamLink(before: string, after: string) {
  if (/\[[^\]]*$/.test(before) && linkedProject.test(after.match(/^[^\]]*\]\([^)]+\)/)?.[0] ?? ""))
    return true;
  if (linkedProject.test(before.match(/<a\s[^>]*>[^<]*$/)?.[0] ?? "")) return true;
  return /^\s*\(?(?:https?:\/\/)?github\.com\/pingdotgg\/t3code\b/.test(after);
}

const promptAssertion =
  /(?:## T3 Code (?:devices|browser)|T3 Code (?:interaction mode|orchestration))/;

export function transform(
  path: string,
  text: string,
  reverse = false,
  keys?: ReadonlyMap<string, string | null>,
  reportSvg = false,
) {
  const from = reverse ? fork : upstream;
  const to = reverse ? upstream : fork;
  const hits: number[] = [];
  if (
    !inScope(path, reportSvg) ||
    text.includes("\0") ||
    generatedHeader.test(text.slice(0, 1024))
  ) {
    return { text, hits };
  }
  const catalog = keys && catalogPath.test(path) ? keys : undefined;
  let protectedMessage = false;
  const lines = text.split("\n");
  let trademarks = false;
  for (const [index, line] of lines.entries()) {
    let current = line;
    if (catalog) {
      const key = /^\s*\{?\s*"([a-f0-9]{16})"\s*:/.exec(line)?.[1];
      if (key) {
        const next = catalog.get(key);
        protectedMessage = next === null;
        if (next) {
          current = line.replace(key, next);
          lines[index] = current;
        }
      }
      if (protectedMessage) continue;
    }
    if (path === "README.md" && line.startsWith("## ")) {
      trademarks = line.startsWith("## Trademarks and forks");
    }
    if (
      !line.includes(from) ||
      trademarks ||
      protectedLine.test(line) ||
      isIdentity(path, line) ||
      (line.includes("T3 Code page") &&
        (path.endsWith("/AcpAdapter.test.ts") || path.endsWith("/acp-mock-agent.ts"))) ||
      (path.includes(".test.") && promptAssertion.test(line))
    )
      continue;

    lines[index] = current.replaceAll(from, (match, offset: number) => {
      const before = line.slice(0, offset);
      const after = line.slice(offset + from.length);
      if (contextString.test(before)) return match;
      if (linkedProject.test(line) && isUpstreamLink(before, after)) return match;
      // Avoid turning identifiers like TeamLeadSettings into invalid source on reverse.
      if (reverse && (/[a-zA-Z_]$/.test(before) || /^(?!s\b)[a-zA-Z0-9_]/.test(after)))
        return match;
      // Android media directories are persistent, including the Kotlin interpolated path.
      if (/(?:Pictures|Movies|DIRECTORY_PICTURES\})\/$/.test(before)) return match;
      hits.push(index + 1);
      return to;
    });
  }
  return { text: lines.join("\n"), hits };
}
