import type { HTMLAttributes } from 'react'

export type ChipTone = 'neutral' | 'accent' | 'good' | 'bad' | 'gold'

export interface ChipProps extends HTMLAttributes<HTMLSpanElement> {
  /** neutral (default) · accent · good · bad · gold — colored text+border */
  tone?: ChipTone
  /** count bubble: soft background, no border (headers neutral, day label accent) */
  count?: boolean
  /** bare #tag text — the quietest chip */
  tag?: boolean
  /** render an inline remove × (tag housekeeping); label it for screen readers */
  onRemove?: () => void
  removeLabel?: string
}

/** `shape` precedence: tag > count > bordered chip. */
export function Chip({ tone = 'neutral', count, tag, onRemove, removeLabel, className, children, ...rest }: ChipProps) {
  const cls = tag ? ['ui-tag'] : ['ui-chip', `ui-chip--${tone}`]
  if (count && !tag) cls.push('ui-chip--count')
  if (className) cls.push(className)
  return (
    <span className={cls.join(' ')} {...rest}>
      {children}
      {onRemove && (
        <button type="button" className="ui-chip-x" aria-label={removeLabel ?? 'remove'} title={removeLabel ?? 'remove'} onClick={onRemove}>
          ×
        </button>
      )}
    </span>
  )
}
