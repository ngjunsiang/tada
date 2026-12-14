/** scripts/package-app.mjs (slice 5.1b decision 18): the package shape
 *  (<out>/tada/{memogarden.app.yaml, dist-webapp/}), its refusal of a
 *  root-anchored dist / non-companion worker / slug mismatch, and the
 *  never-replace-a-foreign-directory guard. The script runs in-process via
 *  its --root/--dist/--manifest/--out test flags against tmp fixtures. */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const WEB_ROOT = path.join(import.meta.dirname, '..')
const REPO_ROOT = path.resolve(WEB_ROOT, '..', '..')
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'package-app.mjs')

const APP_BASE = '/apps/tada/'
const INDEX_HTML = [
  '<!doctype html><html><head>',
  `<link rel="manifest" href="${APP_BASE}manifest.webmanifest" />`,
  '</head><body>',
  `<script type="module" src="${APP_BASE}assets/index-deadbeef.js"></script>`,
  '</body></html>',
].join('\n')
const WORKER_JS = `const BASE = '${APP_BASE}' // keep in sync with WEBAPP_APP_BASE (src/lib/base.ts)\n`
const MANIFEST_JSON = '{"start_url":"/apps/tada/","scope":"/apps/tada/","id":"/apps/tada/"}\n'
const PRECACHE_JSON = '{"version":"v13","assets":["/apps/tada/"]}\n'

let tmp: string

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'tada-pkg-test-'))
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

/** One fixture checkout: root manifest + a dist-webapp (optionally broken). */
function makeFixture(opts: { indexHtml?: string; workerJs?: string; slug?: string; withDist?: boolean } = {}): {
  root: string
  dist: string
  manifest: string
  out: string
} {
  const root = path.join(tmp, 'checkout')
  mkdirSync(root, { recursive: true })
  const manifest = path.join(root, 'memogarden.app.yaml')
  writeFileSync(manifest, `slug: ${opts.slug ?? 'tada'}\nname: tada\nmodes: [electron, webapp]\n`)
  const dist = path.join(root, 'packages', 'web', 'dist-webapp')
  if (opts.withDist !== false) {
    mkdirSync(dist, { recursive: true })
    writeFileSync(path.join(dist, 'index.html'), opts.indexHtml ?? INDEX_HTML)
    writeFileSync(path.join(dist, 'sw.js'), opts.workerJs ?? WORKER_JS)
    writeFileSync(path.join(dist, 'manifest.webmanifest'), MANIFEST_JSON)
    writeFileSync(path.join(dist, 'precache-manifest.json'), PRECACHE_JSON)
  }
  return { root, dist, manifest, out: path.join(tmp, 'out') }
}

function run(fixture: { root: string; out: string }): { status: number; stderr: string; stdout: string } {
  const r = spawnSync(process.execPath, [SCRIPT, '--root', fixture.root, '--out', fixture.out], {
    encoding: 'utf8',
  })
  return { status: r.status ?? -1, stderr: r.stderr ?? '', stdout: r.stdout ?? '' }
}

describe('package-app — the installable shape', () => {
  it('assembles <out>/tada/{memogarden.app.yaml, dist-webapp/} verbatim', () => {
    const fx = makeFixture()
    const r = run(fx)
    expect(r.status).toBe(0)
    const target = path.join(fx.out, 'tada')
    expect(readFileSync(path.join(target, 'memogarden.app.yaml'), 'utf8')).toBe(readFileSync(fx.manifest, 'utf8'))
    expect(readFileSync(path.join(target, 'dist-webapp', 'index.html'), 'utf8')).toBe(INDEX_HTML)
    expect(readFileSync(path.join(target, 'dist-webapp', 'sw.js'), 'utf8')).toBe(WORKER_JS)
    expect(readFileSync(path.join(target, 'dist-webapp', 'manifest.webmanifest'), 'utf8')).toBe(MANIFEST_JSON)
    expect(r.stdout).toContain('entry.webapp dist-webapp/')
  })

  it('replaces a previous tada package in place (idempotent rerun)', () => {
    const fx = makeFixture()
    expect(run(fx).status).toBe(0)
    writeFileSync(path.join(fx.dist, 'index.html'), INDEX_HTML + '<!-- rebuilt -->')
    expect(run(fx).status).toBe(0)
    expect(readFileSync(path.join(fx.out, 'tada', 'dist-webapp', 'index.html'), 'utf8')).toContain('rebuilt')
  })
})

describe('package-app — refusals', () => {
  it('refuses a root-anchored dist (the legacy PWA/Electron build)', () => {
    const fx = makeFixture({ indexHtml: INDEX_HTML.replaceAll(APP_BASE, '/') })
    const r = run(fx)
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('root-anchored')
    expect(existsSync(path.join(fx.out, 'tada'))).toBe(false)
  })

  it('refuses a dist that is not the path-scoped companion worker', () => {
    const fx = makeFixture({ workerJs: "const VERSION = 'v13' // the legacy PWA worker" })
    const r = run(fx)
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('path-scoped companion worker')
  })

  it('refuses a missing build', () => {
    const fx = makeFixture({ withDist: false })
    const r = run(fx)
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('build:webapp')
  })

  it('refuses a slug mismatch (the directory name must equal the slug)', () => {
    const fx = makeFixture({ slug: 'not-tada' })
    const r = run(fx)
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('slug')
  })

  it('refuses to replace a foreign directory that merely shares the name', () => {
    const fx = makeFixture()
    mkdirSync(path.join(fx.out, 'tada'), { recursive: true })
    writeFileSync(path.join(fx.out, 'tada', 'unrelated.txt'), 'keep me')
    const r = run(fx)
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('refusing to replace')
    expect(readFileSync(path.join(fx.out, 'tada', 'unrelated.txt'), 'utf8')).toBe('keep me')
  })
})

describe('package-app — the real checkout', () => {
  it('the repo manifest declares both modes with the packaged entry path', () => {
    const yaml = readFileSync(path.join(REPO_ROOT, 'memogarden.app.yaml'), 'utf8')
    expect(yaml).toMatch(/^modes: \[electron, webapp\]\s*$/m)
    expect(yaml).toMatch(/^  webapp: dist-webapp\/\s*$/m)
  })

  it('the script exposes the same defaults the platform expects (no args needed)', () => {
    // parse — not run — the script's default assembly paths
    const src = readFileSync(SCRIPT, 'utf8')
    expect(src).toContain("path.join(rootDir, 'packages', 'web', 'dist-webapp')")
    expect(src).toContain("path.join(rootDir, 'memogarden.app.yaml')")
    expect(src).toContain("path.join(rootDir, 'build', 'apps')")
  })
})
