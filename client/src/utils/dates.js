/** Date helpers for event forms and lists, in the viewer's local time zone. */

const pad = (n) => String(n).padStart(2, '0')

/** Date → value for <input type="datetime-local"> (local time, minute precision). */
export function toLocalInput(date) {
  const d = new Date(date)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** <input type="datetime-local"> value → ISO 8601 with offset, or null if empty or invalid. */
export function fromLocalInput(value) {
  if (!value) return null
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/** "Thu 20 Nov, 10:00 – 13:00", or with both dates when it spans days. */
export function formatRange(startsAt, endsAt, locale) {
  const s = new Date(startsAt)
  const e = new Date(endsAt)
  const day = { weekday: 'short', day: 'numeric', month: 'short' }
  const time = { hour: '2-digit', minute: '2-digit' }
  const sameDay = s.toDateString() === e.toDateString()
  const startText = `${s.toLocaleDateString(locale, day)}, ${s.toLocaleTimeString(locale, time)}`
  const endText = sameDay ? e.toLocaleTimeString(locale, time) : `${e.toLocaleDateString(locale, day)}, ${e.toLocaleTimeString(locale, time)}`
  return `${startText} – ${endText}`
}
