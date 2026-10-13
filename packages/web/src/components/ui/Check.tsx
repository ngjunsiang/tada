import type { ButtonHTMLAttributes } from 'react'

export interface CheckProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** done state — filled green with a check */
  on?: boolean
}

/** The done checkbox: a button that reads as a checkbox. Label via aria-label. */
export function Check({ on, className, children, ...rest }: CheckProps) {
  const cls = ['ui-check']
  if (on) cls.push('is-on')
  if (className) cls.push(className)
  return (
    <button type="button" className={cls.join(' ')} {...rest}>
      {on ? (children ?? '✓') : (children ?? '')}
    </button>
  )
}
