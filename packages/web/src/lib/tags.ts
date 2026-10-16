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
