import { forwardRef } from 'react'

export type ButtonVariant = 'primary' | 'quiet' | 'danger' | 'ghost'
export type ButtonSize = 'xs' | 'sm' | 'md'

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  /** primary = the one accent action · quiet = bordered default · danger = destructive · ghost = borderless icon */
  variant?: ButtonVariant
  /** xs = in-card icons (18px) · sm = inline forms (26px) · md = standalone (28px) */
  size?: ButtonSize
  /** square icon button (26×26, implies sm) */
  square?: boolean
  /** fully-rounded shape, for floating window pills */
  pill?: boolean
  /** dashed border — "there's more beyond" window pills */
  dashed?: boolean
  /** selected/active emphasis */
  active?: boolean
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'quiet', size = 'md', square, pill, dashed, active, className, type, ...rest },
  ref,
) {
  const cls = ['ui-btn', `ui-btn--${variant}`, `ui-btn--${size}`]
  if (square) cls.push('ui-btn--square')
  if (pill) cls.push('ui-btn--pill')
  if (dashed) cls.push('ui-btn--dashed')
  if (active) cls.push('is-active')
  if (className) cls.push(className)
  return <button ref={ref} type={type ?? 'button'} className={cls.join(' ')} {...rest} />
})
