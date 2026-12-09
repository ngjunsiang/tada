import type { HTMLAttributes } from 'react'

export type CardKind = 'floating' | 'task' | 'event' | 'occ' | 'done'

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  /** floating = neutral panel · task/event = kind palette · occ = dashed projection · done = ghost outline */
  kind?: CardKind
  /** completed — dims and strikes the title */
  done?: boolean
  /** cancelled — dims further */
  cancelled?: boolean
  /** mid-drag */
  dragging?: boolean
  /** parked but open — deferred rows (PRD §10.33) */
  muted?: boolean
  /** its chain predecessor is still open (PRD §10.74) — greyed title, the
   *  wait is named on the card */
  blocked?: boolean
}

export function Card({ kind = 'floating', done, cancelled, dragging, muted, blocked, className, children, ...rest }: CardProps) {
  const cls = ['ui-card', kind !== 'floating' ? `ui-card--${kind}` : '']
  if (done) cls.push('is-done')
  if (cancelled) cls.push('is-cancelled')
  if (dragging) cls.push('is-dragging')
  if (muted) cls.push('is-muted')
  if (blocked) cls.push('is-blocked')
  if (className) cls.push(className)
  return (
    <div className={cls.filter(Boolean).join(' ')} {...rest}>
      {children}
    </div>
  )
}
