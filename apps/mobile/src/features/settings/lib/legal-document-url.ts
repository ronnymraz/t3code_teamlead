const repository = "https://github.com/ronnymraz/t3code_teamlead/blob/main";
export const LEGAL_URL = `${repository}/LEGAL.md`;
const ALLOWED_LEGAL_DOCUMENT_URLS = [
  LEGAL_URL,
  `${repository}/LICENSE`,
  `${repository}/TRADEMARK.md`,
  `${repository}/SECURITY.md`,
  `${repository}/docs/user/telemetry.md`,
];

function webDocumentIdentity(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;

    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    return `${url.origin}${pathname}`;
  } catch {
    return null;
  }
}

const ALLOWED_LEGAL_DOCUMENT_IDENTITIES = new Set(
  ALLOWED_LEGAL_DOCUMENT_URLS.map(webDocumentIdentity).filter(
    (value): value is string => value !== null,
  ),
);

export function isLegalDocumentUrl(value: string): boolean {
  const identity = webDocumentIdentity(value);
  return identity !== null && ALLOWED_LEGAL_DOCUMENT_IDENTITIES.has(identity);
}
