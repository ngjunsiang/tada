#!/usr/bin/env node
// Migration verifier CLI (slice 5.1 Slice C) — implements
// notes/tada-electron-migration-verification-recipe.md §5 VERBATIM:
//
//   node scripts/verify-tada-migration.mjs --source <src> --target <dst> [--source-manifest-hash <hex>] [--json]
//
// Verify-only by construction: it never fixes, repairs, or mutates anything.
// Exit code 0 ONLY if ALL invariants pass; human output truncates mismatch
// lists at 20; --json carries everything.
import { parseArgs } from 'node:util'

const MISMATCH_TRUNCATE = 20

const { values } = parseArgs({
  options: {
    source: { type: 'string' },
    target: { type: 'string' },
    'source-manifest-hash': { type: 'string' },
    json: { type: 'boolean', default: false },
  },
})

if (!values.source || !values.target) {
  process.stderr.write(
    'usage: node scripts/verify-tada-migration.mjs --source <src> --target <dst> [--source-manifest-hash <hex>] [--json]\n',
  )
  process.exit(2)
}

const { verifyTadaMigration } = await import('../packages/electron/dist/index.js')

let report
try {
  report = await verifyTadaMigration({
    sourceDir: values.source,
    targetDir: values.target,
    ...(values['source-manifest-hash'] ? { expectedSourceManifestHash: values['source-manifest-hash'] } : {}),
  })
} catch (err) {
  const message = err instanceof Error ? err.message : String(err)
  if (values.json) {
    process.stdout.write(`${JSON.stringify({ ok: false, fatal: message }, null, 2)}\n`)
  } else {
    process.stderr.write(`verification could not run: ${message}\n`)
  }
  process.exit(1)
}

if (values.json) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
} else {
  process.stdout.write(`tada migration verification\n`)
  process.stdout.write(`  source manifest: ${report.sourceManifestHash}\n`)
  process.stdout.write(`  target manifest: ${report.targetManifestHash}\n`)
  for (const inv of report.invariants) {
    const mark = inv.pass ? 'PASS' : 'FAIL'
    const extra = inv.pass ? '' : ` — expected ${JSON.stringify(inv.expected)} got ${JSON.stringify(inv.actual)}`
    process.stdout.write(`  [${mark}] ${inv.id}${extra}\n`)
  }
  for (const spot of report.spotChecks) {
    const mark = spot.pass ? 'PASS' : spot.present ? 'FAIL' : 'ABSENT'
    const uid = spot.uid ? ` uid=${spot.uid}` : ''
    process.stdout.write(`  [${mark}] ${spot.id} ${spot.category}${uid}\n`)
    if (!spot.pass && spot.detail) process.stdout.write(`         ${spot.detail}\n`)
  }
  if (report.mismatches.length > 0) {
    process.stdout.write(`mismatches (${report.mismatches.length}, showing first ${Math.min(MISMATCH_TRUNCATE, report.mismatches.length)}):\n`)
    for (const m of report.mismatches.slice(0, MISMATCH_TRUNCATE)) {
      process.stdout.write(`  - ${m}\n`)
    }
    if (report.mismatches.length > MISMATCH_TRUNCATE) {
      process.stdout.write(`  ... ${report.mismatches.length - MISMATCH_TRUNCATE} more (full list in --json)\n`)
    }
  }
  process.stdout.write(report.ok ? 'RESULT: OK — all invariants pass\n' : 'RESULT: FAILED\n')
}

process.exit(report.ok ? 0 : 1)
