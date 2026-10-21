import type { HTMLAttributes } from 'react'

export type ChipTone = 'neutral' | 'accent' | 'good' | 'bad' | 'gold'

export interface ChipProps extends HTMLAttributes<HTMLElement> {
  /** neutral (default) · accent · good · bad · gold — colored text+border */
  tone?: ChipTone
  /** count bubble: soft background, no border (headers neutral, day label accent) */
  count?: boolean
  /** bare #tag text — the quietest chip */
  tag?: boolean
  /** the empty-slot affordance ("+ tag"): dashed pill sized to the tag family; pair with as="button" */
  add?: boolean
  /** render a <button> instead of a <span> — interactive chips (e.g. the add slot) */
  as?: 'span' | 'button'
  /** render an inline remove × (tag housekeeping); label it for screen readers */
  onRemove?: () => void
  removeLabel?: string
}

/** `shape` precedence: tag > count > bordered chip. */
export function Chip({ tone = 'neutral', count, tag, add, as = 'span', onRemove, removeLabel, className, children, ...rest }: ChipProps) {
  const cls = tag ? ['ui-tag'] : ['ui-chip', `ui-chip--${tone}`]
  if (count && !tag) cls.push('ui-chip--count')
  if (add) cls.push('ui-tag--add')
  if (className) cls.push(className)
  const El = as
  return (
    <El className={cls.join(' ')} {...(as === 'button' ? { type: 'button' as const, ...rest } : rest)}>
      {children}
      {onRemove && (
        <button type="button" className="ui-chip-x" aria-label={removeLabel ?? 'remove'} title={removeLabel ?? 'remove'} onClick={onRemove}>
          ×
        </button>
      )}
    </El>
  )
}
