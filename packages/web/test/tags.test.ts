import { describe, expect, it } from 'vitest'
import { parseTagTokens } from '../src/lib/tags.js'

describe('parseTagTokens', () => {
  it('passes a plain title through untouched', () => {
    expect(parseTagTokens('milk')).toEqual({ title: 'milk', tags: [] })
  })

  it('strips trailing #tags and collects them', () => {
    expect(parseTagTokens('penknife blade #buy')).toEqual({ title: 'penknife blade', tags: ['buy'] })
  })

  it('parses several tags, dedupes, and trims the title', () => {
    expect(parseTagTokens('  prep #buy #errand #buy  ')).toEqual({ title: 'prep', tags: ['buy', 'errand'] })
  })

  it('parses a leading #tag', () => {
    expect(parseTagTokens('#buy milk')).toEqual({ title: 'milk', tags: ['buy'] })
  })

  it('ignores mid-word hashes', () => {
    expect(parseTagTokens('c#notes')).toEqual({ title: 'c#notes', tags: [] })
  })

  it('keeps case as typed', () => {
    expect(parseTagTokens('agenda #SG-Holiday')).toEqual({ title: 'agenda', tags: ['SG-Holiday'] })
  })

  it('a tags-only input leaves an empty title (caller disables submit)', () => {
    expect(parseTagTokens('#buy')).toEqual({ title: '', tags: ['buy'] })
  })

  it('a bare # is not a tag', () => {
    expect(parseTagTokens('score # to settle')).toEqual({ title: 'score # to settle', tags: [] })
  })
})
