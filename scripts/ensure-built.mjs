#!/usr/bin/env node
/** Root `pretest` guard: `@tada/core` resolves to `dist/` (gitignored), so a
 *  fresh clone or agent worktree fails every adapters suite with
 *  ERR_MODULE_NOT_FOUND until a build. Build-if-missing — a present dist is
 *  left alone so green-path test runs stay fast. */
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const coreEntry = new URL('../packages/core/dist/index.js', import.meta.url)
if (existsSync(coreEntry)) {
  process.exit(0)
}

console.error('pretest: @tada/core is unbuilt — building core + adapters (first run on this checkout only)')
const r = spawnSync('npm', ['run', 'build', '-w', '@tada/core', '-w', '@tada/adapters'], { stdio: 'inherit' })
process.exit(r.status ?? 1)
