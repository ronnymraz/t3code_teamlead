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
  /^scripts\/rebrand\/|^docs\/operations\/rebrand\.md$/,
  /^(?:\.github|evals|skills|infra|packaging|patches|docs\/internals)\//,
  /^(?:CONTRIBUTING|SECURITY)\.md$/,
  /^apps\/marketing\/src\/(?:lib\/tweets\.ts|pages\/(?:legal|privacy-policy|security-policy|terms-of-service)\.astro|pages\/llms\.txt\.ts)$/,
  // English is generated. The other locales contain hand-written translations.
  /\/i18n\/translations\/en\.json$/,
  // Instructions, tool descriptions, prompts and recorded conversations require evals.
  /^apps\/server\/(?:testkit\/fixtures|src\/(?:mcp|triage|textGeneration))\//,
  /^apps\/server\/src\/orchestration-v2\/(?:RestartBackgroundNote|pullRequestWatch|Adapters\/claudePreparedCompaction)\./,
  /^packages\/contracts\/src\/orchestrationV2\./,
  /^(?:apps\/server|packages\/provider-[^/]+)\/.*\/(?:\w*Instructions|\w*Prompts?|mcpExtensionSource)\.(?:test\.)?ts$/i,
  // Legacy profile discovery must still find installations under their original names.
  /^apps\/desktop\/src\/app\/Desktop(?:LegacyLocalStorage|UserData)\./,
];

export function inScope(path: string) {
  return (
    sourcePatterns.some((pattern) => path.endsWith(pattern.slice(1))) &&
    !excluded.some((rule) => rule.test(path))
  );
}

const generatedHeader =
  /@generated\b|auto[- ]?generated\b|(?:^|[\s*/<!-])(?:this file (?:is|was) )?generated(?: by| from| file|[.!])|do not edit\b/im;
export const protectedLine =
  /copyright|trademark|T3 Tools, Inc|\bupstream\b|\bfork (?:of|based on)|derived from|based on (?:the )?T3 Code|official version of|T3 Code team\b|It really helps T3 Code grow|T3 Code version before|\bstarsLabel:|legacyPathExists|Written by T3 Code: runs|CODEX_CLIENT_NAME =/i;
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
) {
  const from = reverse ? fork : upstream;
  const to = reverse ? upstream : fork;
  const hits: number[] = [];
  if (!inScope(path) || text.includes("\0") || generatedHeader.test(text.slice(0, 1024))) {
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
      (linkedProject.test(line) &&
        (path.startsWith("apps/marketing/") || line.includes("T3 Code page"))) ||
      (path.includes(".test.") && promptAssertion.test(line))
    )
      continue;

    lines[index] = current.replaceAll(from, (match, offset: number) => {
      const before = line.slice(0, offset);
      const after = line.slice(offset + from.length);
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
