import { forwardRef } from 'react'

export interface InputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'size'> {
  /** sm = inline forms & the topbar search (26px) · md = standalone fields (28px); shadows the native size attribute */
  size?: 'sm' | 'md'
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { size = 'sm', className, ...rest },
  ref,
) {
  const cls = ['ui-field', `ui-field--${size}`]
  if (className) cls.push(className)
  return <input ref={ref} className={cls.join(' ')} {...rest} />
})
