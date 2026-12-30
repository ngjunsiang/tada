/**
 * SCRATCH (tada#3 diagnostic slice, 2026-12-31) — micro-benchmarks for the
 * post-F1-F4 residual contention profile. NOT a regression suite: prints
 * timings, asserts nothing. COMMITTED LOCATION: this file
 * (scratch/bugfix-session-2026-12-31/tada3-bench.test.ts) — it ran from
 * packages/web/test/ (uncommitted) because the web package's vitest
 * (jsdom + fake-indexeddb setup) is what can load session-lane's import
 * graph. To re-run: copy this file to packages/web/test/, then
 * cd packages/web && npx vitest run test/<name>.test.ts
 *
 * Benches:
 *   A. The invalidation sweep — dayView over 18 mounted days on a
 *      279-item / 47-template store (the 12-27 sweep's measured shape).
 *   B. Full-walk progressive projection — per-chunk snapshotsFromFacts over
 *      the ACCUMULATED fact set (the 470a7fd quadratic) + per-day
 *      signature stringify + zod re-parse of changed snapshots, at
 *      journal sizes 5k/10k/20k/50k, chunk = 1000 facts.
 *   C. The notes-head scan — notesHeadFromRows per item over M Note rows
 *      (projectEntityRows' inner loop, O(items x notes)).
 *   D. Delta per-chunk journal projection — snapshotsFromFacts over the
 *      WHOLE replica journal per fact chunk (delta mode's source), 20k
 *      journal, 3-chunk and 10-chunk deltas.
 */
import { describe, it } from 'vitest'
import { InMemoryStore, SnapshotSchema, type Item, type SnapshotEntry } from '@tada/core'
// dayView is not re-exported on the package root — the queries module is the
// app's own import target (same file the mounted day panels resolve through).
import { dayView } from '../../core/dist/commands/queries.js'
import { notesHeadFromRows, snapshotsFromFacts } from '../src/lib/session-lane.js'
import type { ReplicaRecord } from '@memogarden/appkit/session'

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

function fmt(ms: number): string {
  return ms >= 100 ? `${ms.toFixed(0)}ms` : `${ms.toFixed(1)}ms`
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeItem(uid: string, day: string, seq: number, template = false): Item {
  const start = template ? undefined : `${day}T0${seq % 8}:${String(10 + (seq % 45)).padStart(2, '0')}`
  return {
    uid,
    kind: template ? 'event' : 'task',
    title: `item ${uid}`,
    ...(start ? { start } : {}),
    timeZone: 'Asia/Singapore',
    status: 'confirmed',
    tags: [],
    refs: [],
    recoveries: [],
    reschedules: [],
    ...(template ? { recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR' } : {}),
    ...(template ? {} : { recurrenceOf: seq % 5 === 0 ? `tpl-${seq % 47}` : undefined }),
    createdAt: `${day}T08:00`,
    updatedAt: `${day}T08:00`,
  } as Item
}

/** 18 consecutive days ending 2026-12-30 (the sweep's mounted-window shape). */
const DAYS: string[] = Array.from({ length: 18 }, (_, i) => {
  const d = new Date(Date.UTC(2026, 11, 30))
  d.setUTCDate(d.getUTCDate() - i)
  return d.toISOString().slice(0, 10)
})

function benchStore(): { store: InMemoryStore; itemCount: number; templateCount: number } {
  const store = new InMemoryStore()
  // 279 live items spread over the 18 mounted days (+ some floating).
  for (let i = 0; i < 279; i++) {
    const day = DAYS[i % DAYS.length]
    store.items.set(`it-${i}`, makeItem(`it-${i}`, day, i))
  }
  // 47 weekly templates.
  for (let i = 0; i < 47; i++) {
    store.series.set(`tpl-${i}`, makeItem(`tpl-${i}`, DAYS[0], i, true))
  }
  // Snapshot days: ~10 done entries per day (the done rails' shape).
  for (const day of DAYS) {
    const entries: SnapshotEntry[] = Array.from({ length: 10 }, (_, j) => ({
      uid: `done-${day}-${j}`,
      title: `done ${j}`,
      kind: 'task',
      outcome: 'done',
      at: `${day}T1${j % 10}:00`,
      tags: ['bench'],
    }))
    store.snapshots.set(day, { date: day, timeZone: 'Asia/Singapore', entries })
  }
  return { store, itemCount: 279, templateCount: 47 }
}

/** Event facts spread `perDay` per day over distinct days; every `noteEvery`
 *  facts a Note fact rides along (the journal's real mix). Newest-first
 *  order (realized_at DESC), the wire order the walk projects. */
function makeJournal(totalFacts: number, perDay = 8, noteEvery = 7): ReplicaRecord[] {
  const rows: ReplicaRecord[] = []
  const days = Math.ceil(totalFacts / perDay)
  for (let i = 0; i < totalFacts; i++) {
    const dayIdx = days - Math.floor(i / perDay) // newest day first
    const day = new Date(Date.UTC(2026, 11, 30))
    day.setUTCDate(day.getUTCDate() - dayIdx)
    const date = day.toISOString().slice(0, 10)
    const isNote = i % noteEvery === noteEvery - 1
    rows.push({
      uuid: isNote ? `soil-note-${i}` : `soil-evt-${i}`,
      kind: 'fact',
      type: isNote ? 'Note' : 'Event',
      data: isNote
        ? { description: `notes for entry ${i} — some prose body of realistic length, ~60 chars.` }
        : { source_id: `src-${i}`, title: `done thing ${i}`, start_at: `${date}T09:00:00Z`, kind: 'event', duration: 'PT30M', tags: ['bench'] },
      metadata: isNote
        ? { task_source_id: `src-${i - 2}`, day: date }
        : { day: date, status: 'completed', resolved_at: `${date}T10:00:00Z`, source: 'tada' },
      created_at: `${date}T10:00:00Z`,
      updated_at: `${date}T10:00:00Z`,
      canonical_at: `${date}T10:00:00Z`,
    })
  }
  return rows
}

// ---------------------------------------------------------------------------
// A. The invalidation sweep (18 x dayView)
// ---------------------------------------------------------------------------

describe('scratch bench A: invalidateReadQueries sweep = 18 mounted dayViews', () => {
  it('times dayView over the 18-day window (3 runs, median)', { timeout: 120_000 }, async () => {
    const { store } = benchStore()
    // Warm (JIT + rrule parse paths).
    await dayView(store, DAYS[0])
    const runs: number[] = []
    for (let r = 0; r < 3; r++) {
      const t0 = performance.now()
      for (const day of DAYS) await dayView(store, day)
      runs.push(performance.now() - t0)
    }
    const m = median(runs)
    console.log(`[A] 18x dayView (279 items / 47 templates): median ${fmt(m)} per sweep (${fmt(m / 18)} per day)`)
  })
})

// ---------------------------------------------------------------------------
// B. Full-walk progressive projection (the accumulated re-projection)
// ---------------------------------------------------------------------------

describe('scratch bench B: full-walk per-chunk projection over accumulated facts', () => {
  for (const total of [1_000, 5_000, 10_000, 20_000, 50_000]) {
    it(`journal ${total} facts, chunk 1000: projection + signatures + zod re-parse`, { timeout: 600_000 }, async () => {
      const journal = makeJournal(total)
      const CHUNK = 1000
      const appliedDaySignatures = new Map<string, string>()
      const accumulated: ReplicaRecord[] = []
      let signatureMs = 0
      let zodMs = 0
      let zodParses = 0
      const chunkTimes: number[] = []
      for (let off = 0; off < journal.length; off += CHUNK) {
        const chunk = journal.slice(off, off + CHUNK)
        // applyFactChunk's exact accumulation: push the chunk (no copy).
        accumulated.push(...chunk)
        const t0 = performance.now()
        // applyFactChunk's exact projection: re-project the ACCUMULATED set.
        const snapshots = snapshotsFromFacts(accumulated)
        const changedDays: Snapshot[] = []
        for (const snap of snapshots) {
          const signature = JSON.stringify(snap.entries)
          if (appliedDaySignatures.get(snap.date) === signature) continue
          changedDays.push({ ...snap, entries: snap.entries })
        }
        const t1 = performance.now()
        signatureMs += t1 - t0
        // The apply-side parse half of applySyncPull: zod-parse the changed days.
        for (const snap of changedDays) {
          SnapshotSchema.safeParse(snap)
          zodParses++
        }
        const t2 = performance.now()
        zodMs += t2 - t1
        chunkTimes.push(t2 - t0)
        for (const snap of changedDays) appliedDaySignatures.set(snap.date, JSON.stringify(snap.entries))
      }
      const totalMs = chunkTimes.reduce((a, b) => a + b, 0)
      const first = chunkTimes[0] ?? 0
      const last = chunkTimes[chunkTimes.length - 1] ?? 0
      console.log(
        `[B] ${String(total).padStart(6)} facts / ${chunkTimes.length} chunks: total ${fmt(totalMs)} (first chunk ${fmt(first)} → last ${fmt(last)}, x${(last / Math.max(first, 0.001)).toFixed(1)} growth) | projection+signatures ${fmt(signatureMs)} | zod ${fmt(zodMs)} (${zodParses} day-parses)`,
      )
    })
  }
})

// ---------------------------------------------------------------------------
// C. The notes-head scan (projectEntityRows' per-item scan)
// ---------------------------------------------------------------------------

describe('scratch bench C: notesHeadFromRows per item (projectEntityRows inner loop)', () => {
  for (const notes of [100, 500]) {
    it(`279 items x ${notes} Note rows`, { timeout: 120_000 }, async () => {
      const noteRows = Array.from({ length: notes }, (_, i) => ({
        uuid: `soil-n-${i}`,
        kind: 'fact' as const,
        type: 'Note',
        data: { description: `note ${i} prose` },
        metadata: { task_source_id: `it-${i % 279}` },
        created_at: '2026-12-30T10:00:00Z',
        updated_at: '2026-12-30T10:00:00Z',
      })) as ReplicaRecord[]
      const t0 = performance.now()
      let heads = 0
      for (let i = 0; i < 279; i++) {
        if (notesHeadFromRows(noteRows, `it-${i}`) !== undefined) heads++
      }
      const ms = performance.now() - t0
      console.log(`[C] 279 items x ${String(notes).padStart(3)} notes: ${fmt(ms)} per entity projection (${heads} heads resolved)`)
    })
  }
})

// ---------------------------------------------------------------------------
// D. Delta per-chunk journal projection (whole-journal source)
// ---------------------------------------------------------------------------

describe('scratch bench D: delta per-chunk projection from the whole journal', () => {
  it('20k-fact journal: one full-journal projection, then x3 and x10 chunk counts', { timeout: 600_000 }, async () => {
    const journal = makeJournal(20_000)
    // Warm.
    snapshotsFromFacts(journal.slice(0, 1000))
    const runs: number[] = []
    for (let r = 0; r < 3; r++) {
      const t0 = performance.now()
      snapshotsFromFacts(journal)
      runs.push(performance.now() - t0)
    }
    const one = median(runs)
    console.log(
      `[D] one whole-journal projection (20k facts): ${fmt(one)} | a 3-fact-chunk delta pays 3x = ${fmt(one * 3)} | 10 chunks = ${fmt(one * 10)} (plus replica.all() IDB read per chunk)`,
    )
  })
})
