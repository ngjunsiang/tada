import { useEffect, useRef, useState } from 'react'
import { Button } from './ui/index.js'
import { SearchBar } from './SearchBar.js'

/**
 * Phone hamburger menu (§10.47): below 720px the topbar's middle search
 * column pinches the bar and its dropdown has no room, so search lives in
 * this sheet instead — a ☰ in the bar opens a full-width panel pinned just
 * below the topbar (--topbar-h holds the height), holding the same SearchBar
 * in its sheet skin. Click-outside puts it away; committing to a hit closes
 * it via SearchBar's onClose.
 */
export function MenuButton({ onGoDay }: { onGoDay: (date: string) => void }) {
  const [open, setOpen] = useState(false)
  const btnRef = useRef<HTMLButtonElement>(null)
  const sheetRef = useRef<HTMLDivElement>(null)

  // click-outside closes: anything that is neither the toggle nor in the sheet
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (!sheetRef.current?.contains(t) && !btnRef.current?.contains(t)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  return (
    <>
      <Button
        ref={btnRef}
        size="sm"
        square
        active={open}
        aria-label="menu"
        aria-expanded={open}
        title="search"
        onClick={() => setOpen((o) => !o)}
      >
        ☰
      </Button>
      {open && (
        <div className="menu-sheet" ref={sheetRef} role="dialog" aria-label="search menu">
          <SearchBar variant="sheet" onGoDay={onGoDay} onClose={() => setOpen(false)} />
        </div>
      )}
    </>
  )
}
