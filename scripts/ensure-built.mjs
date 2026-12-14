#!/usr/bin/env node
/** Root `pretest` guard: `@tada/core` resolves to `dist/` (gitignored), so a
 *  fresh clone or agent worktree fails every adapters suite with
 *  ERR_MODULE_NOT_FOUND until a build. Build-if-missing — a present dist is
 *  left alone so green-path test runs stay fast. */
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const required = [
  ['@tada/core', new URL('../packages/core/dist/index.js', import.meta.url)],
  ['@tada/adapters', new URL('../packages/adapters/dist/index.js', import.meta.url)],
  ['@memogarden/appkit', new URL('../packages/appkit/dist/index.js', import.meta.url)],
  ['@memogarden/electron-shell-template', new URL('../packages/electron-shell-template/dist/index.js', import.meta.url)],
  ['@tada/electron', new URL('../packages/electron/dist/index.js', import.meta.url)],
]

const missing = required.filter(([, url]) => !existsSync(url)).map(([name]) => name)
if (missing.length === 0) {
  process.exit(0)
}

console.error(`pretest: unbuilt workspace packages (${missing.join(', ')}) — building prerequisites`)
for (const pkg of missing) {
  const r = spawnSync('npm', ['run', 'build', '-w', pkg], { stdio: 'inherit' })
  if ((r.status ?? 1) !== 0) process.exit(r.status ?? 1)
}
process.exit(0)
