import { describe, expect, it } from 'vitest'
import { linkify } from '../src/lib/links.js'

describe('linkify — https:// URLs in free text (§10.67)', () => {
  it('finds a lone URL', () => {
    expect(linkify('see https://example.com/x')).toEqual(['see ', { url: 'https://example.com/x' }])
  })
  it('keeps trailing sentence punctuation outside the link', () => {
    expect(linkify('https://example.com.')).toEqual([{ url: 'https://example.com' }, '.'])
    expect(linkify('(https://example.com/a)')).toEqual(['(', { url: 'https://example.com/a' }, ')'])
    expect(linkify('https://example.com, then…')).toEqual([{ url: 'https://example.com' }, ', then…'])
  })
  it('finds several URLs with text between', () => {
    expect(linkify('a https://a.co b https://b.co/c?d=e')).toEqual([
      'a ',
      { url: 'https://a.co' },
      ' b ',
      { url: 'https://b.co/c?d=e' },
    ])
  })
  it('only https:// counts — http and bare domains stay plain', () => {
    expect(linkify('http://insecure.example and example.com')).toEqual(['http://insecure.example and example.com'])
    expect(linkify('see example.com/path')).toEqual(['see example.com/path'])
  })
  it('splits mid-word too — a URL glued to text still links', () => {
    expect(linkify('track:https://example.com/t/1')).toEqual(['track:', { url: 'https://example.com/t/1' }])
  })
  it('plain text round-trips untouched', () => {
    const t = 'no links here, just words — and ⚡ emoji ⚡'
    expect(linkify(t)).toEqual([t])
  })
})
