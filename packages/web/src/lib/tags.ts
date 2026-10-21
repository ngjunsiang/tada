/** Split inline "#tag" tokens off a title: "milk #buy #errand" →
 *  { title: "milk", tags: ["buy", "errand"] }. A # counts only at a word
 *  boundary (string start or after whitespace), so "c#notes" stays a title.
 *  Tags keep the case as typed; duplicates collapse. */
export function parseTagTokens(input: string): { title: string; tags: string[] } {
  const seen = new Set<string>()
  const title = input.replace(/(^|\s)#([^\s#]+)/g, (_match, lead: string, tag: string) => {
    seen.add(tag)
    return lead
  })
  return { title: title.trim(), tags: [...seen] }
}

/** Picker suggestions from the store's tag→count scan (§10.34): not already on
 *  the item, case-insensitive substring of the query — exact then prefix then
 *  substring, most-used first, alphabetical as tiebreak — capped. Case is kept
 *  as stored. Enter adds the highlighted pick, so the ranking has to put the
 *  tag the user most likely means on top. */
export function suggestTags(counts: Record<string, number>, onItem: string[], query: string, limit = 8): string[] {
  const taken = new Set(onItem)
  const q = query.toLowerCase()
  const rank = (t: string) => (t.toLowerCase() === q ? 0 : t.toLowerCase().startsWith(q) ? 1 : 2)
  return Object.keys(counts)
    .filter((t) => !taken.has(t) && (q === '' || t.toLowerCase().includes(q)))
    .sort((a, b) => rank(a) - rank(b) || (counts[b] ?? 0) - (counts[a] ?? 0) || a.localeCompare(b))
    .slice(0, limit)
}
