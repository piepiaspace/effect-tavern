// The page's fetch (host.ts) passes this option to Go.
export const bypass = (url: URL, _exceptions: string): boolean => {
  const host = url.hostname.replace(/^\[|\]$/g, "")
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127(\.\d+){3}$/.test(host)
}

export const outbound = (input: RequestInfo | URL, init?: RequestInit, proxy?: string | false) =>
  globalThis.fetch(input, { ...init, proxy: proxy === "system" ? undefined : proxy } as RequestInit)
