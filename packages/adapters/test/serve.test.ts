import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test, after } from 'node:test'
import { DateTime } from 'luxon'

// The server resolves the store via TADA_HOME at open() time — point it at a
// fresh temp dir before importing anything that touches it.
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tada-serve-test-'))
process.env.TADA_HOME = dir

const { startServe, DEFAULT_PORT } = await import('../src/serve.js')

// Minimal fake bundle so static serving and the SPA fallback are exercisable.
const fakeDist = path.join(dir, 'webdist')
await fs.mkdir(fakeDist, { recursive: true })
await fs.writeFile(path.join(fakeDist, 'index.html'), '<!doctype html><title>tada</title>', 'utf8')

const srv = await startServe({ port: 0, webDist: fakeDist })
const base = `http://127.0.0.1:${srv.port}`

after(async () => {
  await srv.close()
  await fs.rm(dir, { recursive: true, force: true })
})

const post = async (op: string, args: unknown) =>
  fetch(`${base}/cmd`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op, args }),
  })

test('health reports tada, version, store root, and zone', async () => {
  const res = await fetch(`${base}/health`)
  assert.equal(res.status, 200)
  const body = (await res.json()) as { ok: boolean; tada: boolean; root: string; zone: string; version: string }
  assert.equal(body.ok, true)
  assert.equal(body.tada, true)
  assert.equal(body.root, dir)
  assert.ok(body.version.length > 0)
  assert.ok(/^[A-Za-z_]+\/[A-Za-z_]+$/.test(body.zone))
})

test('POST /cmd add → list → done round-trips through the dispatcher', async () => {
  const added = await post('add', { title: 'serve test task' })
  assert.equal(added.status, 200)
  const addedBody = (await added.json()) as { ok: boolean; result: { type: string; item: { uid: string } } }
  assert.equal(addedBody.ok, true)
  assert.equal(addedBody.result.type, 'item')
  const uid = addedBody.result.item.uid

  const listed = await post('list', { floating: true })
  const listBody = (await listed.json()) as { result: { type: string; items: { uid: string }[] } }
  assert.equal(listBody.result.type, 'floating')
  assert.ok(listBody.result.items.some((i) => i.uid === uid))

  const done = await post('done', { ref: uid })
  assert.equal(done.status, 200)
  const doneBody = (await done.json()) as { result: { type: string; snapshotDate: string; alreadyDone: boolean } }
  assert.equal(doneBody.result.type, 'done')
  assert.equal(doneBody.result.alreadyDone, false)
  const today = DateTime.now().setZone('Asia/Singapore').toISODate()
  assert.equal(doneBody.result.snapshotDate, today)

  // The snapshot file landed in the store the server was opened on.
  const snap = JSON.parse(await fs.readFile(path.join(dir, 'snapshots', `${today}.json`), 'utf8'))
  assert.ok(snap.entries.some((e: { uid: string }) => e.uid === uid))

  // follow-on (§10.32): add with followsFrom links back, show enriches, chains counts
  const fol = await post('add', { title: 'serve follow-on', followsFrom: uid })
  assert.equal(fol.status, 200)
  const folBody = (await fol.json()) as { result: { item: { followedFrom: string; tags: string[] } } }
  assert.equal(folBody.result.item.followedFrom, uid)
  assert.deepEqual(folBody.result.item.tags, []) // predecessor carried none

  const shown = await post('show', { ref: uid })
  const shownBody = (await shown.json()) as { result: { followons: { uid: string }[] } }
  assert.deepEqual(shownBody.result.followons.map((f) => f.uid), [folBody.result.item.uid])

  const chains = await post('chains', {})
  assert.equal(chains.status, 200)
  const chainsBody = (await chains.json()) as { result: { type: string; counts: Record<string, number> } }
  assert.equal(chainsBody.result.type, 'chains')
  assert.equal(chainsBody.result.counts[uid], 1)

  // tag scan (§10.34): tag → count across live items, picker fodder
  const tagged = await post('add', { title: 'serve tagged', tags: ['errand'] })
  assert.equal(tagged.status, 200)
  const tags = await post('tags', {})
  assert.equal(tags.status, 200)
  const tagsBody = (await tags.json()) as { result: { type: string; counts: Record<string, number> } }
  assert.equal(tagsBody.result.type, 'tags')
  assert.ok((tagsBody.result.counts.errand ?? 0) >= 1)

  // follow-on attach/detach after creation (§10.35): detach is reversible,
  // re-attach lands the same link, closing the loop is a 409
  const detach = await post('followon', { ref: folBody.result.item.uid, detach: true })
  assert.equal(detach.status, 200)
  const detachBody = (await detach.json()) as { result: { item: { followedFrom?: string } } }
  assert.equal(detachBody.result.item.followedFrom, undefined)
  const reattach = await post('followon', { ref: folBody.result.item.uid, after: uid })
  assert.equal(reattach.status, 200)

  // insert-between (§10.53): a new floating item takes over the link, the
  // successor re-points at it
  const inserted = await post('followon', { ref: folBody.result.item.uid, insert: 'serve inserted', tags: ['errand'] })
  assert.equal(inserted.status, 200)
  const insBody = (await inserted.json()) as { result: { item: { uid: string; followedFrom: string; start?: string } } }
  assert.equal(insBody.result.item.followedFrom, uid)
  assert.equal(insBody.result.item.start, undefined) // born afloat
  const reShown = await post('show', { ref: folBody.result.item.uid })
  const reBody = (await reShown.json()) as { result: { predecessor?: { uid: string } | null } }
  assert.equal(reBody.result.predecessor?.uid, insBody.result.item.uid)

  const cycle = await post('followon', { ref: uid, after: folBody.result.item.uid })
  assert.equal(cycle.status, 409)
  assert.equal(((await cycle.json()) as { code: string }).code, 'conflict')

})

test('command errors map to status codes: validation 400, not_found 404, conflict 409', async () => {
  const badOp = await post('nope', {})
  assert.equal(badOp.status, 400)
  assert.equal(((await badOp.json()) as { code: string }).code, 'validation')

  const missing = await post('show', { ref: 'zzzzzzzz' })
  assert.equal(missing.status, 404)
  assert.equal(((await missing.json()) as { code: string }).code, 'not_found')

  // conflict: focusing a scheduled item is rejected (PRD §11)
  const add = await post('add', { title: 'sched', start: '2030-01-01T09:00' })
  const { result } = (await add.json()) as { result: { item: { uid: string } } }
  const focus = await post('focus', { ref: result.item.uid, on: true })
  assert.equal(focus.status, 409)
  assert.equal(((await focus.json()) as { code: string }).code, 'conflict')
})

test('invalid JSON body is a 400, other methods a 405', async () => {
  const res = await fetch(`${base}/cmd`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' })
  assert.equal(res.status, 400)

  const put = await fetch(`${base}/cmd`, { method: 'PUT' })
  assert.equal(put.status, 405)
})

test('static: shell at /, SPA fallback for paths, 404 for missing assets', async () => {
  const root = await fetch(`${base}/`)
  assert.equal(root.status, 200)
  assert.match(await root.text(), /<title>tada<\/title>/)

  const spa = await fetch(`${base}/some/client/route`)
  assert.equal(spa.status, 200)
  assert.match(spa.headers.get('content-type') ?? '', /text\/html/)

  const missingAsset = await fetch(`${base}/missing-12345.js`)
  assert.equal(missingAsset.status, 404)
})

test('missing web bundle yields a 503 with a build hint', async () => {
  const bare = await startServe({ port: 0, webDist: path.join(dir, 'no-web-dist') })
  try {
    const res = await fetch(`http://127.0.0.1:${bare.port}/`)
    assert.equal(res.status, 503)
    const body = (await res.json()) as { error: string }
    assert.match(body.error, /@tada\/web/)
  } finally {
    await bare.close()
  }
})

test('DEFAULT_PORT is the documented 7427', () => {
  assert.equal(DEFAULT_PORT, 7427)
})

// --- POST /sync/ticktick -----------------------------------------------------

// Stub scripts stand in for scripts/sync-ticktick.mjs: same spawn contract
// (node <script>, counts parsed from the `sync …` summary line, warnings).
const okStub = path.join(dir, 'sync-ok.mjs')
await fs.writeFile(
  okStub,
  [
    'await new Promise((r) => setTimeout(r, 300))',
    "console.log('added: demo task')",
    "console.log('sync pushed:1 completedNew:0 completedTransition:2 deduped:1 added:3 updated:4 removed:5')",
    "console.log('warning: demo warning')",
  ].join('\n'),
  'utf8',
)
const failStub = path.join(dir, 'sync-fail.mjs')
await fs.writeFile(failStub, "console.error('ticktick: boom')\nprocess.exit(3)\n", 'utf8')

const syncSrv = await startServe({ port: 0, webDist: fakeDist, syncScript: okStub })
const failSrv = await startServe({ port: 0, webDist: fakeDist, syncScript: failStub })
const missSrv = await startServe({ port: 0, webDist: fakeDist, syncScript: path.join(dir, 'no-such-script.mjs') })

const syncPost = (srv: { port: number }) => fetch(`http://127.0.0.1:${srv.port}/sync/ticktick`, { method: 'POST' })

test('POST /sync/ticktick runs the script and returns parsed counts, warnings, log', async () => {
  const logs: string[] = []
  const origLog = console.log
  console.log = (m: unknown) => { logs.push(String(m)) }
  let res: Response
  try {
    res = await syncPost(syncSrv)
  } finally {
    console.log = origLog
  }
  assert.equal(res.status, 200)
  const body = (await res.json()) as {
    ok: boolean
    counts: Record<string, number>
    warnings: string[]
    log: string
  }
  assert.equal(body.ok, true)
  assert.deepEqual(body.counts, {
    pushed: 1,
    completedNew: 0,
    completedTransition: 2,
    deduped: 1,
    added: 3,
    updated: 4,
    removed: 5,
  })
  assert.deepEqual(body.warnings, ['demo warning'])
  assert.match(body.log, /added: demo task/)
  // the run journals its landing — status, duration, non-zero counts only
  assert.match(logs.join('\n'), /ticktick-sync 200 \d+ms pushed=1 completedTransition=2 deduped=1 added=3 updated=4 removed=5$/)
})

test('a sync already running answers 409; the guard releases when the child exits', async () => {
  const first = syncPost(syncSrv)
  await new Promise((r) => setTimeout(r, 75)) // stub sleeps 300ms — first is mid-run
  const second = await syncPost(syncSrv)
  assert.equal(second.status, 409)
  assert.equal(((await second.json()) as { code: string }).code, 'conflict')
  assert.equal((await first).status, 200)
  // child has exited by now — a follow-up run must not be stuck behind the guard
  const again = await syncPost(syncSrv)
  assert.equal(again.status, 200)
})

test('non-zero script exit maps to a 500 carrying the output', async () => {
  const errs: string[] = []
  const origErr = console.error
  console.error = (m: unknown) => { errs.push(String(m)) }
  let res: Response
  try {
    res = await syncPost(failSrv)
  } finally {
    console.error = origErr
  }
  assert.equal(res.status, 500)
  const body = (await res.json()) as { ok: boolean; error: string; log: string }
  assert.equal(body.ok, false)
  assert.match(body.error, /sync failed/) // stderr when the script wrote any…
  assert.match(body.log, /ticktick: boom/) // …and the log always carries it
  assert.match(errs.join('\n'), /ticktick-sync 500 \d+ms — sync failed/)
})

test('missing sync script yields a 503, not a spawn error', async () => {
  const res = await syncPost(missSrv)
  assert.equal(res.status, 503)
  const body = (await res.json()) as { error: string; code: string }
  assert.equal(body.code, 'unavailable')
  assert.match(body.error, /sync script not found/)
})


test('POST /push/heartbeat answers a flat {ok, known} — true for a registered endpoint, false for a stranger', async () => {
  const sub = { endpoint: 'https://push.example/http-e2e', keys: { p256dh: 'k', auth: 'a' } }
  await fetch(`${base}/push/subscribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(sub),
  })

  const knownRes = await fetch(`${base}/push/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: sub.endpoint }),
  })
  assert.equal(knownRes.status, 200)
  assert.deepEqual(await knownRes.json(), { ok: true, known: true })

  const stranger = await fetch(`${base}/push/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'https://push.example/stranger' }),
  })
  assert.deepEqual(await stranger.json(), { ok: true, known: false })
})

test('POST /notify/stale answers which tray tags no longer name a live reminder', async () => {
  const res = await fetch(`${base}/notify/stale`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tags: ['whatever|2026-11-01T09:00', 'also-stale|2026-11-01T09:00', 42] }),
  })
  assert.equal(res.status, 200)
  // no fired marks exist in this store — every string tag is unvouchable, non-strings filtered
  assert.deepEqual(await res.json(), {
    ok: true,
    stale: ['whatever|2026-11-01T09:00', 'also-stale|2026-11-01T09:00'],
  })

  const bad = await fetch(`${base}/notify/stale`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: 'not json',
  })
  assert.equal(bad.status, 400)

  // the §10.51 diag rides along untouched: the route only logs it
  const diag = await fetch(`${base}/notify/stale`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tags: [], diag: { reg: false, notes: 0, error: 'reg refused' } }),
  })
  assert.deepEqual(await diag.json(), { ok: true, stale: [] })
})

test('SSE live-sync (§10.68): /events anchors the rev, a write through /cmd broadcasts a bump', async () => {
  const res = await fetch(`${base}/events`)
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/)
  assert.match(res.headers.get('cache-control') ?? '', /no-cache/)

  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const readRev = async () => {
    while (true) {
      const m = buf.match(/data: (\d+)\n\n/)
      if (m) {
        buf = buf.slice((m.index ?? 0) + m[0].length)
        return Number(m[1])
      }
      const { value, done } = await reader.read()
      if (done) throw new Error('event stream ended early')
      buf += decoder.decode(value, { stream: true })
    }
  }
  const anchor = await readRev()
  assert.ok(Number.isInteger(anchor))

  // a write through the dispatcher broadcasts a strictly higher revision
  const added = await post('add', { title: 'sse bump probe' })
  assert.equal(added.status, 200)
  const bump = await readRev()
  assert.ok(bump > anchor, `bump ${bump} must exceed anchor ${anchor}`)
  await reader.cancel()
})

test('SSE live-sync: POST /reload broadcasts too — CLI/file writes ride it', async () => {
  const res = await fetch(`${base}/events`)
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const readRev = async () => {
    while (true) {
      const m = buf.match(/data: (\d+)\n\n/)
      if (m) {
        buf = buf.slice((m.index ?? 0) + m[0].length)
        return Number(m[1])
      }
      const { value, done } = await reader.read()
      if (done) throw new Error('event stream ended early')
      buf += decoder.decode(value, { stream: true })
    }
  }
  const anchor = await readRev()
  await fetch(`${base}/reload`, { method: 'POST' })
  const bump = await readRev()
  assert.ok(bump > anchor, `reload bump ${bump} must exceed anchor ${anchor}`)
  await reader.cancel()
})

after(() => Promise.all([syncSrv.close(), failSrv.close(), missSrv.close()]))
