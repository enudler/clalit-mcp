/**
 * The one check every record, document and lab list goes through. A list ends in rows, a confirmed empty
 * list (the portal's own mark, or a successful JSON answer with an empty list), an unconfirmed empty one, or
 * an error. A page that was not understood must never read as "there are none".
 *
 * Every error message is built here from fixed words and numbers only: no text of the page reaches it.
 */
import type * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";
import { NOTHING_READ, ParseError } from "./errors.js";
import { isHidden, visiblePage } from "./webforms.js";

export type ListOutcome = "rows" | "confirmed-empty" | "unconfirmed-empty";

/** What a list parser takes beside the page. */
export interface ListParseOptions {
  /** The page of a paged list, from 1: a later page with no rows is an error. */
  page?: number;
  onOutcome?: (outcome: ListOutcome) => void;
}

export type UnreadKind =
  | "lab row"
  | "lab order row"
  | "prescription medicine"
  | "referral link outside a referral"
  | "referral service table"
  | "visit link"
  | "recommendation"
  | "visit"
  | "search result"
  | "form option"
  | "slot"
  | "calendar day"
  | "pharmacy"
  | "pharmacy service"
  | "pharmacy day"
  | "pharmacy time"
  | "pharmacy visit";

export type MissingPart =
  | "visits section"
  | "lab order tests grid"
  | "search results"
  | "search summary"
  | "search form"
  | "slots calendar"
  | "daily slots"
  | "monthly days"
  | "pharmacy results list";

export type ListRule =
  | { code: "LIST_ROWS_WITHOUT_CLASS" | "LIST_ACTION_UNREADABLE"; count: number; of: number }
  | { code: "LIST_UNREAD_ROWS"; count: number; of: number; kind: UnreadKind }
  | { code: "LIST_HEADINGS_MISSING" | "LIST_OTHER_TABLE" | "LIST_NO_ACTION"; count: number }
  | { code: "LIST_PAGE_EMPTY"; page: number }
  | { code: "LIST_NO_HOSPITAL_MENU" }
  | { code: "LIST_PART_MISSING"; part: MissingPart }
  | { code: "LIST_API_SHAPE"; problem: "error status" | "unknown shape" }
  | { code: "LIST_API_SHAPE"; problem: "items"; count: number; of: number };

function ruleText(rule: ListRule): string {
  switch (rule.code) {
    case "LIST_ROWS_WITHOUT_CLASS":
      return `${rule.count} of ${rule.of} data rows do not have the known row class`;
    case "LIST_ACTION_UNREADABLE":
      return `${rule.count} of ${rule.of} data rows ${rule.count === 1 ? "has" : "have"} a document action that cannot be read`;
    case "LIST_UNREAD_ROWS":
      return `${rule.count} of ${rule.of} entries could not be read (${rule.kind})`;
    case "LIST_HEADINGS_MISSING":
      return `the grid has ${rule.count} data rows and no headings`;
    case "LIST_OTHER_TABLE":
      return `the list's own grid was not found; another grid with ${rule.count} data rows was not read as this list`;
    case "LIST_NO_ACTION":
      return `none of ${rule.count} data rows has a document action`;
    case "LIST_PAGE_EMPTY":
      return `page ${rule.page} had no rows`;
    case "LIST_NO_HOSPITAL_MENU":
      return "the answer to a hospital search has no hospital menu";
    case "LIST_PART_MISSING":
      return `the ${rule.part} was not found`;
    case "LIST_API_SHAPE":
      return rule.problem === "items"
        ? `${rule.count} of ${rule.of} items give no row`
        : rule.problem === "error status"
          ? "the answer has an error status"
          : "the answer has an unknown shape";
  }
}

export function listError(rule: ListRule): ParseError {
  return new ParseError(rule.code, `${rule.code}: ${ruleText(rule)}. ${NOTHING_READ}`);
}

export function isListError(e: unknown): e is ParseError {
  return e instanceof ParseError && e.code.startsWith("LIST_");
}

/** The outcome of one parsed page; throws for the error outcome. */
export function checkList(e: {
  /** Rows parsed. */
  rows: number;
  /** Data that was not parsed. */
  unread: ListRule[];
  dataRows?: number;
  /** A grid with data rows and no `th`. */
  headingsMissing?: boolean;
  /** A visible known mark, or successful JSON with an empty list. */
  confirmed?: boolean;
  page?: number;
}): ListOutcome {
  const failed = e.unread.find((u) => !("count" in u) || u.count > 0);
  if (failed) throw listError(failed);
  const dataRows = Math.max(e.dataRows ?? 0, e.rows);
  if (e.headingsMissing && dataRows > 0) throw listError({ code: "LIST_HEADINGS_MISSING", count: dataRows });
  if (e.rows > 0) return "rows";
  const page = e.page ?? 1;
  if (page > 1) throw listError({ code: "LIST_PAGE_EMPTY", page });
  return e.confirmed ? "confirmed-empty" : "unconfirmed-empty";
}

// ---- grids ----

const ROW_CLASS_RE = /ClalitGrid(Alt)?Row/;
const ACTIONS_HEADING = /^פעולות$/;

export function cellText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

export function hasRowClass($: cheerio.CheerioAPI, tr: AnyNode): boolean {
  const cls = $(tr).attr("class") ?? "";
  return ROW_CLASS_RE.test(cls) && !/DescBlockRow/.test(cls);
}

/** The table whose id (or whose wrapper's id) holds `gridId`. */
export function gridById($: cheerio.CheerioAPI, gridId: string): cheerio.Cheerio<AnyNode> {
  for (const el of $(`[id*="${gridId}"]`).toArray()) {
    const table = $(el).is("table") ? $(el) : $(el).find("table").first();
    if (table.length > 0) return table;
  }
  return $([]) as cheerio.Cheerio<AnyNode>;
}

/** The table's own rows, without those of tables nested in it. */
export function tableRows($: cheerio.CheerioAPI, table: AnyNode): AnyNode[] {
  return $(table)
    .find("tr")
    .toArray()
    .filter((tr) => $(tr).closest("table")[0] === table);
}

export function isClalitGrid($: cheerio.CheerioAPI, table: AnyNode): boolean {
  return $(table).hasClass("ClalitGridTable") || tableRows($, table).some((tr) => hasRowClass($, tr));
}

export function clalitGrids($: cheerio.CheerioAPI): AnyNode[] {
  return $("table")
    .toArray()
    .filter((t) => isClalitGrid($, t));
}

/** The `th, td` of the first row that has a `th`, in order; empty when the table has none. */
export function gridHeadings($: cheerio.CheerioAPI, table: AnyNode): string[] {
  const row = tableRows($, table).find((tr) => $(tr).children("th").length > 0);
  return row
    ? $(row)
        .children("th, td")
        .toArray()
        .map((c) => cellText($(c).text()))
    : [];
}

export function isActionsCell($: cheerio.CheerioAPI, cell: AnyNode, heading: string | undefined): boolean {
  return $(cell).hasClass("ClalitGridActions") || ACTIONS_HEADING.test(heading ?? "");
}

/**
 * Whether a row holds data: visible, not a pager, footer or summary row, with text outside the actions column,
 * and not a single full-width message. Only such a row can count as unread.
 */
export function isDataRow($: cheerio.CheerioAPI, tr: AnyNode, headings: string[]): boolean {
  const row = $(tr);
  if (row.children("th").length > 0 || /DescBlockRow/.test(row.attr("class") ?? "")) return false;
  if (isHidden($, tr)) return false;
  const cells = row.children("td").toArray();
  if (row.closest("tfoot").length > 0) return false;
  if ([tr, ...cells].some((el) => /pager|footer/i.test($(el).attr("class") ?? ""))) return false;
  if (row.find("a").toArray().some((a) => isPageLink($, a))) return false;
  if (cells.length === 1 && (headings.length > 1 || Number($(cells[0]!).attr("colspan") ?? 1) > 1)) return false;
  return cells.some((c, i) => !isActionsCell($, c, headings[i]) && cellText($(c).text()) !== "");
}

/** The data rows of all the page's Clalit grids: what a missing grid must not pass over. */
export function otherGridDataRows($: cheerio.CheerioAPI): number {
  return clalitGrids($).reduce((n, t) => {
    const headings = gridHeadings($, t);
    return n + tableRows($, t).filter((tr) => isDataRow($, tr, headings)).length;
  }, 0);
}

// ---- the portal's "nothing found" mark ----

const NO_RESULTS_RE = /^לא נמצאו/;

/**
 * Whether a record or document page visibly says nothing was found. A hidden wrapper, or one with other text
 * (a fault), does not. It confirms an empty list only: rows win, and so does anything unread.
 */
export function saysNoResults(html: string): boolean {
  const $ = visiblePage(html);
  return $(".NoResultsWrapper")
    .toArray()
    .some((el) => NO_RESULTS_RE.test(cellText($(el).text())));
}

// ---- page links ----

function isPageLink($: cheerio.CheerioAPI, a: AnyNode): boolean {
  const link = $(a);
  const href = link.attr("href") ?? "";
  const text = `${href} ${link.attr("onclick") ?? ""} ${link.attr("id") ?? ""}`;
  const above1 = (re: RegExp, value: string = text) => Number(re.exec(value)?.[1] ?? 0) > 1;
  if (above1(/PagerLink-(\d+)/) || above1(/Page\$(\d+)/) || above1(/[?&]page=(\d+)/i, href)) return true;
  const pager = /__doPostBack\(\s*['"][^'"]*gridPager[^'"]*['"]\s*,\s*['"](\d*)['"]/.exec(text);
  if (pager && pager[1] !== "1") return true;
  return /PagerNumberLink/.test(link.attr("class") ?? "") && Number(cellText(link.text())) > 1;
}

/** Whether the page shows a link to a further page. */
export function hasPageLink(html: string): boolean {
  const $ = visiblePage(html);
  return $("a")
    .toArray()
    .some((a) => isPageLink($, a));
}
