import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as nodePath from 'node:path'

import {
  parseElectronMajor,
  satisfiesMajorRange,
  validateElectronMajor,
  readManifestElectronMajor,
} from '../src/electron-major.js'

test('parseElectronMajor: canonical versions', () => {
  assert.equal(parseElectronMajor('41.10.7'), 41)
  assert.equal(parseElectronMajor('37.2.3'), 37)
  assert.equal(parseElectronMajor('43.0.0-alpha.1'), 43)
  assert.equal(parseElectronMajor('v41.2.0'), 41)
  assert.equal(parseElectronMajor('24.18.0+build.1'), 24)
})

test('parseElectronMajor: rejects malformed versions (fail closed)', () => {
  assert.throws(() => parseElectronMajor(''))
  assert.throws(() => parseElectronMajor('abc'))
  assert.throws(() => parseElectronMajor('41.x.2'))
  assert.throws(() => parseElectronMajor('41..2'))
  assert.throws(() => parseElectronMajor('v'))
  assert.throws(() => parseElectronMajor('.41'))
  assert.throws(() => parseElectronMajor('41 10 7'))
  // @ts-expect-error runtime type guard must catch non-strings too
  assert.throws(() => parseElectronMajor(undefined))
})

test('satisfiesMajorRange: space-separated comparators (>=41 <43)', () => {
  assert.equal(satisfiesMajorRange(41, '>=41 <43'), true)
  assert.equal(satisfiesMajorRange(42, '>=41 <43'), true)
  assert.equal(satisfiesMajorRange(40, '>=41 <43'), false)
  assert.equal(satisfiesMajorRange(43, '>=41 <43'), false)
  assert.equal(satisfiesMajorRange(999, '>=41 <43'), false)
})

test('satisfiesMajorRange: closed range (>=37 <=39)', () => {
  assert.equal(satisfiesMajorRange(37, '>=37 <=39'), true)
  assert.equal(satisfiesMajorRange(38, '>=37 <=39'), true)
  assert.equal(satisfiesMajorRange(39, '>=37 <=39'), true)
  assert.equal(satisfiesMajorRange(36, '>=37 <=39'), false)
  assert.equal(satisfiesMajorRange(40, '>=37 <=39'), false)
})

test('satisfiesMajorRange: exact pins ("=41" and bare "41")', () => {
  assert.equal(satisfiesMajorRange(41, '=41'), true)
  assert.equal(satisfiesMajorRange(40, '=41'), false)
  assert.equal(satisfiesMajorRange(42, '=41'), false)
  assert.equal(satisfiesMajorRange(41, '41'), true)
  assert.equal(satisfiesMajorRange(42, '41'), false)
})

test('satisfiesMajorRange: caret (^41 = >=41 <42)', () => {
  assert.equal(satisfiesMajorRange(41, '^41'), true)
  assert.equal(satisfiesMajorRange(40, '^41'), false)
  assert.equal(satisfiesMajorRange(42, '^41'), false)
})

test('satisfiesMajorRange: strict comparators (> / <)', () => {
  assert.equal(satisfiesMajorRange(41, '>40 <42'), true)
  assert.equal(satisfiesMajorRange(40, '>40 <42'), false)
  assert.equal(satisfiesMajorRange(42, '>40 <42'), false)
})

test('satisfiesMajorRange: malformed ranges throw loudly (fail closed)', () => {
  assert.throws(() => satisfiesMajorRange(41, ''))
  assert.throws(() => satisfiesMajorRange(41, '   '))
  assert.throws(() => satisfiesMajorRange(41, '>=abc'))
  assert.throws(() => satisfiesMajorRange(41, '><41'))
  assert.throws(() => satisfiesMajorRange(41, '!=41'))
  assert.throws(() => satisfiesMajorRange(41, '~41'))
  assert.throws(() => satisfiesMajorRange(41, '>= 41'))
  assert.throws(() => satisfiesMajorRange(41, 'forty-one'))
  assert.throws(() => satisfiesMajorRange(Number.NaN, '>=41'))
})

test('validateElectronMajor: accepts an in-range running major', () => {
  const verdict = validateElectronMajor('41.10.7', '>=41 <43')
  assert.deepEqual(verdict, { ok: true, runningMajor: 41, range: '>=41 <43' })
})

test('validateElectronMajor: refuses out-of-range majors with package-manager guidance', () => {
  for (const version of ['40.2.1', '43.0.0', '39.9.9']) {
    const verdict = validateElectronMajor(version, '>=41 <43')
    assert.equal(verdict.ok, false)
    assert.ok(verdict.ok === false && verdict.runningMajor !== null)
    assert.match(verdict.ok === false ? verdict.message : '', /package manager/)
    assert.match(verdict.ok === false ? verdict.message : '', /pacman/)
    assert.match(verdict.ok === false ? verdict.message : '', /Flatpak|BaseApp/)
  }
})

test('validateElectronMajor: refuses a missing/unparseable running version', () => {
  for (const version of [undefined, '', '   ', 'not-a-version']) {
    const verdict = validateElectronMajor(version, '>=41 <43')
    assert.equal(verdict.ok, false)
    assert.ok(verdict.ok === false && verdict.runningMajor === null, `${String(version)} → runningMajor null`)
    assert.match(verdict.ok === false ? verdict.message : '', /package manager/)
  }
})

test('validateElectronMajor: malformed RANGE throws (fail closed), never ok', () => {
  assert.throws(() => validateElectronMajor('41.10.7', 'gibberish'))
  assert.throws(() => validateElectronMajor('41.10.7', ''))
})

test('readManifestElectronMajor: reads the worktree memogarden.app.yaml', async () => {
  const manifest = nodePath.resolve(import.meta.dirname, '../../../memogarden.app.yaml')
  const info = await readManifestElectronMajor(manifest)
  assert.equal(info.slug, 'tada')
  assert.equal(info.electronMajor, '>=41 <43')
  assert.equal(info.localOrigin, 'app://tada')
})

test('readManifestElectronMajor: missing electron_major throws', async () => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), 'shell-template-manifest-'))
  try {
    const manifestPath = nodePath.join(dir, 'memogarden.app.yaml')
    await writeFile(manifestPath, 'slug: probe\nmodes: [electron]\n', 'utf8')
    await assert.rejects(
      () => readManifestElectronMajor(manifestPath),
      /electron_major/,
    )
    await writeFile(manifestPath, 'electron_major: ">=41 <43"\n', 'utf8')
    await assert.rejects(() => readManifestElectronMajor(manifestPath), /slug/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('readManifestElectronMajor: ignores nested/comment lines, strips quotes', async () => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), 'shell-template-manifest-'))
  try {
    const manifestPath = nodePath.join(dir, 'memogarden.app.yaml')
    await writeFile(
      manifestPath,
      [
        '# top comment',
        "slug: 'probe-app'",
        'name: Probe',
        'entry:',
        '  electron: dist-electron/main.js   # nested — must be ignored',
        'electron_major: ">=37 <=39"   # trailing comment on unquoted value',
      ].join('\n'),
      'utf8',
    )
    const info = await readManifestElectronMajor(manifestPath)
    assert.equal(info.slug, 'probe-app')
    assert.equal(info.electronMajor, '>=37 <=39')
    assert.equal(info.localOrigin, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
