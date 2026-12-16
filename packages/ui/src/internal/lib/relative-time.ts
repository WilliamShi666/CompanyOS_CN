/** The long-form options every build/audit "age" stamp shares. */
export const LONG_AGO = { style: 'long', empty: '—', zero: 'minute' } as const;

const MAX_FORMATTER_CACHE = 32;
const rtfCache = new Map<string, Intl.RelativeTimeFormat>();
const dateCache = new Map<string, Intl.DateTimeFormat>();

function getRelativeTimeFormat(
  locale: string,
  numeric: 'auto' | 'always',
  style: Intl.RelativeTimeFormatStyle,
): Intl.RelativeTimeFormat {
  const key = `${locale}\u0000${numeric}\u0000${style}`;
  let cached = rtfCache.get(key);
  if (cached) return cached;
  if (rtfCache.size >= MAX_FORMATTER_CACHE) {
    const oldest = rtfCache.keys().next().value;
    if (oldest !== undefined) rtfCache.delete(oldest);
  }
  cached = new Intl.RelativeTimeFormat(locale, { numeric, style });
  rtfCache.set(key, cached);
  return cached;
}

function getShortDateFormat(locale: string): Intl.DateTimeFormat {
  let cached = dateCache.get(locale);
  if (cached) return cached;
  if (dateCache.size >= MAX_FORMATTER_CACHE) {
    const oldest = dateCache.keys().next().value;
    if (oldest !== undefined) dateCache.delete(oldest);
  }
  cached = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' });
  dateCache.set(locale, cached);
  return cached;
}

/**
 * Short "how long ago" label — `just now`, `12m ago`, `3h ago`, `11d ago`, then
 * an absolute date past a month. A future timestamp (a key expiry, a scheduled
 * run) counts down the same ladder: `in 5m`, `in 23h`, `in 1d`, then the date.
 *
 * Age is not decoration on a status: an error with no timestamp reads as "now",
 * which is how an 11-day-old build failure passed for a live one. Anything that
 * shows a past event shows its age — and an expiry that has not happened yet
 * must not read as if it already had.
 */
export function relativeTime(
  t?: string | number | null,
  locale = 'en',
  now = Date.now(),
  options: {
    style?: Intl.RelativeTimeFormatStyle;
    empty?: string;
    zero?: 'second' | 'minute';
  } = {},
): string {
  if (!t) return options.empty ?? '';
  const then = typeof t === 'string' ? +new Date(t) : t;
  if (!Number.isFinite(then)) return options.empty ?? '';
  const m = ((now - then) / 60000) | 0;
  const style = options.style ?? 'narrow';
  if (m === 0) {
    // Within a minute of `now`. A fresh past stamp reads "just now"; an
    // imminent expiry still counts down — "in 1m" — because a key that stops
    // working in thirty seconds is not "just now" anything.
    if (then > now) {
      return getRelativeTimeFormat(locale, 'always', style).format(1, 'minute');
    }
    return !options.zero && locale.toLowerCase().startsWith('en')
      ? 'just now'
      : getRelativeTimeFormat(locale, 'auto', style).format(0, options.zero ?? 'second');
  }
  // `numeric: 'auto'` for the past ("yesterday", "5m ago"); `always` for the
  // future so a one-day-out expiry reads "in 1d", not Intl's "tomorrow" —
  // an expiry is a countdown the same way an age is an age.
  const rtf = getRelativeTimeFormat(locale, m < 0 ? 'always' : 'auto', style);
  if (Math.abs(m) < 60) return rtf.format(-m, 'minute');
  const h = (m / 60) | 0;
  if (Math.abs(h) < 24) return rtf.format(-h, 'hour');
  const d = (h / 24) | 0;
  if (d > -30 && d < 30) return rtf.format(-d, 'day');
  return getShortDateFormat(locale).format(then);
}
