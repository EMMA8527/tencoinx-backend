const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
] as const;
/** Nobody verified by us is older; a date before that is a misread one. */
const MAX_AGE_YEARS = 120;

/**
 * The date of birth in a record, as YYYY-MM-DD, or null when the text does not name exactly one day. Dojah passes on each
 * country's own spelling, so the text alone must settle it:
 * - year first: 1990-05-14, 1990/05/14, or either with a time after it;
 * - a named month: 14-May-1990, 14 May 1990, May 14, 1990;
 * - day or month first, only when one reading is a real day: 14/05/1990 is, 05/06/1990 is not (6 May or 5 June), 05/05/1990
 *   is, because both readings agree.
 * Never guessed: a wrong date of birth sent to a provider names another person. Also null for a two-digit year, a day that
 * does not exist, a day after today and an age over 120. Pure, O(length).
 */
export function parseBirthDate(text: string, today: Date): string | null {
  const value = text.trim();
  const readings: (string | null)[] = [];
  let match: RegExpExecArray | null;
  if (
    (match = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?:[T ][\d:.]+Z?)?$/.exec(
      value,
    ))
  ) {
    readings.push(day(match[1], match[3], match[4]));
  } else if (
    (match = /^(\d{1,2})[-/. ]([a-z]{3,9})[-/., ]+(\d{4})$/i.exec(value))
  ) {
    readings.push(day(match[3], monthNumber(match[2]), match[1]));
  } else if ((match = /^([a-z]{3,9}) (\d{1,2}),? (\d{4})$/i.exec(value))) {
    readings.push(day(match[3], monthNumber(match[1]), match[2]));
  } else if ((match = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4})$/.exec(value))) {
    readings.push(
      day(match[4], match[3], match[1]),
      day(match[4], match[1], match[3]),
    );
  }
  const days = new Set(readings.filter((reading) => reading !== null));
  if (days.size !== 1) return null;
  const [found] = [...days];
  const latest = today.toISOString().slice(0, 10);
  const earliest = `${today.getUTCFullYear() - MAX_AGE_YEARS}-01-01`;
  return found <= latest && found >= earliest ? found : null;
}

/** "Jan" or "January", nothing in between. */
function monthNumber(name: string): string {
  const lower = name.toLowerCase();
  return String(
    MONTHS.findIndex((m) => m === lower || m.slice(0, 3) === lower) + 1,
  );
}

function day(year: string, month: string, date: string): string | null {
  const iso = `${year}-${month.padStart(2, '0')}-${date.padStart(2, '0')}`;
  const parsed = new Date(`${iso}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === iso
    ? iso
    : null;
}
