/**
 * Zero-tada-import enforcement (slice plan §3 Slice B gate): the appkit
 * import graph must contain NO `@tada/*` references and must not reach
 * into sibling packages (`packages/core`, `packages/adapters`,
 * `packages/web`, `packages/electron*`), the `electron` runtime module,
 * or ANY external npm dependency — the package must be extractable to
 * the `memogarden-appkit` sibling repo UNCHANGED (spec §5.1; slice plan
 * §2 repo-home proposal; zero-external-runtime-deps contract).
 *
 * The audit is a static import-graph scan: every `import … from '…'`,
 * `export … from '…'`, `import('…')`, and `require('…')` specifier in
 * every `.ts` file under `packages/appkit` (src + test) must be either a
 * `node:` built-in or a relative path INSIDE the package. This test file
 * exempts itself from the raw-specifier scan (it necessarily names the
 * forbidden tokens); a canary at the bottom proves the scanner catches
 * violations.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { promises as fsp } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const srcDir = path.join(pkgDir, 'src')

async function listTsFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  const entries = await fsp.readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await listTsFiles(full)))
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full)
    }
  }
  return out.sort()
}

/** All statically written module specifiers in a TS source string. */
function extractSpecifiers(text: string): string[] {
  const specs: string[] = []
  const patterns = [
    /(?:^|[\s;}])from\s*['"]([^'"]+)['"]/g, // import … from 'x' / export … from 'x'
    /(?:^|[\s;}])import\s*['"]([^'"]+)['"]/g, // bare side-effect import 'x'
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g, // dynamic import('x')
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g, // require('x')
  ]
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      specs.push(match[1])
    }
  }
  return specs
}

const FORBIDDEN_SPEC_PATTERNS: Array<{ pattern: RegExp; why: string }> = [
  { pattern: /^@tada\//, why: 'any @tada/* package' },
  { pattern: /^electron$/, why: "the 'electron' runtime module (safeStorage is injected, never imported)" },
  { pattern: /^\.\.\/core/, why: 'packages/core via ../core' },
  { pattern: /^\.\.\/adapters/, why: 'packages/adapters via ../adapters' },
  { pattern: /^\.\.\/web/, why: 'packages/web via ../web' },
  { pattern: /^\.\.\/electron/, why: 'packages/electron via ../electron' },
  { pattern: /(^|\/)packages\/(core|adapters|web|electron)(\/|$)/, why: 'sibling package by path' },
]

test('isolation: every appkit import is node: built-in or package-relative — zero @tada/*, zero external deps', async () => {
  const files = [
    ...(await listTsFiles(srcDir)),
    ...(await listTsFiles(path.join(pkgDir, 'test'))),
  ]
  // 12 src modules + 5 test files currently in the package
  assert.ok(files.length >= 15, `walked the whole package (${files.length} .ts files)`)

  const violations: string[] = []
  for (const file of files) {
    const rel = path.relative(pkgDir, file)
    if (rel === path.join('test', 'isolation.test.ts')) continue // self-exempt
    const text = await fsp.readFile(file, 'utf8')
    for (const spec of extractSpecifiers(text)) {
      for (const { pattern, why } of FORBIDDEN_SPEC_PATTERNS) {
        if (pattern.test(spec)) {
          violations.push(`${rel}: imports ${why} ('${spec}')`)
        }
      }
      const builtIn = spec.startsWith('node:')
      const relative =
        spec.startsWith('./') || spec.startsWith('../')
          ? !spec.startsWith('../../') // '../..' would escape packages/appkit
          : false
      if (!builtIn && !relative) {
        violations.push(`${rel}: non node:/package-relative import '${spec}'`)
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `appkit must be extractable unchanged — forbidden imports found:\n${violations.join('\n')}`,
  )
})

test('isolation: src tree never escapes packages/appkit via relative paths', async () => {
  for (const file of await listTsFiles(srcDir)) {
    const text = await fsp.readFile(file, 'utf8')
    for (const spec of extractSpecifiers(text)) {
      if (spec.startsWith('../')) {
        assert.ok(
          !spec.startsWith('../../'),
          `${path.relative(pkgDir, file)}: '${spec}' escapes the package`,
        )
      }
    }
  }
})

test('isolation: the scanner itself catches a planted violation (canary)', () => {
  const planted = [
    "import { x } from '@tada/core'",
    "import { y } from '../adapters/src/serve.js'",
    "import * as electron from 'electron'",
    "import { z } from 'luxon'",
    "const r = require('./ok.js')",
    "await import('node:fs/promises')",
    "import './relative.js'",
  ].join('\n')
  const specs = extractSpecifiers(planted)
  // pattern order: from-imports first, then bare imports, dynamic import(), require()
  assert.deepEqual(specs, [
    '@tada/core',
    '../adapters/src/serve.js',
    'electron',
    'luxon',
    './relative.js',
    'node:fs/promises',
    './ok.js',
  ])
  const caught = specs.filter((spec) =>
    FORBIDDEN_SPEC_PATTERNS.some(({ pattern }) => pattern.test(spec)) ||
    !(spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../')),
  )
  assert.deepEqual(caught.sort(), ['@tada/core', '../adapters/src/serve.js', 'electron', 'luxon'].sort())
})
