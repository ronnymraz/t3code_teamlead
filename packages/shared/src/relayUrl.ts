export function isUpstreamServiceHost(hostname: string): boolean {
  return /(^|\.)t3\.codes\.?$/i.test(hostname);
}

function normalizeServiceOrigin(value: string, service: "relay" | "hosted"): string | null {
  try {
    const url = new URL(value.trim());
    const isLoopbackHttp =
      service === "hosted" &&
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]");
    if (
      (url.protocol !== "https:" && !isLoopbackHttp) ||
      isUpstreamServiceHost(url.hostname) ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.search.length > 0 ||
      url.hash.length > 0 ||
      (service === "hosted" ? url.pathname !== "/" : !/^\/+$/u.test(url.pathname))
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function normalizeSecureRelayUrl(value: string): string | null {
  return normalizeServiceOrigin(value, "relay");
}

export function normalizeHostedAppUrl(value: string): string | null {
  return normalizeServiceOrigin(value, "hosted");
}

export function isSecureRelayUrl(value: string): boolean {
  return normalizeSecureRelayUrl(value) !== null;
}
