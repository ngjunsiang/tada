import { useEffect, useState } from 'react'
import { Button, Chip, Input } from './ui/index.js'
import { useTadaMutation } from '../hooks.js'
import { api } from '../lib/api.js'
import { parseTagTokens } from '../lib/tags.js'

/** The launcher's "add floating task" view (§10.39) and the Android share
 *  target's landing card (§10.43): the frame's add form as a stackable card —
 *  same mutation, same #tag parsing — so the shortcut opens straight into
 *  typing, a shared text arrives prefilled, and add or cancel pops back to
 *  whatever was underneath. A defined seed (a share) sets or swaps the draft;
 *  an undefined one (launcher tap) never touches it. */
export function AddFloating({
  variant = 'modal',
  seed,
  onClose,
}: {
  variant?: 'modal' | 'panel'
  seed?: string
  onClose: () => void
}) {
  const [title, setTitle] = useState(seed ?? '')
  useEffect(() => {
    if (seed !== undefined) setTitle(seed)
  }, [seed])
  const parsed = parseTagTokens(title)
  const add = useTadaMutation(
    (input: { title: string; tags: string[] }) => api.add({ title: input.title, tags: input.tags }),
    'added — floating in the frame',
  )

  const submit = () => {
    if (!parsed.title.trim() || add.isPending) return
    add.mutate({ title: parsed.title, tags: parsed.tags }, { onSuccess: onClose })
  }

  const body = (
    <>
      <header className="detail-head">
        <Chip tone="accent">afloat</Chip>
        <Button size="sm" square className="detail-close" aria-label="close add view" onClick={onClose}>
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
