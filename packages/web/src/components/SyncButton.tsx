import { useState } from 'react'
import { Button } from './ui/index.js'
import { api, type SyncTickTickResult } from '../lib/api.js'

/**
 * Topbar trigger for the TickTick sync (TickTick is master until tada has a
 * mobile story): pushes tada-side check-offs, then pulls edits, completions
 * and deletions. Runs scripts/sync-ticktick.mjs server-side via §9.3.
 */
export function SyncButton({ onToast }: { onToast: (msg: string) => void }) {
  const [busy, setBusy] = useState(false)

  return (
    <Button
      size="sm"
      disabled={busy}
      title="sync with TickTick now: push check-offs, pull edits, completions and deletions"
      onClick={async () => {
        setBusy(true)
        try {
          onToast(describeSync(await api.syncTickTick()))
        } catch (e) {
          onToast(`ticktick sync failed — ${(e as Error).message}`)
        } finally {
          setBusy(false)
        }
      }}
    >
      {busy ? 'syncing…' : '⟳ ticktick'}
    </Button>
  )
}

/** Count-bearing toast; zero counts collapse to "no changes". */
function describeSync(r: SyncTickTickResult): string {
  if (!r.counts) return 'ticktick sync finished (no summary from the script)'
  const c = r.counts
  const parts: string[] = []
  const completed = c.completedNew + c.completedTransition
  if (completed) parts.push(`completed ${completed}`)
  if (c.deduped) parts.push(`merged ${c.deduped}`)
  if (c.added) parts.push(`added ${c.added}`)
  if (c.updated) parts.push(`updated ${c.updated}`)
  if (c.removed) parts.push(`removed ${c.removed}`)
  if (c.pushed) parts.push(`pushed ${c.pushed} check-off${c.pushed === 1 ? '' : 's'}`)
  const head = parts.length ? parts.join(', ') : 'no changes'
  const warn = r.warnings.length ? ` — warning: ${r.warnings[0]}` : ''
  return `ticktick sync: ${head}${warn}`
}
