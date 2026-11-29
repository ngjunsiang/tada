/** URL detection for the detail card (§10.67): only `https://` counts (user
 *  decision 2026-11-29) — a bare domain or `http://` stays plain text. Trailing
 *  sentence punctuation stays outside the link so a link at the end of a line
 *  doesn't swallow the period. */
const URL_RE = /https:\/\/[^\s]+/g

export interface UrlPart {
  url: string
}

/** Split text into plain strings and URL parts — render with <LinkText>. */
export function linkify(text: string): Array<string | UrlPart> {
  const raw: Array<string | UrlPart> = []
  let last = 0
  for (const m of text.matchAll(URL_RE)) {
    const full = m[0]
    const url = full.replace(/[.,;:!?)]+$/, '')
    const trail = full.slice(url.length)
    if (m.index > last) raw.push(text.slice(last, m.index))
    raw.push({ url })
    if (trail) raw.push(trail)
    last = m.index + full.length
  }
  if (last < text.length) raw.push(text.slice(last))
  // a URL's trimmed-off punctuation sits next to the tail text — merge the
  // string runs so callers see canonical parts
  return raw.reduce<Array<string | UrlPart>>((acc, p) => {
    if (typeof p === 'string' && typeof acc[acc.length - 1] === 'string') acc[acc.length - 1] += p
    else acc.push(p)
    return acc
  }, [])
}
