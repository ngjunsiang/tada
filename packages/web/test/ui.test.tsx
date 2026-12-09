import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { Button, Card, Check, Chip, Input, Tab } from '../src/components/ui/index.js'

describe('ui primitives', () => {
  it('Button: quiet by default, variants/sizes land as classes, clicks fire', () => {
    const onClick = vi.fn()
    const { rerender } = render(<Button onClick={onClick}>go</Button>)
    const btn = screen.getByRole('button', { name: 'go' })
    expect(btn.className).toContain('ui-btn--quiet')
    expect(btn.getAttribute('type')).toBe('button')

    rerender(<Button variant="primary" size="sm" square dashed onClick={onClick}>go</Button>)
    expect(btn.className).toContain('ui-btn--primary')
    expect(btn.className).toContain('ui-btn--sm')
    expect(btn.className).toContain('ui-btn--square')
    expect(btn.className).toContain('ui-btn--dashed')

    fireEvent.click(btn)
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('Button: disabled blocks clicks', () => {
    const onClick = vi.fn()
    render(<Button variant="primary" disabled onClick={onClick}>add</Button>)
    fireEvent.click(screen.getByRole('button', { name: 'add' }))
    expect(onClick).not.toHaveBeenCalled()
  })

  it('Button: ghost active carries is-active, and ui.css styles it (jsdom computes no CSS — source-level guard)', () => {
    render(<Button variant="ghost" active aria-label="Tu">Tu</Button>)
    expect(screen.getByLabelText('Tu').className).toContain('is-active')

    // the rule picker's chips/presets are ghost buttons whose lit state is the
    // ONLY signal of what a series edit would save — a missing rule here made
    // active options indistinguishable from idle ones (2026-11-09 report)
    const css = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'components', 'ui', 'ui.css'),
      'utf8',
    )
    expect(css).toMatch(/\.ui-btn--ghost\.is-active\s*\{[^}]*var\(--accent-soft\)/)
  })

  it('every :hover style lives inside @media (hover: hover) — touch must only ever paint true state', () => {
    // a touch device applies :hover on an element's FIRST tap and keeps it
    // until the next tap; painted hover ≡ active fill made the rule picker's
    // toggles look one press behind (2026-11-09 report). jsdom computes no
    // CSS, so this is a brace-aware source scan of both stylesheets.
    const cssOutsideMedia = (file: string) => {
      const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', file), 'utf8')
        .replace(/\/\*[^]*?\*\//g, '') // comments talk ABOUT hover; scan selectors only
      let depth = 0
      let out = ''
      for (const ch of src) {
        if (ch === '{') depth++
        else if (ch === '}') depth--
        else if (depth === 0) out += ch
      }
      return out
    }
    for (const file of ['components/ui/ui.css', 'styles.css']) {
      expect(cssOutsideMedia(file), `${file} has :hover rules outside a media block`).not.toMatch(/:hover/)
      expect(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', file), 'utf8')).toMatch(/@media \(hover: hover\)/)
    }
  })

  it('Chip: bordered by default, tones apply, count/tag are alternate shapes', () => {
    const { rerender } = render(<Chip>task</Chip>)
    const chip = screen.getByText('task')
    expect(chip.className).toBe('ui-chip ui-chip--neutral')

    rerender(<Chip tone="bad">cancelled</Chip>)
    expect(screen.getByText('cancelled').className).toContain('ui-chip--bad')

    rerender(<Chip count>3</Chip>)
    expect(screen.getByText('3').className).toContain('ui-chip--count')

    rerender(<Chip tag>#week</Chip>)
    expect(screen.getByText('#week').className).toBe('ui-tag')
  })

  it('Chip: as="button" + add is the interactive empty-slot variant (§10.34)', () => {
    const onClick = vi.fn()
    render(
      <Chip tag add as="button" onClick={onClick}>
        + tag
      </Chip>,
    )
    const el = screen.getByRole('button', { name: '+ tag' })
    expect(el.className).toBe('ui-tag ui-tag--add')
    fireEvent.click(el)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('Card: kind and states map to classes', () => {
    const { container, rerender } = render(<Card kind="task">x</Card>)
    expect(container.firstElementChild!.className).toBe('ui-card ui-card--task')

    rerender(<Card kind="task" done className="tl-card">x</Card>)
    expect(container.firstElementChild!.className).toBe('ui-card ui-card--task is-done tl-card')

    rerender(<Card cancelled dragging>x</Card>)
    const cls = container.firstElementChild!.className
    expect(cls).toContain('is-cancelled')
    expect(cls).toContain('is-dragging')
    expect(cls).not.toContain('ui-card--')

    rerender(<Card muted blocked>x</Card>)
    const cls2 = container.firstElementChild!.className
    expect(cls2).toContain('is-muted')
    expect(cls2).toContain('is-blocked')
  })

  it('Check: renders the done state and fires its label', () => {
    const onClick = vi.fn()
    const { rerender } = render(<Check aria-label="mark done" onClick={onClick} />)
    const box = screen.getByLabelText('mark done')
    expect(box.className).not.toContain('is-on')

    rerender(<Check on aria-label="mark done" onClick={onClick} />)
    expect(box.className).toContain('is-on')
    expect(box.textContent).toBe('✓')

    fireEvent.click(box)
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('Input: sizes apply and native typing works', () => {
    const { rerender } = render(<Input type="text" aria-label="title" />)
    const input = screen.getByLabelText('title')
    expect(input.className).toBe('ui-field ui-field--sm')

    rerender(<Input size="md" type="search" aria-label="title" />)
    expect(input.className).toBe('ui-field ui-field--md')

    fireEvent.change(input, { target: { value: 'hello' } })
    expect((input as HTMLInputElement).value).toBe('hello')
  })

  it('Tab: active state toggles', () => {
    const { rerender } = render(<Tab>review</Tab>)
    const tab = screen.getByRole('button', { name: 'review' })
    expect(tab.className).not.toContain('is-active')
    expect(tab.getAttribute('aria-pressed')).toBe('false')

    rerender(<Tab active>review</Tab>)
    expect(tab.className).toContain('is-active')
    expect(tab.getAttribute('aria-pressed')).toBe('true')
  })
})
