import type { AuditChange, AuditValue } from '../audit/admin-audit.service';

/**
 * Codes in words, for the sentences the server stores (audit entries, proposal summaries): an entry can never be edited, so
 * it must read well as it is written. The codes themselves stay in an entry's `changes`. Pure; O(length of the text).
 */

/** "NO_ACTION" to "No action". */
export function inWords(code: string): string {
  const text = code.replaceAll('_', ' ').toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A sentence that carries codes: "…: name_mismatch, UNKNOWN_CUSTOMER." Only a word with an underscore is taken for one. */
export const codesInWords = (sentence: string): string =>
  sentence.replace(/\b[A-Za-z]+(?:_[A-Za-z]+)+\b/g, (code) =>
    code.replaceAll('_', ' ').toLowerCase(),
  );

const LAGOS = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Lagos',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** "31 Dec 2026 at 13:00 Lagos time": the days of the admin are those of Lagos. */
export function lagosTime(time: Date): string {
  const part = Object.fromEntries(
    LAGOS.formatToParts(time).map(({ type, value }) => [type, value]),
  );
  return `${part.day} ${part.month} ${part.year} at ${part.hour}:${part.minute} Lagos time`;
}

const FIELDS: Readonly<Record<string, string>> = { dueAt: 'due date' };

function valueInWords(field: string, value: AuditValue): string {
  if (value === null) return 'none';
  return field === 'dueAt'
    ? lagosTime(new Date(String(value)))
    : inWords(String(value));
}

/** "priority from Normal to Urgent, due date from none to 31 Dec 2026 at 13:00 Lagos time". For fields that hold codes. */
export const changesInWords = (changes: readonly AuditChange[]): string =>
  changes
    .map(
      ({ field, before, after }) =>
        `${FIELDS[field] ?? field} from ${valueInWords(field, before)} to ${valueInWords(field, after)}`,
    )
    .join(', ');
