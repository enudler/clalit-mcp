/**
 * A list read stops at a page limit. When the portal still offers more pages, the reader says so here,
 * so no caller presents the rows it has as the whole history.
 */
import { LABS_LIST_MAX_PAGES } from "./constants.js";

export interface Truncation {
  /** dd.MM.yyyy. Omitted when no row read has a readable date. */
  oldestDateRead?: string;
}

/** A date at the start of a string (`dd.MM.yyyy` or `dd/MM/yyyy`) as a sortable number and in the portal's form. */
function readDate(value: string | undefined): { order: number; text: string } | undefined {
  const m = /^(\d{2})[./](\d{2})[./](\d{4})/.exec(value ?? "");
  return m ? { order: Number(`${m[3]}${m[2]}${m[1]}`), text: `${m[1]}.${m[2]}.${m[3]}` } : undefined;
}

function sortedDates(dates: readonly (string | undefined)[]): string[] {
  return dates
    .map(readDate)
    .filter((d) => d !== undefined)
    .sort((a, b) => a.order - b.order)
    .map((d) => d.text);
}

/** The oldest of the given dates, as dd.MM.yyyy; unreadable ones are ignored. */
export function oldestDate(dates: readonly (string | undefined)[]): string | undefined {
  return sortedDates(dates)[0];
}

/** The newest of the given dates, as dd.MM.yyyy; unreadable ones are ignored. */
export function newestDate(dates: readonly (string | undefined)[]): string | undefined {
  return sortedDates(dates).at(-1);
}

/** `{}` when not cut; otherwise the fields a caller adds to its answer. */
export function truncationFields(cut: Truncation | undefined): { truncated?: true; oldestDateRead?: string; advice?: string } {
  if (!cut) return {};
  const { oldestDateRead } = cut;
  const next = oldestDateRead
    ? `Ask for a narrower date range, for example with toDate (--to) ${oldestDateRead}, the oldest date read, to reach older entries.`
    : "Ask for a narrower date range (fromDate/toDate, --from/--to).";
  return {
    truncated: true,
    ...(oldestDateRead ? { oldestDateRead } : {}),
    advice: `Not the whole history: reading stopped at the ${LABS_LIST_MAX_PAGES}-page limit and the portal has more pages. ${next}`,
  };
}
