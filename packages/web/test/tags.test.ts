import { describe, expect, it } from 'vitest'
import { parseTagTokens, suggestTags } from '../src/lib/tags.js'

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

describe('suggestTags (§10.34 picker)', () => {
  const counts = { buy: 3, errand: 5, home: 1, Ops: 2, 'bank-run': 4 }

  it('empty query offers the most-used tags', () => {
    expect(suggestTags(counts, [], '')).toEqual(['errand', 'bank-run', 'buy', 'Ops', 'home'])
  })

  it('filters case-insensitively on a substring, keeps stored case', () => {
    expect(suggestTags(counts, [], 'ER')).toEqual(['errand'])
    expect(suggestTags(counts, [], 'bank')).toEqual(['bank-run'])
  })

  it('excludes tags already on the item', () => {
    expect(suggestTags(counts, ['errand'], '')).toEqual(['bank-run', 'buy', 'Ops', 'home'])
  })

  it('exact match ranks above prefix, prefix above substring; count breaks ties', () => {
    const c = { op: 9, ops: 5, 'ops-2026': 7 }
    expect(suggestTags(c, [], 'op')).toEqual(['op', 'ops-2026', 'ops'])
  })

  it('caps the list', () => {
    const c: Record<string, number> = {}
    for (let i = 0; i < 20; i++) c[`t${i}`] = 20 - i
    expect(suggestTags(c, [], '')).toEqual(['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7'])
  })
})
