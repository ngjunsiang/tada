#!/usr/bin/env node
/** Assemble an installable MemoGarden app package for tada (client-platform
 *  spec §4.1): one directory per app under the platform's apps root —
 *
 *      <out>/tada/memogarden.app.yaml   the repo-root manifest, verbatim
 *      <out>/tada/dist-webapp/          the built companion web bundle
 *                                       (packages/web/dist-webapp)
 *
 *  Install = point MEMOGARDEN_APPS_DIR (or TOML `[platform] apps_dir`) at
 *  `<out>`, or copy `<out>/tada` into an existing apps root. The platform
 *  then serves entry.webapp (dist-webapp/) at /apps/tada/ (spec §11.2). The
 *  slug must equal the directory name; the platform validates the rest when
 *  it loads the app.
 *
 *  Usage:
 *    npm run package:app                        # build + package → build/apps
 *    node scripts/package-app.mjs --out <dir>   # package an existing build
 *
 *  Only touches `<out>/tada`. Run it from a checkout whose web build is the
 *  WEBAPP build — a root-anchored (pre-companion) dist is refused below.
 *  `--root <dir>` / `--dist <dir>` / `--manifest <file>` exist for tests.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SLUG = 'tada'
const APP_BASE = '/apps/tada/'
const DIST = path.join(ROOT, 'packages', 'web', 'dist-webapp')
const MANIFEST = path.join(ROOT, 'memogarden.app.yaml')

function fail(message) {
  console.error(`package-app: ${message}`)
  process.exit(1)
}

function arg(name, fallback) {
  const i = process.argv.indexOf(name)
  return i === -1 ? fallback : process.argv[i + 1]
}

const rootDir = path.resolve(arg('--root', ROOT))
const dist = path.resolve(arg('--dist', path.join(rootDir, 'packages', 'web', 'dist-webapp')))
const manifestFile = path.resolve(arg('--manifest', path.join(rootDir, 'memogarden.app.yaml')))
const out = path.resolve(arg('--out', path.join(rootDir, 'build', 'apps')))
const target = path.join(out, SLUG)

// --- preconditions ----------------------------------------------------------

const indexPath = path.join(dist, 'index.html')
if (!existsSync(indexPath)) fail(`no webapp build at ${dist} — run: npm run build:webapp -w @tada/web`)
for (const required of ['sw.js', 'manifest.webmanifest', 'precache-manifest.json']) {
  if (!existsSync(path.join(dist, required))) fail(`webapp build is missing ${required}`)
}
if (!existsSync(manifestFile)) fail(`missing ${manifestFile}`)

// A platform build anchors every asset under the app prefix. A root-anchored
// dist is the legacy origin-root build (still what tada.service serves from
// the primary checkout for the PWA/Electron runtime) — installing that would
// 404 on every asset.
const html = readFileSync(indexPath, 'utf8')
if (html.includes('src="/assets/') || html.includes('href="/manifest.webmanifest')) {
  fail(`dist-webapp/index.html is root-anchored (pre-companion build) — rebuild with base ${APP_BASE}`)
}
if (!html.includes(APP_BASE)) fail(`dist-webapp/index.html does not reference ${APP_BASE}`)

// The path-scoped worker (spec §11.2) must be the companion worker, not the
// legacy PWA one — the BASE literal is its identity marker.
const worker = readFileSync(path.join(dist, 'sw.js'), 'utf8')
if (!worker.includes(`const BASE = '${APP_BASE}'`)) {
  fail(`dist-webapp/sw.js is not the path-scoped companion worker (BASE != ${APP_BASE})`)
}

const slug = /^slug:\s*(\S+)\s*$/m.exec(readFileSync(manifestFile, 'utf8'))?.[1]
if (slug !== SLUG) fail(`manifest slug is ${slug ?? 'missing'}, expected ${SLUG}`)

// --- assemble ---------------------------------------------------------------

// Only ever replace a directory that is already a tada package — never an
// unrelated folder that merely shares the name.
if (existsSync(target)) {
  if (!existsSync(path.join(target, 'memogarden.app.yaml'))) {
    fail(`refusing to replace ${target} — not a tada app package (no memogarden.app.yaml)`)
  }
  rmSync(target, { recursive: true, force: true })
}
mkdirSync(target, { recursive: true })
cpSync(manifestFile, path.join(target, 'memogarden.app.yaml'))
cpSync(dist, path.join(target, 'dist-webapp'), { recursive: true })

const files = readdirSync(path.join(target, 'dist-webapp'), { recursive: true }).filter((f) =>
  statSync(path.join(target, 'dist-webapp', f)).isFile(),
)
console.log(`package-app: wrote ${target}`)
console.log(`package-app:   memogarden.app.yaml (slug ${slug}, entry.webapp dist-webapp/)`)
console.log(
  `package-app:   dist-webapp/ — ${files.length} files, ${(files
    .map((f) => statSync(path.join(target, 'dist-webapp', f)).size)
    .reduce((a, b) => a + b, 0) / 1024).toFixed(0)} KiB`,
)
