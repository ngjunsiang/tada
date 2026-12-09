import { useEffect, useState } from 'react'
import type { Item } from '@tada/core'
import { Button, Check, Chip, Input } from './ui/index.js'
import { SeriesRulePicker } from './SeriesRulePicker.js'
import { ruleFromPicked, weekdayCode } from '../lib/series.js'
import { useDoneMutation, useShow, useTadaMutation, useTags } from '../hooks.js'
import { openDetail } from '../lib/detail.js'
import { itemHref } from '../lib/launch.js'
import { openPick } from '../lib/pick.js'
import { reportError, reportInfo } from '../lib/toast.js'
import { confirmBlockedDone } from '../lib/confirm.js'
import { linkify } from '../lib/links.js'
import { hhmm, isPastDay, isPastStart, labelDate, labelDateShort, nowLocal, relDay, todayLocal } from '../lib/time.js'
import { parseTagTokens, suggestTags } from '../lib/tags.js'

/** Naive "2026-10-13T09:16" → "Tue 2026-10-13 · 09:16". */
const stamp = (naive: string) => `${labelDate(naive.slice(0, 10))} · ${hhmm(naive)}`

function Meta({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="meta-row">
      <span className="meta-label">{label}</span>
      <span className="meta-value">{children}</span>
    </div>
  )
}

/** Free text with its https:// URLs turned into links (§10.67) — the detail
 *  card's title and notes; rows stay plain (their tap opens this card). */
function LinkText({ text }: { text: string }) {
  return (
    <>
      {linkify(text).map((p, i) =>
        typeof p === 'string' ? (
          p
        ) : (
          <a key={i} href={p.url} target="_blank" rel="noopener noreferrer">
            {p.url}
          </a>
        ),
      )}
    </>
  )
}

function detailMeta(item: Item, series?: Item | null) {
  const rows: [string, React.ReactNode][] = []
  if (item.recurrenceRule) rows.push(['repeats', <code key="rr">{item.recurrenceRule}</code>])
  if (item.start)
    rows.push(['scheduled', `${labelDate(item.start.slice(0, 10))} ${hhmm(item.start)} · ${item.duration ?? 'PT1H'}`])
  if (item.completedAt) rows.push(['completed', stamp(item.completedAt)])
  if (item.appearAfter) rows.push(['hidden until', item.appearAfter])
  if (item.recurrenceOf) {
    rows.push([
      'occurrence of',
      series === null ? (
        <span key="ro" className="chain-missing" title={item.recurrenceOf}>
          (missing series)
        </span>
      ) : (
        <span key="ro">
          <button
            type="button"
            className="meta-link"
            title="open the series template"
            onClick={() => openDetail(series ? series.uid : item.recurrenceOf!)}
          >
            {series ? `↻ ${series.title}` : <code>{item.recurrenceOf}</code>}
          </button>
          {series?.status === 'cancelled' && <span className="chain-state"> ended</span>}
        </span>
      ),
    ])
  }
  rows.push(['created', stamp(item.createdAt)])
  rows.push(['updated', stamp(item.updatedAt)])
  rows.push(['zone', item.timeZone])
  return rows
}

/** ISO duration → the shorthand the schedule inputs accept, e.g. PT45M → 45m. */
function durShort(iso: string): string {
  const m = iso.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/)
  if (!m) return iso
  const out = `${m[1] ? `${m[1]}d` : ''}${m[2] ? `${m[2]}h` : ''}${m[3] ? `${m[3]}m` : ''}`
  return out || iso
}

/** The item log's entries (§10.56): midnight-float recoveries and reschedule
    moves, merged oldest-first — both trails carry a naive local timestamp to
    sort by (a recovery's is the missed slot it floated out of). */
function logEntries(item: Item) {
  return [
    ...item.recoveries.map((r, i) => ({
      ts: r.scheduledStart,
      row: (
        <div className="meta-row" key={`rec-${i}`}>
          <span className="meta-label">↩ was</span>
          <span className="meta-value">
            {labelDate(r.date)} {r.scheduledStart.slice(11, 16)}
          </span>
        </div>
      ),
    })),
    ...item.reschedules.map((r, i) => ({
      ts: r.at,
      row: (
        <div className="meta-row" key={`res-${i}`}>
          <span className="meta-label">→</span>
          <span className="meta-value">
            {labelDateShort(r.from.slice(0, 10))} {hhmm(r.from)} → {labelDateShort(r.to.slice(0, 10))}{' '}
            {hhmm(r.to)} <span className="zone">(moved {stamp(r.at)})</span>
          </span>
        </div>
      ),
    })),
  ].sort((a, b) => a.ts.localeCompare(b.ts))
}

export function ItemDetail({
  uid,
  dates,
  onClose,
  variant = 'modal',
}: {
  uid: string
  dates?: string[]
  onClose: () => void
  /** modal = fixed overlay dialog · panel = inline column for the timeline's side panel */
  variant?: 'modal' | 'panel'
}) {
  const q = useShow(uid)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [editing, setEditing] = useState(false)
  const [editTitle, setEditTitle] = useState('')
  const [editNotes, setEditNotes] = useState('')
  // series-template edit fields (§10.54) — seeded only when the card is a template
  const [editRule, setEditRule] = useState('FREQ=WEEKLY;INTERVAL=1')
  const [editStart, setEditStart] = useState(todayLocal())
  const [editTime, setEditTime] = useState('09:00')
  const [editDur, setEditDur] = useState('1h')
  const [editNotify, setEditNotify] = useState(false)
  const [newTag, setNewTag] = useState('')
  const [addingTag, setAddingTag] = useState(false)
  const [hiTag, setHiTag] = useState(0)
  const [addingFollowon, setAddingFollowon] = useState(false)
  const [newFollowon, setNewFollowon] = useState('')
  const [when, setWhen] = useState('09:00')
  const [dur, setDur] = useState('1h')
  // one day input feeds both actions — the button names its effect
  // (schedule adds the time row, defer uses the bare date)
  const [schedDate, setSchedDate] = useState(dates?.[0] ?? todayLocal())
  // make-recurring (§10.55): the item becomes the new series' first occurrence.
  // The anchor slot IS the schedule section's slot (schedDate/when/dur above) —
  // no duplicate inputs; the form renders its own day/time/duration row only
  // when there is no schedule section to share (events).
  const [makingRecurring, setMakingRecurring] = useState(false)
  const [mrRule, setMrRule] = useState('FREQ=WEEKLY;INTERVAL=1')

  // done from the card (§10.65): one tap, same optimistic op the row check
  // uses — the done chip lights up in place and the card stays open (unlike
  // cancel, done isn't leaving the item; you can keep acting on the card)
  const done = useDoneMutation()
  const cancel = useTadaMutation((ref: string) => ({ op: 'cancel', args: { ref } }), 'removed from frame — kept in history as cancelled')
  // ending a series (§10.54) hits the same op, but the story it tells differs
  const endSeries = useTadaMutation((ref: string) => ({ op: 'cancel', args: { ref } }), 'series ended — future occurrences stop, history stays')
  const schedule = useTadaMutation((input: { ref: string; when: string; duration?: string }) => ({
    op: 'schedule',
    args: input.duration ? { ref: input.ref, when: input.when, duration: input.duration } : { ref: input.ref, when: input.when },
  }))
  const unschedule = useTadaMutation((ref: string) => ({ op: 'unschedule', args: { ref } }), 'unscheduled — back in the floating frame')
  const defer = useTadaMutation((input: { ref: string; date: string }) => ({ op: 'defer', args: input }))
  const notify = useTadaMutation((input: { ref: string; on?: boolean }) => ({
    op: 'notify',
    args: input.on === undefined ? { ref: input.ref } : { ref: input.ref, on: input.on },
  }))
  const edit = useTadaMutation(
    (input: { ref: string; title?: string; notes?: string; recurrenceRule?: string; start?: string; duration?: string; notify?: boolean }) => {
      const { ref, ...fields } = input
      return { op: 'edit', args: { ref, ...fields } }
    },
    'saved',
  )
  // make recurring (§10.55): one op creates the template and stamps this item
  // as its first occurrence — the created card opening on top is not used
  // here; the refetch wave lights up the "occurrence of" meta on THIS card
  const makeRecurring = useTadaMutation(
    (input: { item: Item; rrule: string; start: string; duration?: string }) => ({
      op: 'add',
      args: {
        title: input.item.title,
        ...(input.item.notes !== undefined ? { notes: input.item.notes } : {}),
        tags: input.item.tags,
        ...(input.item.notify ? { notify: true } : {}),
        start: input.start,
        ...(input.duration ? { duration: input.duration } : {}),
        rrule: input.rrule,
        adopt: input.item.uid,
      },
    }),
    'recurring — this card is now its first occurrence',
  )
  // chips update in place via the refetch wave, so no toast here
  const tag = useTadaMutation((input: { ref: string; action: 'add' | 'remove'; tag: string }) => ({ op: 'tag', args: input }))
  // the created card opening on top of the stack is the confirmation — no
  // toast; Escape unwinds back to this card
  const addFollowon = useTadaMutation(
    (input: { ref: string; title: string; tags: string[] }) => ({
      op: 'add',
      args: { title: input.title, tags: input.tags, followsFrom: input.ref },
    }),
  )
  useEffect(() => {
    const out = addFollowon.data
    if (addFollowon.isSuccess && out && out.result.type === 'item') {
      // The created item lives in the local replica already; open its card.
      openDetail(out.result.item.uid)
      setAddingFollowon(false)
      setNewFollowon('')
    }
  }, [addFollowon.isSuccess, addFollowon.data])
  // insert-between (§10.53): a new floating item takes over the follows link,
  // so this card slides one step down its own chain — same confirmation shape
  // as add follow-on (created card opens on top, no toast)
  const [insertingBetween, setInsertingBetween] = useState(false)
  const [newBetween, setNewBetween] = useState('')
  const insertBetween = useTadaMutation((input: { ref: string; title: string; tags: string[] }) => ({
    op: 'followon',
    args: { ref: input.ref, insert: input.title, tags: input.tags },
  }))
  useEffect(() => {
    const out = insertBetween.data
    if (insertBetween.isSuccess && out && out.result.type === 'item') {
      openDetail(out.result.item.uid)
      setInsertingBetween(false)
      setNewBetween('')
    }
  }, [insertBetween.isSuccess, insertBetween.data])
  // detach is one reversible click (the × on the follows row) — re-attach
  // needs only the pick flow, so no confirm step
  const followonDetach = useTadaMutation((ref: string) => ({ op: 'followon', args: { ref, detach: true } }), 'link removed')

  // the item's canonical URL (§10.41) onto the clipboard; clipboard access
  // can be missing or denied (non-secure context, permission) — the toast
  // says so instead of failing silently
  const copyLink = async (ref: string) => {
    try {
      await navigator.clipboard.writeText(itemHref(ref))
      reportInfo('link copied')
    } catch {
      reportError(new Error('could not copy — clipboard unavailable'))
    }
  }

  // a cancelled item or an ended series leaves only its history — nothing
  // left to do in the card, so close it (the toast confirms what happened)
  useEffect(() => {
    if (cancel.isSuccess || endSeries.isSuccess) onClose()
  }, [cancel.isSuccess, endSeries.isSuccess, onClose])

  // leave the edit form only once the save actually landed
  useEffect(() => {
    if (edit.isSuccess) setEditing(false)
  }, [edit.isSuccess])
  // same discipline for the make-recurring form: close only on a landed op
  // (the refetch wave brings the "occurrence of" meta onto this card)
  useEffect(() => {
    if (makeRecurring.isSuccess) setMakingRecurring(false)
  }, [makeRecurring.isSuccess])

  // prefill the scheduling inputs from the item's current slot (a deferred
  // item's slot is its appearAfter date)
  useEffect(() => {
    const it = q.data?.item
    if (!it) return
    if (it.start) {
      setWhen(it.start.slice(11, 16))
      setSchedDate(it.start.slice(0, 10))
    } else if (it.appearAfter) {
      setSchedDate(it.appearAfter.slice(0, 10))
    }
    if (it.duration) setDur(durShort(it.duration))
  }, [q.data])

  // Escape is owned by App's stack unwinder (one card per press, never while
  // typing) — a listener here would pop a second card whenever this one sits
  // under another (e.g. straight after creating a follow-on).

  const item = q.data?.item
  const isTemplate = q.data?.isTemplate
  // the unified action hub: editable, non-series tasks only (events reconcile in review)
  const canSchedule = Boolean(item && !isTemplate && item.kind === 'task' && !item.completedAt && item.status !== 'cancelled')
  // done (§10.65): the card's mirror of the row check — open non-template
  // tasks only (events reconcile in review; a template never "happens", its
  // occurrences complete individually). No source gate: imported tasks
  // complete like any other, the row check doesn't gate on source either.
  const canDone = Boolean(item && !isTemplate && item.kind === 'task' && !item.completedAt && item.status !== 'cancelled')
  // remove/end-series keeps its provenance-aware freeze: imported series
  // templates have no tada-side end (their series is mastered in TickTick —
  // plain imported items still cancel), done/cancelled are frozen outright
  const canRemove = Boolean(item && !item.completedAt && item.status !== 'cancelled' && (!isTemplate || item.source !== 'ticktick'))
  // tada-created open items and series templates (§10.54) are editable;
  // TickTick-imported ones are frozen — their content is master-owned in
  // TickTick and the sync mirror would overwrite any tada-side change
  const canEdit = Boolean(item && !item.completedAt && item.status !== 'cancelled' && item.source !== 'ticktick')
  // make recurring (§10.55): any open tada-created item that is not itself
  // already part of a series — frozen and linked items are excluded
  const canRecur = Boolean(item && !isTemplate && canEdit && item.recurrenceOf === undefined)
  const hasStart = Boolean(item?.start)
  // no-past floors (§10.66): the day boundary is the card's reactive today
  // (dates prop, midnight-tick) and the minutes come off the real clock —
  // both the input min attributes and the button guards read these
  const today = dates?.[0] ?? todayLocal()
  const now = `${today}T${nowLocal().slice(11)}`
  // follow-ons attach to items of any status — series templates are excluded
  // (they never "happen"; the chain is between concrete events)
  const canFollowon = Boolean(item && !isTemplate)
  // only the show op enriches with chain data; other item results carry none
  const followons = q.data?.followons ?? []
  // only the show op enriches a template with occurrence history (§10.62)
  const occurrences = q.data?.occurrences ?? []
  // tag picker (§10.34): suggestions come from the store's tag→count scan,
  // fetched only while the picker is open
  const tagsQ = useTags(addingTag)
  const tagSuggestions = suggestTags(tagsQ.data?.counts ?? {}, item?.tags ?? [], newTag)
  // §10.74: completing while the chain predecessor is still open asks first —
  // the same confirm the timeline row checks route through (UI-only; core's
  // done stays permissive)
  const predecessor = q.data?.predecessor
  const predOpen = Boolean(predecessor && predecessor.completedAt === undefined && predecessor.status !== 'cancelled')
  const requestDone = () => {
    if (!item) return
    if (predecessor && predOpen) {
      void confirmBlockedDone({ title: item.title, predecessor: predecessor.title }).then((ok) => {
        if (ok) done.mutate(item.uid)
      })
      return
    }
    done.mutate(item.uid)
  }

  const body = (
    <>
      <header className="detail-head">
        {item && (
          <>
            <Chip>{item.kind}</Chip>
            {item.source === 'ticktick' && <Chip>from ticktick</Chip>}
            {isTemplate && <Chip tone="accent">↻ series template</Chip>}
            {item.status === 'cancelled' && <Chip tone="bad">cancelled</Chip>}
            {item.completedAt && <Chip tone="good">done</Chip>}
            {item.focus && <Chip tone="gold">★ focus</Chip>}
          </>
        )}
        <Button size="sm" square className="detail-close" aria-label="close" onClick={onClose}>
          ×
        </Button>
      </header>
      {!item && q.isError && <div className="error-line">{String(q.error)}</div>}
      {!item && !q.isError && q.fetchStatus === 'paused' && (
        <div className="loading">offline — waiting for local data…</div>
      )}
      {!item && !q.isError && q.fetchStatus !== 'paused' && (q.isLoading || q.isPending) && (
        <div className="loading">loading…</div>
      )}
      {item && (
        <>

          {editing ? (
            <div className="detail-editline">
              <Input aria-label="edit title" value={editTitle} onChange={(e) => setEditTitle(e.target.value)} />
            </div>
          ) : (
            <div className="detail-titleline">
              {/* the done check lives left of the title (user tweak 2026-11-29) —
                  the same primitive and look as the timeline rows' check:
                  interactive while completable, a filled decoration once done */}
              {canDone ? (
                <Check aria-label="mark done" onClick={requestDone} />
              ) : (
                item.completedAt && <Check on aria-hidden="true" tabIndex={-1} />
              )}
              <h2 className="detail-title">
                <LinkText text={item.title} />
              </h2>
              {canEdit && (
                <Button
                  size="sm"
                  aria-label={isTemplate ? 'edit series' : 'edit title and notes'}
                  onClick={() => {
                    setEditTitle(item.title)
                    setEditNotes(item.notes ?? '')
                    if (isTemplate) {
                      setEditRule(item.recurrenceRule ?? 'FREQ=WEEKLY;INTERVAL=1')
                      setEditStart(item.start?.slice(0, 10) ?? todayLocal())
                      setEditTime(item.start?.slice(11, 16) ?? '09:00')
                      setEditDur(item.duration ? durShort(item.duration) : '1h')
                      setEditNotify(Boolean(item.notify))
                    }
                    setEditing(true)
                  }}
                >
                  edit
                </Button>
              )}
            </div>
          )}

          {/* tags share the title/notes freeze: imported items' tags are
              master-owned in TickTick and the sync would revert tada-side
              changes; done/cancelled stay frozen outright */}
          {(item.tags.length > 0 || canEdit) && (
            <div className="detail-tags">
              {item.tags.map((t) => (
                <Chip
                  key={t}
                  tag
                  onRemove={canEdit ? () => tag.mutate({ ref: item.uid, action: 'remove', tag: t }) : undefined}
                  removeLabel={`remove tag ${t}`}
                >
                  #{t}
                </Chip>
              ))}
              {canEdit &&
                (addingTag ? (
                  <form
                    className="detail-tagadd"
                    onBlur={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                        setAddingTag(false)
                        setNewTag('')
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowDown') {
                        e.preventDefault()
                        setHiTag((i) => Math.min(i + 1, tagSuggestions.length - 1))
                      } else if (e.key === 'ArrowUp') {
                        e.preventDefault()
                        setHiTag((i) => Math.max(i - 1, 0))
                      } else if (e.key === 'Escape') {
                        setAddingTag(false)
                        setNewTag('')
                      }
                    }}
                    onSubmit={(e) => {
                      e.preventDefault()
                      // picker-standard enter: a highlighted suggestion wins,
                      // typed free text is the fallback (the exact/prefix
                      // ranking keeps that honest)
                      const picked =
                        tagSuggestions.length > 0
                          ? tagSuggestions[Math.min(hiTag, tagSuggestions.length - 1)]
                          : newTag.trim()
                      if (!picked) return
                      tag.mutate({ ref: item.uid, action: 'add', tag: picked })
                      setNewTag('')
                      setHiTag(0)
                    }}
                  >
                    <Input
                      size="sm"
                      placeholder="add tag…"
                      aria-label="add tag"
                      value={newTag}
                      onChange={(e) => {
                        setNewTag(e.target.value)
                        setHiTag(0)
                      }}
                      autoFocus
                    />
                    {tagSuggestions.length > 0 ? (
                      <div className="tagadd-menu" role="listbox" aria-label="existing tags">
                        {tagSuggestions.map((t, i) => (
                          <button
                            key={t}
                            type="button"
                            role="option"
                            aria-selected={i === hiTag}
                            aria-label={`add tag ${t}`}
                            className={`tagadd-opt${i === Math.min(hiTag, tagSuggestions.length - 1) ? ' is-hi' : ''}`}
                            // mousedown, not click: keeps focus in the input so
                            // the blur-close never eats the pick
                            onMouseDown={(e) => {
                              e.preventDefault()
                              tag.mutate({ ref: item.uid, action: 'add', tag: t })
                              setNewTag('')
                              setHiTag(0)
                            }}
                          >
                            #{t}
                          </button>
                        ))}
                      </div>
                    ) : (
                      newTag.trim() !== '' && (
                        <div className="tagadd-menu tagadd-hint">no tags match — enter adds it</div>
                      )
                    )}
                  </form>
                ) : (
                  <Chip tag add as="button" onClick={() => setAddingTag(true)}>
                    + tag
                  </Chip>
                ))}
              {item.source === 'ticktick' && item.tags.length > 0 && (
                <span className="detail-tags-note">tags sync from ticktick</span>
              )}
            </div>
          )}

          {/* the series twin of the items freeze note: a TickTick-derived
              template's content is master-owned there (§10.26) */}
          {isTemplate && item.source === 'ticktick' && (
            <p className="detail-tags-note">series owned by ticktick — edit it there and sync</p>
          )}

          <div className="detail-meta">
            {detailMeta(item, q.data?.series).map(([label, value]) => (
              <Meta key={label} label={label}>{value}</Meta>
            ))}
            {q.data?.predecessor !== undefined ? (
              <Meta label="follows">
                {q.data.predecessor ? (
                  insertingBetween && canFollowon ? (
                    <form
                      className="detail-followadd"
                      onSubmit={(e) => {
                        e.preventDefault()
                        const { title, tags } = parseTagTokens(newBetween)
                        if (!title) return
                        insertBetween.mutate({ ref: item.uid, title, tags })
                      }}
                    >
                      <Input
                        size="sm"
                        placeholder="insert between…"
                        aria-label="new between-item title"
                        value={newBetween}
                        onChange={(e) => setNewBetween(e.target.value)}
                        autoFocus
                      />
                      <Button variant="primary" size="sm" type="submit" disabled={!parseTagTokens(newBetween).title.trim()}>
                        add
                      </Button>
                      <Button size="sm" type="button" onClick={() => { setInsertingBetween(false); setNewBetween('') }}>
                        cancel
                      </Button>
                    </form>
                  ) : (
                    <>
                      <button
                        className="meta-link"
                        title="open the item this followed on from"
                        onClick={() => openDetail(q.data!.predecessor!.uid)}
                      >
                        {q.data.predecessor.title}
                      </button>
                      {predOpen && (
                        <span className="chain-open" title="this predecessor isn't done yet">
                          not done
                        </span>
                      )}
                      {canFollowon && (
                        <button
                          className="follows-insert"
                          aria-label="insert an item between this one and what it follows"
                          title="create a floating item here in the chain — it takes over the link, and this one follows it instead"
                          onClick={() => setInsertingBetween(true)}
                        >
                          insert between…
                        </button>
                      )}
                      <button
                        className="follows-x"
                        aria-label="detach follow-on link"
                        title="detach — the item keeps its history, only the link goes"
                        onClick={() => followonDetach.mutate(item.uid)}
                      >
                        ×
                      </button>
                    </>
                  )
                ) : (
                  <>
                    <span className="chain-missing">(missing item)</span>
                    <button
                      className="follows-x"
                      aria-label="detach follow-on link"
                      title="detach — clean up the dangling link"
                      onClick={() => followonDetach.mutate(item.uid)}
                    >
                      ×
                    </button>
                  </>
                )}
              </Meta>
            ) : (
              canFollowon && (
                <Meta label="follows">
                  <button
                    className="meta-link chain-linknone"
                    title="pick an item on the timeline to link as this one's predecessor"
                    onClick={() => openPick({ direction: 'predecessor', fixedUid: item.uid, fixedTitle: item.title })}
                  >
                    link a predecessor…
                  </button>
                </Meta>
              )
            )}
          </div>

          {(followons.length > 0 || canFollowon) && (
            <div className="detail-section">
              <h4>follow-ons</h4>
              {followons.map((f) => (
                <div key={f.uid} className="meta-row">
                  <span className="meta-label">↳</span>
                  <span className="meta-value">
                    <button className="meta-link" title="open follow-on" onClick={() => openDetail(f.uid)}>
                      {f.title}
                    </button>
                    {(f.completedAt || f.status === 'cancelled') && (
                      <span className="chain-state">{f.completedAt ? ' done' : ' cancelled'}</span>
                    )}
                  </span>
                </div>
              ))}
              {canFollowon &&
                (addingFollowon ? (
                  <form
                    className="detail-followadd"
                    onSubmit={(e) => {
                      e.preventDefault()
                      const { title, tags } = parseTagTokens(newFollowon)
                      if (!title) return
                      addFollowon.mutate({ ref: item.uid, title, tags })
                    }}
                  >
                    <Input
                      size="sm"
                      placeholder="add a follow-on…"
                      aria-label="new follow-on title"
                      value={newFollowon}
                      onChange={(e) => setNewFollowon(e.target.value)}
                      autoFocus
                    />
                    <Button variant="primary" size="sm" type="submit" disabled={!parseTagTokens(newFollowon).title.trim()}>
                      add
                    </Button>
                    <Button size="sm" type="button" onClick={() => { setAddingFollowon(false); setNewFollowon('') }}>
                      cancel
                    </Button>
                  </form>
                ) : (
                  <span className="detail-followbtns">
                    <Button size="sm" aria-label="add follow-on" onClick={() => setAddingFollowon(true)}>
                      + add follow-on
                    </Button>
                    <Button
                      size="sm"
                      aria-label="link existing item"
                      title="pick an item on the timeline to link as a follow-on of this one"
                      onClick={() => openPick({ direction: 'followon', fixedUid: item.uid, fixedTitle: item.title })}
                    >
                      link an existing item…
                    </Button>
                  </span>
                ))}
            </div>
          )}

          {editing ? (
            <>
              {isTemplate && (
                <div className="detail-section">
                  <h4>series</h4>
                  <div className="act-line">
                    <div className="day-col">
                      <Input type="date" value={editStart} onChange={(e) => e.target.value && setEditStart(e.target.value)} aria-label="series start day" />
                      <span className="day-hint">{relDay(editStart)}</span>
                    </div>
                    <Input type="time" value={editTime} onChange={(e) => setEditTime(e.target.value)} aria-label="series start time" />
                    <Input type="text" className="dur" value={editDur} onChange={(e) => setEditDur(e.target.value)} title="duration, e.g. 1h, 45m" aria-label="series duration" />
                  </div>
                  <SeriesRulePicker rule={editRule} onChange={setEditRule} anchorDay={editStart} />
                  <div className="act-line">
                    <Check on={editNotify} aria-label="notify at each occurrence" onClick={() => setEditNotify((n) => !n)} />
                    <span className="act-label">notify at each occurrence</span>
                  </div>
                </div>
              )}
              <div className="detail-section">
                <h4>notes</h4>
                <textarea
                  className="ui-field detail-notes-edit"
                  aria-label="edit notes"
                  rows={5}
                  value={editNotes}
                  onChange={(e) => setEditNotes(e.target.value)}
                  placeholder="notes"
                />
                <div className="act-line">
                  <Button size="sm" onClick={() => setEditing(false)}>
                    cancel
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() =>
                      isTemplate
                        ? edit.mutate({
                            ref: item.uid,
                            title: editTitle,
                            notes: editNotes,
                            recurrenceRule: editRule,
                            start: `${editStart}T${editTime || '09:00'}`,
                            duration: editDur.trim() || undefined,
                            notify: editNotify,
                          })
                        : edit.mutate({ ref: item.uid, title: editTitle, notes: editNotes })
                    }
                  >
                    save
                  </Button>
                </div>
              </div>
            </>
          ) : item.notes ? (
            <div className="detail-section">
              <h4>notes</h4>
              <div className="notes">
                <LinkText text={item.notes} />
              </div>
            </div>
          ) : (
            <div className="detail-section">
              <div className="empty">no notes</div>
            </div>
          )}

          {canSchedule && (
            <div className="detail-section">
              <h4>schedule</h4>
              <div className="act-line">
                {/* the time floors at the current minute only while the picked day IS today — a static floor would bind to future days too */}
                <Input type="time" min={schedDate === today ? now.slice(11) : undefined} value={when} onChange={(e) => setWhen(e.target.value)} aria-label="time" />
                <Input type="text" className="dur" value={dur} onChange={(e) => setDur(e.target.value)} title="duration, e.g. 1h, 45m" aria-label="duration" />
              </div>
              <div className="act-line act-line--top">
                <div className="day-col">
                  <Input type="date" min={today} value={schedDate} onChange={(e) => e.target.value && setSchedDate(e.target.value)} aria-label="day" />
                  <span className="day-hint">{relDay(schedDate)}</span>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    const start = `${schedDate}T${when || '09:00'}`
                    // the min attributes keep the pickers honest; this guard
                    // catches typed/out-of-range/stale-picker paths (§10.66)
                    if (isPastStart(start, now)) {
                      reportError(
                        new Error(
                          isPastDay(schedDate, today)
                            ? "can't schedule into the past — pick today or later"
                            : "can't schedule into the past — pick a time later today",
                        ),
                      )
                      return
                    }
                    schedule.mutate({ ref: item.uid, when: start, duration: dur || undefined })
                  }}
                >
                  {hasStart ? 'reschedule' : 'schedule'}
                </Button>
                {hasStart ? (
                  <Button
                    size="sm"
                    aria-label="unschedule"
                    title="unschedule — back to the floating frame"
                    onClick={() => unschedule.mutate(item.uid)}
                  >
                    unschedule ↩
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    onClick={() => {
                      if (isPastDay(schedDate, today)) {
                        reportError(new Error("can't defer into the past — pick today or later"))
                        return
                      }
                      defer.mutate({ ref: item.uid, date: schedDate })
                    }}
                  >
                    defer
                  </Button>
                )}
              </div>
            </div>
          )}

          {/* scheduled items and series templates (§10.54) can opt into
              start-time notifications — a template's flag drives its virtual
              occurrence fires and is inherited by materializations */}
          {item && !item.completedAt && item.status !== 'cancelled' && item.start && (
            <div className="detail-section">
              <div className="act-line">
                <Check
                  on={Boolean(item.notify)}
                  aria-label="notify at start"
                  onClick={() => notify.mutate({ ref: item.uid, on: item.notify ? false : true })}
                />
                <span className="act-label">notify at start</span>
              </div>
            </div>
          )}

          {/* make recurring (§10.55): the item becomes the new series'
              first occurrence — the template takes its content and the
              schedule section's slot; the picker alone when that section
              is already on screen, the anchor row only for events */}
          {canRecur && !makingRecurring && (
            <div className="detail-section">
              <div className="act-line">
                <Button
                  size="sm"
                  aria-label="make recurring"
                  onClick={() => {
                    setMrRule(ruleFromPicked({ freq: 'weekly', interval: 1, byday: [weekdayCode(schedDate)] }))
                    setMakingRecurring(true)
                  }}
                >
                  ↻ make recurring…
                </Button>
              </div>
            </div>
          )}
          {canRecur && makingRecurring && (
            <div className="detail-section">
              <h4>series</h4>
              {!canSchedule && (
                <div className="act-line">
                  <div className="day-col">
                    <Input type="date" value={schedDate} onChange={(e) => e.target.value && setSchedDate(e.target.value)} aria-label="series start day" />
                    <span className="day-hint">{relDay(schedDate)}</span>
                  </div>
                  <Input type="time" value={when} onChange={(e) => setWhen(e.target.value)} aria-label="series start time" />
                  <Input type="text" className="dur" value={dur} onChange={(e) => setDur(e.target.value)} title="duration, e.g. 1h, 45m" aria-label="series duration" />
                </div>
              )}
              <SeriesRulePicker rule={mrRule} onChange={setMrRule} anchorDay={schedDate} />
              <div className="act-line">
                <Button size="sm" onClick={() => setMakingRecurring(false)}>
                  cancel
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => makeRecurring.mutate({ item, rrule: mrRule, start: `${schedDate}T${when || '09:00'}`, duration: dur.trim() || undefined })}
                >
                  make it repeat
                </Button>
              </div>
            </div>
          )}

          {/* the occurrence history (§10.62): materialized occurrences fold
              like the item log — reference at the card foot, oldest-first;
              done rows carry their check-off time, open rows stay bare.
              Hidden while the series has no materialized occurrences yet —
              upcoming ones stay on the day views. */}
          {isTemplate && occurrences.length > 0 && (
            <details className="detail-fold">
              <summary>occurrences ({occurrences.length})</summary>
              {occurrences.map((o) => (
                <div className="meta-row" key={o.uid}>
                  <span className="meta-label">↻</span>
                  <span className="meta-value">
                    {o.start ? (
                      `${labelDateShort(o.start.slice(0, 10))} ${hhmm(o.start)}`
                    ) : (
                      <span className="zone">no slot</span>
                    )}
                    {o.completedAt ? (
                      <span className="zone"> ✓ {hhmm(o.completedAt)}</span>
                    ) : o.status === 'cancelled' ? (
                      <span className="zone"> cancelled</span>
                    ) : null}
                  </span>
                </div>
              ))}
            </details>
          )}

          {/* the item log (§10.56): recovery + reschedule history is
              reference, not action — it folds into a collapsed summary at
              the card foot so the sections a card is opened for keep the
              prime slots; the count makes the log discoverable without
              spending the space */}
          {(item.recoveries.length > 0 || item.reschedules.length > 0) && (
            <details className="detail-fold">
              <summary>item log ({item.recoveries.length + item.reschedules.length})</summary>
              {logEntries(item).map((e) => e.row)}
            </details>
          )}

          <div className="detail-uid">
            <code>{item.uid}</code>
            <Button size="sm" aria-label="copy link to this item" title="copy the /i/ link to this item" onClick={() => void copyLink(item.uid)}>
              copy link
            </Button>
            {canRemove && (
              <span className="detail-actions">
                {confirmRemove ? (
                  <Button
                    size="sm"
                    onClick={() => {
                      if (isTemplate) endSeries.mutate(item.uid)
                      else cancel.mutate(item.uid)
                      setConfirmRemove(false)
                    }}
                  >
                    {isTemplate ? 'really end series' : 'really remove'}
                  </Button>
                ) : (
                  <Button size="sm" onClick={() => setConfirmRemove(true)}>
                    {isTemplate ? 'end series' : 'remove from frame'}
                  </Button>
                )}
              </span>
            )}
          </div>
        </>
      )}
    </>
  )

  if (variant === 'panel') {
    return (
      <div className="detail-card detail-card--panel" role="dialog" aria-label="item detail">
        {body}
      </div>
    )
  }

  return (
    <div className="overlay" onClick={onClose} role="presentation">
      <div className="detail-card" role="dialog" aria-label="item detail" onClick={(e) => e.stopPropagation()}>
        {body}
      </div>
    </div>
  )
}
