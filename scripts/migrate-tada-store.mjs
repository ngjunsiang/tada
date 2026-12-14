#!/usr/bin/env node
// One-time legacy tada store migration CLI (slice 5.1 Slice C, spec §13.2):
//
//   node scripts/migrate-tada-store.mjs --source <legacy-root> --target <store-root> [--zone <IANA>] [--json]
//
// The source is opened READ-ONLY (never written, never deleted); the target
// is the §6 local JSON store root created by @memogarden/appkit's LocalStore.
// Implements notes/tada-electron-migration-verification-recipe.md; verify the
// result afterwards with scripts/verify-tada-migration.mjs.
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    source: { type: 'string' },
    target: { type: 'string' },
    zone: { type: 'string' },
    json: { type: 'boolean', default: false },
  },
})

if (!values.source || !values.target) {
  process.stderr.write('usage: node scripts/migrate-tada-store.mjs --source <src> --target <dst> [--zone <IANA>] [--json]\n')
  process.exit(2)
}

const { migrateLegacyTadaStore, MigrationError } = await import('../packages/electron/dist/index.js')

try {
  const report = await migrateLegacyTadaStore({
    sourceDir: values.source,
    targetDir: values.target,
    ...(values.zone ? { defaultZone: values.zone } : {}),
  })
  if (values.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    const c = report.counts
    process.stdout.write(`migration complete\n`)
    process.stdout.write(`  source manifest (pre):  ${report.preSourceManifestHash}\n`)
    process.stdout.write(`  source manifest (post): ${report.postSourceManifestHash}\n`)
    process.stdout.write(`  items:      migrated ${c.items.migrated}, skipped ${c.items.skipped} (source ${c.items.source})\n`)
    process.stdout.write(`  series:     migrated ${c.series.migrated}, skipped ${c.series.skipped} (source ${c.series.source})\n`)
    process.stdout.write(`  snapshots:  migrated ${c.snapshots.migrated}, skipped ${c.snapshots.skipped} (source ${c.snapshots.source})\n`)
    process.stdout.write(`  appliedOps: migrated ${c.appliedOps.migrated}, skipped ${c.appliedOps.skipped}\n`)
    process.stdout.write(`  notifyState: migrated ${c.notifyState.migrated}, skipped ${c.notifyState.skipped}\n`)
    process.stdout.write(`  ticktickMap: migrated ${c.ticktickMap.migrated}, skipped ${c.ticktickMap.skipped}\n`)
    process.stdout.write(`  syncLog:    migrated ${c.syncLog.migrated}, skipped ${c.syncLog.skipped}\n`)
    process.stdout.write(`  total: migrated ${report.migrated}, skipped ${report.skipped}\n`)
    if (report.excludedPresentInSource.length) {
      process.stdout.write(`  excluded (retired with tada.service): ${report.excludedPresentInSource.join(', ')}\n`)
    }
  }
  process.exit(0)
} catch (err) {
  const message = err instanceof Error ? err.message : String(err)
  if (values.json) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`)
  } else {
    process.stderr.write(`migration failed: ${message}\n`)
  }
  process.exit(err instanceof MigrationError ? 1 : 1)
}
