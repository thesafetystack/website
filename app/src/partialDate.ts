// Dates at three different granularities, kept apart on purpose.
//
// Two date sources meet on the model page and neither is a timestamp:
//
//  - Catalogue lifecycle dates (`released`, `announced`) are PartialDate strings — "2024",
//    "2024-03", "2024-03-11" — and the granularity IS information (contracts.ts keeps them verbatim
//    for exactly that reason): pretending they are all days would invent precise release days.
//  - `DocRow.d` is a full ISO day where the release's `published_precision` is `day`, the bare year
//    where it is `year_inferred` (the providers' 1 January placeholder, 2,432 documents in release
//    2026-11-22), and null where it is unknown. The timeline renders the year-only ones across their
//    year rather than stacking them on the 1 January gridline, where they would read as a New Year
//    publication spike.
//
// Everything here is pure and total: an unparseable string returns null and the caller counts it,
// because a verification tool must not silently drop a date it did not understand.

export type Granularity = 'year' | 'month' | 'day'

export interface PartialDate {
  /** the string exactly as stored — what a reader should be shown */
  text: string
  year: number
  /** 1..12; null at year granularity */
  month: number | null
  /** 1..31; null above day granularity */
  day: number | null
  gran: Granularity
  /** decimal year of the first instant the string covers */
  start: number
  /** decimal year of the first instant AFTER it — `[start, end)` is the interval the string names,
   *  a whole year for "2024" and one day for "2024-03-11". The width is what a timeline draws when
   *  it draws granularity honestly. */
  end: number
}

/** `YYYY`, `YYYY-MM` or `YYYY-MM-DD` and nothing else. No `YYYY/MM`, no `Jan 2024`, no time part:
 *  the pipeline emits ISO or nothing, and a lenient parser here would hide a format drift. */
const PARTIAL = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

export function daysInYear(year: number): number {
  return isLeapYear(year) ? 366 : 365
}

export function daysInMonth(year: number, month: number): number {
  return month === 2 && isLeapYear(year) ? 29 : MONTH_DAYS[month - 1]
}

/** 1-based day of the year. */
export function dayOfYear(year: number, month: number, day: number): number {
  let n = day
  for (let m = 1; m < month; m++) n += daysInMonth(year, m)
  return n
}

/** Decimal year of the START of the given day — the x coordinate of a date on a year axis. Leap
 *  years divide by 366, so a day keeps its position in the year rather than drifting by a day every
 *  four years. */
export function decimalYear(year: number, month = 1, day = 1): number {
  return year + (dayOfYear(year, month, day) - 1) / daysInYear(year)
}

/** Parse a PartialDate, or null if the string is not one. Out-of-range parts (month 13, 30 February)
 *  are rejected rather than normalised — a normalising parser turns bad data into plausible data. */
export function parsePartialDate(text: string | null | undefined): PartialDate | null {
  if (!text) return null
  const m = PARTIAL.exec(text.trim())
  if (!m) return null
  const year = Number(m[1])
  if (m[2] === undefined) {
    return { text, year, month: null, day: null, gran: 'year', start: year, end: year + 1 }
  }
  const month = Number(m[2])
  if (month < 1 || month > 12) return null
  if (m[3] === undefined) {
    return {
      text,
      year,
      month,
      day: null,
      gran: 'month',
      start: decimalYear(year, month, 1),
      end: month === 12 ? year + 1 : decimalYear(year, month + 1, 1),
    }
  }
  const day = Number(m[3])
  if (day < 1 || day > daysInMonth(year, month)) return null
  const start = decimalYear(year, month, day)
  return { text, year, month, day, gran: 'day', start, end: start + 1 / daysInYear(year) }
}

/** How to say a granularity out loud next to the raw string ("2024-03 (month)"). Day granularity
 *  gets nothing: the string already reads as a day. */
export function granularityNote(d: PartialDate): string {
  return d.gran === 'day' ? '' : `${d.gran} granularity`
}

/** One document placed on the time axis.
 *
 *  `yearOnly` is a date coarser than a day (in the rows: a year-inferred date, stored as the bare
 *  year). `interval` is then the span the date covers, which is what the caller spreads the dot
 *  across. */
export interface PubPoint {
  date: PartialDate
  yearOnly: boolean
  /** `[start, end)` in decimal years — one day for a day, the whole year for a year */
  interval: [number, number]
}

/** Place a `DocRow.d` value. Null (undated documents) and unparseable strings both return null; the
 *  caller reports the count instead of dropping them silently. A real 1 January publication day is
 *  a day like any other: the release says which dates are year-only. */
export function pubPoint(text: string | null | undefined): PubPoint | null {
  const date = parsePartialDate(text)
  if (!date) return null
  return { date, yearOnly: date.gran !== 'day', interval: [date.start, date.end] }
}

/** Deterministic 0..1 from a string — the spread of a year-granularity dot inside its year band.
 *  Keyed on the doc id rather than the row index (strata's `jit` uses the index) so a dot does not
 *  jump when the list is filtered or re-sorted; the same doc sits in the same place every render.
 *  FNV-1a, 32-bit. */
export function spreadOf(key: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h / 0x100000000
}
