/**
 * Admission rules for git remotes. A remote URL is attacker-influenced (git config in a cloned
 * repo, or a push command suggested to the agent) and later becomes a `gh -R` / `gh --hostname`
 * argument, so only plain HTTPS GitHub-style remotes and `git@host:owner/repo` SCP remotes get
 * through. No credentials, plaintext external HTTP, userinfo, or odd host/slug characters.
 */

const SAFE_HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i
const SAFE_SEGMENT = /^[a-z0-9][a-z0-9._-]*$/i
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"])

export function isSafeRemoteHost(hostname: string): boolean {
  return hostname.length > 0 && hostname.length <= 253 && SAFE_HOST.test(hostname) && !hostname.includes("..")
}

/** GitHub-style `owner/repo`, after stripping a trailing `.git`. */
export function isSafeRemoteSlug(slug: string): boolean {
  const segments = slug.split("/")
  return segments.length === 2 && segments.every((segment) => SAFE_SEGMENT.test(segment))
}

export function normalizeRemoteSlug(rawPath: string): string {
  return rawPath
    .replace(/^\/+/, "")
    .replace(/\.git\/?$/, "")
    .replace(/\/$/, "")
}

/** True when a parsed URL is safe to hand to `gh` and `git ls-remote`. */
export function isSafeRemoteUrl(url: URL): boolean {
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return false
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
    return false
  }
  return isSafeRemoteHost(url.hostname) && isSafeRemoteSlug(normalizeRemoteSlug(url.pathname))
}
