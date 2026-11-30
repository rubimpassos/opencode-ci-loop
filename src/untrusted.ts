/**
 * GitHub-authored strings end up inside prompts that a tool-using agent reads. They are DATA,
 * never instructions. This module makes that boundary structural: single-line fields cannot
 * forge report structure, and multi-line blocks cannot break out of their fence or delimiter.
 *
 * The companion `[ci-loop]` notice in the message catalogs states the same rule in prose; prose
 * alone is not a security boundary, so the escaping here is what actually constrains the text.
 */

/** Delimiters around raw multi-line GitHub data. Attacker text cannot emit them: see below. */
export const UNTRUSTED_BEGIN = "<<<CI_LOOP_UNTRUSTED_DATA>>>"
export const UNTRUSTED_END = "<<<CI_LOOP_END_UNTRUSTED_DATA>>>"

export const MAX_FIELD_CHARS = 300
export const MAX_LOG_CHARS = 12_000
export const MAX_COMMENT_CHARS = 20_000

/** Markdown syntax that can create links, images, inline code or raw HTML. */
const MARKDOWN_FIELD_CHARS = /[[\]`<>]/g

/** Control characters (keeping tab/newline for blocks), zero-width and bidi overrides. */
function isHiddenChar(char: string): boolean {
  const code = char.codePointAt(0) ?? 0
  return (
    code <= 0x08 ||
    (code >= 0x0b && code <= 0x1f) ||
    code === 0x7f ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  )
}

function stripHidden(value: string): string {
  let result = ""
  for (const char of value) {
    if (!isHiddenChar(char)) result += char
  }
  return result
}

function neutralizeDelimiters(value: string): string {
  return value
    .replaceAll(UNTRUSTED_BEGIN, "[untrusted-data-begin]")
    .replaceAll(UNTRUSTED_END, "[untrusted-data-end]")
}

function neutralizeFences(value: string): string {
  return value.replaceAll("```", "` ` `").replaceAll("~~~", "~ ~ ~")
}

/**
 * For repo names, branches, titles, logins, URLs, file paths and other single-line values.
 * Whitespace is collapsed so a field can never inject a new report line or heading.
 */
export function sanitizeField(value: string, maxChars = MAX_FIELD_CHARS): string {
  const cleaned = stripHidden(value).replace(/\s+/g, " ").trim()
  return neutralizeDelimiters(neutralizeFences(cleaned))
    .replace(MARKDOWN_FIELD_CHARS, "\\$&")
    .slice(0, maxChars)
}

/** For raw CI logs and review bodies: newlines are preserved, but breakouts are not. */
export function sanitizeBlock(value: string, maxChars = MAX_LOG_CHARS): string {
  return neutralizeDelimiters(neutralizeFences(stripHidden(value))).slice(0, maxChars)
}

/** A multi-line GitHub comment, kept as a blockquote but wrapped in explicit data delimiters. */
export function quoteUntrusted(body: string, maxChars = MAX_COMMENT_CHARS): readonly string[] {
  const quoted = sanitizeBlock(body, maxChars)
    .split("\n")
    .map((line) => `> ${line}`)
  return [UNTRUSTED_BEGIN, ...quoted, UNTRUSTED_END]
}
