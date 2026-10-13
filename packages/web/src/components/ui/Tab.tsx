import type { ButtonHTMLAttributes } from 'react'

export interface TabProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  active?: boolean
}

export function Tab({ active, className, ...rest }: TabProps) {
  const cls = ['ui-tab']
  if (active) cls.push('is-active')
  if (className) cls.push(className)
  return (
    <button type="button" className={cls.join(' ')} aria-pressed={active ?? false} {...rest} />
  )
}
