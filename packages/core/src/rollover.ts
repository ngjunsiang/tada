import type { Store } from './store.js'
import type { Ctx } from './ctx.js'
import { dayOf } from './time.js'

/**
 * Rollover (PRD §6.2), run on first app/CLI activity: scheduled tasks not done
 * auto-float back into the frame with a recovery marker. Events stay on their
 * past day untouched. Stateless and idempotent — floating removes `start`,
 * so a task can never be swept twice. Returns the uids floated.
 */
export async function rolloverSweep(store: Store, ctx: Ctx): Promise<string[]> {
  const today = ctx.now.slice(0, 10)
  const floated: string[] = []
  for (const item of await store.listItems()) {
    if (!item.start) continue
    if (item.completedAt) continue
    if (item.status === 'cancelled') continue
    if (item.kind !== 'task') continue
    if (dayOf(item.start) >= today) continue

    const scheduledStart = item.start
    item.recoveries.push({ date: dayOf(scheduledStart), scheduledStart })
    delete item.start
    item.updatedAt = ctx.now
    await store.putItem(item)
    floated.push(item.uid)
  }
  return floated
}
