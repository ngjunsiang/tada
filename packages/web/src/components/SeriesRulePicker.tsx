import { Button, Input } from './ui/index.js'
import { parsePickedRule, ruleFromPicked, nextOccurrences, weekdayCode, WEEKDAYS, WORK_WEEK, isEveryWeekday, type PickedRule } from '../lib/series.js'
import { labelDateShort } from '../lib/time.js'

const WD_SHORT: Record<string, string> = { MO: 'Mo', TU: 'Tu', WE: 'We', TH: 'Th', FR: 'Fr', SA: 'Sa', SU: 'Su' }
const WD_LONG: Record<string, string> = { MO: 'Monday', TU: 'Tuesday', WE: 'Wednesday', TH: 'Thursday', FR: 'Friday', SA: 'Saturday', SU: 'Sunday' }
const FREQ_NOUN: Record<PickedRule['freq'], [string, string]> = { daily: ['day', 'days'], weekly: ['week', 'weeks'], monthly: ['month', 'months'] }

/** The recurrence-rule picker (§10.54, §10.59): four presets — every N days /
 *  the work week (weekdays) / weeks with weekday chips / months on the
 *  anchor's date — serialized to the RRULE text the core stores. The weekdays
 *  preset is plain weekly+BYDAY, so it lights up on that exact shape (however
 *  the rule was written) and degrades to weekly the moment anything drifts.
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
        <Button size="xs" variant="ghost" active={isEveryWeekday(view)} aria-label="repeats on weekdays" onClick={() => set({ freq: 'weekly', interval: 1, byday: [...WORK_WEEK] })}>
          weekdays
        </Button>
        <Button
          size="xs"
          variant="ghost"
          active={view.freq === 'weekly' && !isEveryWeekday(view)}
          aria-label="repeats weekly"
          // leaving the weekdays preset lands on the anchor's single weekday
          onClick={() => set({ freq: 'weekly', interval: view.interval, byday: isEveryWeekday(view) || !view.byday.length ? [weekdayCode(anchorDay)] : view.byday })}
        >
          weekly
        </Button>
        <Button size="xs" variant="ghost" active={view.freq === 'monthly'} aria-label="repeats monthly" onClick={() => set({ freq: 'monthly', interval: view.interval, byday: [] })}>
          monthly
        </Button>
      </span>
      {view.freq === 'weekly' && (
        <span className="series-weekdays" role="group" aria-label="repeat on weekdays">
          {WEEKDAYS.map((code) => (
            <Button key={code} size="xs" variant="ghost" active={view.byday.includes(code)} aria-label={WD_LONG[code]} onClick={() => toggleDay(code)}>
              {WD_SHORT[code]}
            </Button>
          ))}
        </span>
      )}
      <p className="series-preview" aria-label="upcoming occurrences preview">
        next: {preview.map((d) => labelDateShort(d)).join(' · ')}
      </p>
    </div>
  )
}
