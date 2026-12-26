/**
 * A list read stops at a page limit, and a grid without a pager shows only one full page of a single day.
 * When there is or may be more, the reader says so here, so no caller presents the rows it has as the whole history.
 */
import { DOCUMENT_PAGE_ROWS, LABS_LIST_MAX_PAGES } from "./constants.js";
import type { FailedHospital } from "./records/types.js";

export interface Truncation {
  /** dd.MM.yyyy. Omitted when no row read has a readable date. */
  oldestDateRead?: string;
  /** A full page that could not be split, not the page limit: more rows may be hidden. */
  fullPage?: true;
  /** The single days (dd.MM.yyyy) that filled a page. Omitted for a list that is not searched by date. */
  fullDays?: string[];
  /** The page links to further pages that are not read for this list. */
  morePages?: true;
}

/** A date at the start of a string (`dd.MM.yyyy` or `dd/MM/yyyy`) as a sortable number and in the portal's form. */
function readDate(value: string | undefined): { order: number; text: string } | undefined {
  const m = /^(\d{2})[./](\d{2})[./](\d{4})/.exec(value ?? "");
  return m ? { order: Number(`${m[3]}${m[2]}${m[1]}`), text: `${m[1]}.${m[2]}.${m[3]}` } : undefined;
}

/** The readable ones of the given dates as dd.MM.yyyy, oldest first. */
export function sortedDates(dates: readonly (string | undefined)[]): string[] {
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

/** How far back a cut list can be trusted: several cut searches may have left some rows older than the date. */
export function completeBackTo(date: string): string {
  return `complete back to about ${date}; older entries may be missing`;
}

/**
 * A prescription has no date of its own, only its medicines' start dates, and one old medicine would set the
 * oldest of them. So that date says nothing about how far back the read reached, and is no `toDate` to ask with.
 */
function startDateOnly(date: string): string {
  return `${date} is only the oldest medicine start date seen, not how far back the read reached`;
}

const OVERLAPPING_RANGES = "that overlap, dropping repeated prescriptions by prescriptionNo";

/** What to say about a cut list beside the fact that it was cut; nothing for an undated list of another kind. */
export function cutNote(date: string | undefined, list?: "prescriptions"): string | undefined {
  if (list !== "prescriptions") return date ? completeBackTo(date) : undefined;
  return `${date ? `${startDateOnly(date)}; ` : ""}ask again in narrower date ranges ${OVERLAPPING_RANGES}`;
}

/** One line for a log: why the list is not, or may not be, complete. */
export function cutSummary(cut: Truncation, list?: "prescriptions"): string {
  if (cut.morePages) {
    const rest: Truncation = { ...cut };
    delete rest.morePages;
    const links = "may be more: the page links to further pages that are not read";
    return rest.fullPage ? `${cutSummary(rest, list)}; ${links}` : links;
  }
  if (cut.fullPage) return `may be more: a full page of ${DOCUMENT_PAGE_ROWS} rows${cut.fullDays ? ` on ${cut.fullDays.join(", ")}` : ""}`;
  const note = cutNote(cut.oldestDateRead, list);
  return `stopped at the page limit${note ? `, ${note}` : ""}`;
}

/** `{}` when not cut; otherwise the fields a caller adds to its answer. */
export function truncationFields(cut: Truncation | undefined, list?: "prescriptions"): { truncated?: true; oldestDateRead?: string; fullPage?: true; fullDays?: string[]; morePages?: true; advice?: string } {
  if (!cut) return {};
  if (cut.morePages && !cut.fullPage) {
    return { truncated: true, morePages: true, advice: "May be more: the page links to further pages that are not read for this list. Check Clalit Online." };
  }
  if (cut.fullPage) {
    const what = cut.fullDays ? `the search for ${cut.fullDays.join(", ")}` : "this list";
    return {
      truncated: true,
      fullPage: true,
      ...(cut.morePages ? { morePages: true as const } : {}),
      ...(cut.fullDays ? { fullDays: cut.fullDays } : {}),
      advice: `May be more: the portal shows at most ${DOCUMENT_PAGE_ROWS} rows per search, and ${what} filled them. Any further rows cannot be read here, and a narrower range will not help; check Clalit Online.`,
    };
  }
  const { oldestDateRead } = cut;
  const next =
    list === "prescriptions"
      ? `${oldestDateRead ? `oldestDateRead ${startDateOnly(oldestDateRead)}. ` : ""}Ask again in narrower date ranges (fromDate/toDate, --from/--to) ${OVERLAPPING_RANGES}.`
      : oldestDateRead
        ? `The list is ${completeBackTo(oldestDateRead)}. Ask for a narrower date range, for example with toDate (--to) ${oldestDateRead}, to reach them.`
        : "Ask for a narrower date range (fromDate/toDate, --from/--to).";
  return {
    truncated: true,
    ...(oldestDateRead ? { oldestDateRead } : {}),
    advice: `Not the whole history: reading stopped at the ${LABS_LIST_MAX_PAGES}-page limit and the portal has more pages. ${next}`,
  };
}

/** `{}` unless the list is empty without anything known saying so. */
export function unconfirmedFields(unconfirmed: boolean): { emptyUnconfirmed?: true; emptyAdvice?: string } {
  if (!unconfirmed) return {};
  return {
    emptyUnconfirmed: true,
    emptyAdvice: "No rows were found, and no 'no results' mark that is known. This does not mean there are none; check Clalit Online.",
  };
}

/** `{}` when expired prescriptions were asked for; otherwise what was left out and how to ask for it. */
export function expiredFields(includeExpired: boolean | undefined): { expiredLeftOut?: true; expiredAdvice?: string } {
  if (includeExpired) return {};
  return {
    expiredLeftOut: true,
    expiredAdvice: "Expired prescriptions were left out. Ask again with includeExpired: true (--include-expired) to see them.",
  };
}

/** `{}` when every hospital was read; otherwise the fields a caller adds to its answer. */
export function failedHospitalFields(failed: FailedHospital[] | undefined): { incomplete?: true; failedHospitals?: string[]; failedHospitalsAdvice?: string; failedHospitalsRules?: string[] } {
  if (!failed?.length) return {};
  const names = failed.map((h) => h.name);
  const rules = [...new Set(failed.flatMap((h) => (h.rule ? [h.rule] : [])))];
  return {
    incomplete: true,
    failedHospitals: names,
    failedHospitalsAdvice: `Not complete: Clalit answered for these hospitals with a temporary fault or a page that was not understood, so they could not be read in full: ${names.join(", ")}. Rows of theirs, if any, are only part. This does not mean there are no records there. Try again later.`,
    ...(rules.length ? { failedHospitalsRules: rules } : {}),
  };
}
