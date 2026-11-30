import { useEffect, useRef, useState } from 'react'
import { Button, Chip, Input } from './ui/index.js'
import { useTadaMutation } from '../hooks.js'
import { api } from '../lib/api.js'
import { parseTagTokens } from '../lib/tags.js'

/** The draft survives a reload (§10.70 — e.g. a session-expiry login bounce
 *  mid-capture): only an explicit close (discard intent) or a successful add
 *  (consumed) clears it. */
const DRAFT_KEY = 'tada-add-draft'

/** The launcher's "add floating task" view (§10.39) and the Android share
 *  target's landing card (§10.43): the frame's add form as a stackable card —
 *  same mutation, same #tag parsing — so the shortcut opens straight into
 *  typing, a shared text arrives prefilled, and add or cancel pops back to
 *  whatever was underneath. A defined seed (a share) sets or swaps the draft;
 *  an undefined one (launcher tap) restores the persisted draft.
 *
 *  §10.70 keyboard: Android won't raise the IME from the load-time autoFocus
 *  (no in-page user activation at launch) — the first tap anywhere IS the
 *  gesture, so the modal variant focuses the input inside it and typing lands
 *  in the card. On desktop the panel variant keeps plain autoFocus (a
 *  click-to-focus would steal focus back from the timeline). */
export function AddFloating({
  variant = 'modal',
  seed,
  onClose,
}: {
  variant?: 'modal' | 'panel'
  seed?: string
  onClose: () => void
}) {
  const [title, setTitle] = useState(() => seed ?? localStorage.getItem(DRAFT_KEY) ?? '')
  useEffect(() => {
    if (seed !== undefined) setTitle(seed)
  }, [seed])
  useEffect(() => {
    localStorage.setItem(DRAFT_KEY, title)
  }, [title])
  const parsed = parseTagTokens(title)
  const add = useTadaMutation(
    (input: { title: string; tags: string[] }) => api.add({ title: input.title, tags: input.tags }),
    'added — floating in the frame',
  )

  const inputRef = useRef<HTMLInputElement>(null)
  // §10.70: one-shot tap-anywhere focus — the first click on the page opens
  // the keyboard with the caret already in the input. Clicks that unmount the
  // card (close ×) resolve first in React's handler, leaving this a no-op.
  useEffect(() => {
    if (variant !== 'modal') return
    const focus = () => inputRef.current?.focus()
    document.addEventListener('click', focus, { once: true })
    return () => document.removeEventListener('click', focus)
  }, [variant])

  const close = () => {
    localStorage.removeItem(DRAFT_KEY)
    onClose()
  }

  const submit = () => {
    if (!parsed.title.trim() || add.isPending) return
    add.mutate({ title: parsed.title, tags: parsed.tags }, { onSuccess: close })
  }

  const body = (
    <>
      <header className="detail-head">
        <Chip tone="accent">afloat</Chip>
        <Button size="sm" square className="detail-close" aria-label="close add view" onClick={close}>
          ×
        </Button>
      </header>
      <form
        className="add-form add-form--view"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <Input
          ref={inputRef}
          autoFocus
          type="text"
          size="md"
          placeholder="add a floating item…"
          aria-label="new floating item"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <Button variant="primary" type="submit" disabled={!parsed.title.trim()}>
          add
        </Button>
      </form>
      <p className="add-view-hint">#tag adds tags · lands in the floating frame</p>
    </>
  )

  return (
    <div className={variant === 'panel' ? 'add-view' : 'overlay'} role="dialog" aria-label="add floating item">
      <div className={`detail-card${variant === 'panel' ? ' detail-card--panel' : ' detail-card--add'}`}>{body}</div>
    </div>
  )
}
