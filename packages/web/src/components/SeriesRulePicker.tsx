import { Button, Input } from './ui/index.js'
import { parsePickedRule, ruleFromPicked, nextOccurrences, weekdayCode, WEEKDAYS, WORK_WEEK, isWeekdayFill, type PickedRule } from '../lib/series.js'
import { labelDateShort } from '../lib/time.js'

const WD_SHORT: Record<string, string> = { MO: 'Mo', TU: 'Tu', WE: 'We', TH: 'Th', FR: 'Fr', SA: 'Sa', SU: 'Su' }
const WD_LONG: Record<string, string> = { MO: 'Monday', TU: 'Tuesday', WE: 'Wednesday', TH: 'Thursday', FR: 'Friday', SA: 'Saturday', SU: 'Sunday' }
const FREQ_NOUN: Record<PickedRule['freq'], [string, string]> = { daily: ['day', 'days'], weekly: ['week', 'weeks'], monthly: ['month', 'months'] }

/** The recurrence-rule picker (§10.54, §10.59, §10.60, §10.71): three cadence
 *  presets — every N days / weeks / months on the anchor's date — plus one
 *  convenience row per cadence: weekly gains a **weekdays** fill in the chip
 *  row (writes MO..FR in one tap, lights whenever the chips are exactly that
 *  set), monthly gains a shared-lead **last** row — last-<weekday> chips
 *  (BYDAY=-1<WD>) plus **day of month** (BYMONTHDAY=-1). All are fills, not
 *  modes — switching cadence resets them, the two monthly fills are mutually
 *  exclusive, and a lit-only chip tap collapses to the anchor's day-of-month.
 *  Controlled: the parent owns the rule string. A rule the presets cannot
 *  express renders read-only rather than being misrepresented. The preview
 *  line is the same math the server will expand. */
export function SeriesRulePicker({
  rule,
  onChange,
  anchorDay,
}: {
  rule: string
  onChange: (rule: string) => void
  anchorDay: string
}) {
  const parsed = parsePickedRule(rule)
  if (!parsed) {
    return (
      <p className="series-rule series-rule--custom">
        custom rule <code>{rule}</code> — the presets can't express it (edit via CLI)
      </p>
    )
  }
  // a weekly rule without BYDAY recurs on the anchor's weekday — surface it
  const view: PickedRule = parsed.byday.length || parsed.freq !== 'weekly' ? parsed : { ...parsed, byday: [weekdayCode(anchorDay)] }
  const set = (next: PickedRule) => onChange(ruleFromPicked(next))

  const toggleDay = (code: string) => {
    if (view.byday.includes(code)) {
      if (view.byday.length === 1) return // keep at least one weekday picked
      set({ ...view, byday: view.byday.filter((d) => d !== code) })
    } else {
      set({ ...view, byday: [...view.byday, code] })
    }
  }

  const toggleLastDay = (code: string) => {
    const cur = view.lastByday ?? []
    if (cur.includes(code)) {
      // tapping the only lit chip collapses to the anchor's day-of-month — a
      // tap on an already-lit control must do something visible (§10.61)
      if (cur.length === 1) set({ ...view, byday: [], last: false, lastByday: [] })
      else set({ ...view, lastByday: cur.filter((d) => d !== code) })
    } else {
      set({ ...view, byday: [], last: false, lastByday: [...cur, code] })
    }
  }

  const preview = nextOccurrences(view, anchorDay, 3)
  const noun = FREQ_NOUN[view.freq][view.interval > 1 ? 1 : 0]
  return (
    <div className="series-rule">
      <span className="series-rule-lead">every</span>
      <Input
        type="number"
        size="sm"
        min={1}
        max={999}
        className="series-interval"
        aria-label="repeat interval"
        value={view.interval}
        onChange={(e) => {
          const n = Number(e.target.value)
          if (Number.isInteger(n) && n >= 1) set({ ...view, interval: Math.min(n, 999) })
        }}
      />
      <span className="series-rule-noun">{noun}</span>
      <span className="series-freq" role="group" aria-label="repeat cadence">
        <Button size="xs" variant="ghost" active={view.freq === 'daily'} aria-label="repeats daily" onClick={() => set({ freq: 'daily', interval: view.interval, byday: [] })}>
          daily
        </Button>
        <Button size="xs" variant="ghost" active={view.freq === 'weekly'} aria-label="repeats weekly" onClick={() => set({ freq: 'weekly', interval: view.interval, byday: view.byday.length ? view.byday : [weekdayCode(anchorDay)] })}>
          weekly
        </Button>
        <Button size="xs" variant="ghost" active={view.freq === 'monthly'} aria-label="repeats monthly" onClick={() => set({ freq: 'monthly', interval: view.interval, byday: [] })}>
          monthly
        </Button>
      </span>
      {view.freq === 'weekly' && (
        <span className="series-weekdays" role="group" aria-label="repeat on weekdays">
          <Button
            size="xs"
            variant="ghost"
            className="series-weekfill"
            active={isWeekdayFill(view)}
            // a lit fill collapses to the anchor's single weekday — a tap on an
            // already-lit control must do something visible (§10.59's collapse,
            // lost when the preset became a fill in §10.60)
            onClick={() =>
              set(isWeekdayFill(view) ? { ...view, byday: [weekdayCode(anchorDay)] } : { ...view, byday: [...WORK_WEEK] })
            }
          >
            weekdays
          </Button>
          {WEEKDAYS.map((code) => (
            <Button key={code} size="xs" variant="ghost" active={view.byday.includes(code)} aria-label={WD_LONG[code]} onClick={() => toggleDay(code)}>
              {WD_SHORT[code]}
            </Button>
          ))}
        </span>
      )}
      {view.freq === 'monthly' && (
        <span className="series-weekdays" role="group" aria-label="monthly options">
          <span className="series-rule-lead">last</span>
          {WEEKDAYS.map((code) => (
            <Button key={code} size="xs" variant="ghost" active={(view.lastByday ?? []).includes(code)} aria-label={WD_LONG[code]} onClick={() => toggleLastDay(code)}>
              {WD_SHORT[code]}
            </Button>
          ))}
          <Button
            size="xs"
            variant="ghost"
            active={view.last}
            onClick={() => set(view.last ? { ...view, byday: [], last: false, lastByday: [] } : { ...view, byday: [], lastByday: [], last: true })}
          >
            day of month
          </Button>
        </span>
      )}
      <p className="series-preview" aria-label="upcoming occurrences preview">
        next: {preview.map((d) => labelDateShort(d)).join(' · ')}
      </p>
    </div>
  )
}
