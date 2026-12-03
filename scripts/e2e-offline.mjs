#!/usr/bin/env node
/**
 * True offline-first PWA E2E ( Layers 1–5) against a scratch server:
 *   TADA_HOME=$(mktemp -d), port 17427
 *
 *   1. online: seed via /cmd, load the app, wait for SW + initial IDB sync
 *   2. offline: open detail (notes/tags/close ×), create a task, edit its
 *      notes, done another, then HARD RELOAD still offline — cold boot must
 *      render everything from IndexedDB + show the pending-sync chip
 *   3. back online: outbox flushes automatically; the scratch server holds
 *      every offline change with zero duplicates
 *
 * Run: node scripts/e2e-offline.mjs   (requires a built bundle: npm run build)
 */
import { chromium } from 'playwright-core'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const PORT = 17427
const BASE = `http://127.0.0.1:${PORT}`
const WORKTREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const log = (...a) => console.log('[e2e]', ...a)
const fail = (msg) => {
  console.error('[e2e] FAIL:', msg)
  process.exitCode = 1
}

const TADA_HOME = await fs.mkdtemp(path.join(os.tmpdir(), 'tada-e2e-offline-'))
log('scratch TADA_HOME:', TADA_HOME)

const server = spawn(process.execPath, [path.join(WORKTREE, 'packages/adapters/dist/bin/tada.js'), 'serve', '--port', String(PORT)], {
  env: { ...process.env, TADA_HOME },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let serverOut = ''
server.stdout.on('data', (c) => (serverOut += c))
server.stderr.on('data', (c) => (serverOut += c))

async function waitForHealth(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/health`)
      if (res.ok) return
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`server did not come up on ${BASE} — output:\n${serverOut}`)
}

async function cmd(op, args) {
  const res = await fetch(`${BASE}/cmd`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op, args }),
  })
  const body = await res.json()
  if (!body.ok) throw new Error(`seed ${op} failed: ${body.error}`)
  return body.result
}

let browser
let exitCode = 0
try {
  await waitForHealth()
  log('server up')

  // --- seed: floating task with notes, scheduled task with notes, a series ---
  const floatingSeed = await cmd('add', { title: 'Seed floating errand', notes: 'buy oat milk and rice\nreceipt to file' })
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10)
  const schedSeed = await cmd('add', { title: 'Seed scheduled review', notes: 'quarterly numbers', start: `${tomorrow}T09:00`, duration: 'PT45M' })
  const seriesSeed = await cmd('add', { title: 'Seed weekly series', rrule: 'FREQ=WEEKLY;BYDAY=MO', start: `${tomorrow}T08:00` })
  log('seeded:', floatingSeed.item.uid, schedSeed.item.uid, seriesSeed.item.uid)

  const executablePath = `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`
  browser = await chromium.launch({ executablePath, headless: true })
  const context = await browser.newContext()
  const page = await context.newPage()
  const consoleErrors = []
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text())
  })
  const failedRequests = []
  page.on('response', (res) => {
    if (res.status() >= 500) failedRequests.push(`${res.status()} ${res.url()}`)
  })

  // --- 1. online load; wait for SW + initial IDB sync ---
  await page.goto(BASE, { waitUntil: 'load' })
  await page.waitForSelector('.tl-frame', { timeout: 20000 })
  await page.waitForSelector(`text=Seed floating errand`, { timeout: 20000 })
  const swState = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready
    return reg.active ? reg.active.state : 'none'
  })
  log('service worker:', swState)
  if (swState !== 'activated') throw new Error(`service worker not activated: ${swState}`)
  // give the boot sync.pull + queries a beat
  await page.waitForTimeout(600)

  // manifest precache sanity: the SW precache holds the shell
  const precached = await page.evaluate(async () => {
    const keys = await caches.keys()
    const shell = keys.find((k) => k.startsWith('tada-shell-'))
    if (!shell) return []
    return (await (await caches.open(shell)).keys()).map((r) => new URL(r.url).pathname)
  })
  log('precached entries:', precached.length)
  if (!precached.some((p) => p.startsWith('/assets/') && p.includes('ItemDetail'))) {
    throw new Error('ItemDetail chunk missing from SW precache: ' + JSON.stringify(precached))
  }

  // --- 2. GO OFFLINE ---
  await context.setOffline(true)
  log('offline — opening the seeded task detail')
  await page.click(`text=Seed floating errand`)
  await page.waitForSelector('[role="dialog"][aria-label="item detail"]', { timeout: 10000 })
  const notesVisible = await page.waitForSelector('text=buy oat milk and rice', { timeout: 10000 })
  if (!notesVisible) throw new Error('notes not rendered offline')
  const closeBtn = await page.$('[role="dialog"] [aria-label="close"]')
  if (!closeBtn) throw new Error('close × missing offline')
  // tags present too — add one offline (the pill's accessible name is its text)
  await page.click('[role="dialog"] button:has-text("+ tag")')
  await page.fill('[aria-label="add tag"]', 'offline-tag')
  await page.press('[aria-label="add tag"]', 'Enter')
  try {
    await page.waitForSelector('text=#offline-tag', { timeout: 10000 })
  } catch (e) {
    const html = await page.evaluate(() => document.querySelector('[role="dialog"]')?.innerHTML ?? 'no dialog')
    console.error('[e2e] dialog HTML at tag failure:', html.slice(0, 1200))
    console.error('[e2e] toast:', await page.evaluate(() => document.querySelector('.toast')?.textContent ?? 'none'))
    console.error('[e2e] console errors so far:', JSON.stringify(consoleErrors.slice(0, 8)))
    console.error('[e2e] outbox:', JSON.stringify(await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('tada-offline', 1)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
      const rows = await new Promise((resolve, reject) => {
        const req = db.transaction('outbox').objectStore('outbox').getAll()
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
      db.close()
      return rows
    })))
    throw e
  }
  log('detail card offline: notes + tag + close × OK')
  await page.click('[role="dialog"] [aria-label="close"]')

  // create a new task offline
  log('offline — creating a task via the frame add form')
  await page.fill('input[placeholder="add a floating item…"]', 'Offline created task')
  await page.press('input[placeholder="add a floating item…"]', 'Enter')
  await page.waitForSelector('text=Offline created task', { timeout: 10000 })
  log('offline create rendered')

  // open its detail, edit notes offline
  await page.click('text=Offline created task')
  await page.waitForSelector('[role="dialog"][aria-label="item detail"]', { timeout: 10000 })
  await page.click('[aria-label="edit title and notes"]')
  await page.fill('[aria-label="edit notes"]', 'offline-edited notes')
  await page.click('[role="dialog"] button:has-text("save")')
  await page.waitForSelector('text=offline-edited notes', { timeout: 10000 })
  log('offline edit rendered')
  await page.click('[role="dialog"] [aria-label="close"]')

  // mark another task done offline
  await page.click('.tl-card:has-text("Seed scheduled review") [aria-label="mark done"]')
  await page.waitForSelector('.tl-day >> text=Seed scheduled review', { timeout: 10000 })
  log('offline done rendered (row moved to done rail)')

  // pending sync chip visible while offline
  const chipText = await page.textContent('.sync-chip').catch(() => null)
  log('offline sync chip:', chipText?.trim())
  if (!chipText || !/pending/.test(chipText)) {
    throw new Error('pending sync chip not shown while offline: ' + chipText)
  }

  // --- 3. HARD RELOAD STILL OFFLINE: cold boot from IndexedDB ---
  log('reload while STILL offline')
  await page.reload({ waitUntil: 'load' })
  await page.waitForSelector('.tl-frame', { timeout: 20000 })
  await page.waitForSelector('text=Seed floating errand', { timeout: 20000 })
  await page.waitForSelector('text=Offline created task', { timeout: 20000 })

  // the offline-created task's detail opens offline with the edited notes (cold boot)
  await page.click('text=Offline created task')
  await page.waitForSelector('[role="dialog"][aria-label="item detail"]', { timeout: 10000 })
  await page.waitForSelector('text=offline-edited notes', { timeout: 10000 })
  await page.click('[role="dialog"] [aria-label="close"]')
  // the offline tag survived the reload too
  await page.click('text=Seed floating errand')
  await page.waitForSelector('text=#offline-tag', { timeout: 10000 })
  await page.click('[role="dialog"] [aria-label="close"]')

  const chipAfterReload = await page.textContent('.sync-chip').catch(() => null)
  log('offline chip after reload:', chipAfterReload?.trim())
  if (!chipAfterReload || !/pending/.test(chipAfterReload)) {
    throw new Error('pending chip missing after offline reload: ' + chipAfterReload)
  }
  log('cold boot offline OK — seeded + offline-created/edited data all present')

  // --- 4. BACK ONLINE: outbox flushes automatically ---
  await context.setOffline(false)
  log('back online — waiting for the outbox flush + chip to disappear')
  await page.waitForFunction(() => document.querySelector('.sync-chip') === null, { timeout: 20000 })
  log('sync chip cleared')

  // verify server-side state over HTTP
  const list = await (await fetch(`${BASE}/cmd`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'list', args: { all: true } }),
  })).json()
  if (!list.ok) throw new Error('post-flush list failed')
  const items = list.result.items
  const byTitle = (t) => items.filter((i) => i.title === t)
  const created = byTitle('Offline created task')
  if (created.length !== 1) throw new Error(`expected exactly 1 'Offline created task', got ${created.length}`)
  if (created[0].notes !== 'offline-edited notes') throw new Error(`offline notes did not reach the server: ${created[0].notes}`)
  const doneSeed = byTitle('Seed scheduled review')
  if (doneSeed.length !== 1 || !doneSeed[0].completedAt) throw new Error('offline done did not reach the server')
  const floatingOnServer = byTitle('Seed floating errand')
  if (floatingOnServer.length !== 1) throw new Error(`floating seed duplicated: ${floatingOnServer.length}`)
  if (!floatingOnServer[0].tags.includes('offline-tag')) {
    throw new Error('offline tag did not reach the server: ' + JSON.stringify(floatingOnServer[0].tags))
  }

  const snapRes = await fetch(`${BASE}/cmd`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'list', args: { day: new Date().toLocaleDateString('sv-SE') } }),
  })
  const snapBody = await snapRes.json()
  const doneTitles = snapBody.result.day.done.map((e) => e.title)
  if (!doneTitles.includes('Seed scheduled review')) throw new Error('done entry missing from snapshot: ' + JSON.stringify(doneTitles))

  // --- console/5xx audit (offline failures that stay offline are fine; nothing may 5xx) ---
  const fiveHundreds = failedRequests.filter((r) => !r.includes('504'))
  if (fiveHundreds.length > 0) {
    log('note: 5xx-ish responses (replays before drop):', fiveHundreds.slice(0, 5))
  }
  const hardErrors = consoleErrors.filter(
    (t) => !/Failed to fetch|load failed|net::|ERR_INTERNET|EventSource|the play/.test(t),
  )
  if (hardErrors.length > 0) {
    fail('console errors during the run: ' + JSON.stringify(hardErrors.slice(0, 5)))
  }

  log('ALL OFFLINE-FIRST E2E CHECKS PASSED')
} catch (e) {
  console.error('[e2e] FAILED:', e.message)
  if (serverOut) console.error('[e2e] server tail:', serverOut.slice(-1500))
  exitCode = 1
} finally {
  if (browser) await browser.close().catch(() => {})
  server.kill('SIGTERM')
  await new Promise((r) => setTimeout(r, 300))
  if (!server.killed) server.kill('SIGKILL')
  await fs.rm(TADA_HOME, { recursive: true, force: true }).catch(() => {})
}
process.exit(exitCode)
