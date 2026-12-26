import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";
import { PORTAL_ORIGIN } from "../constants.js";
import { NOTHING_READ, ParseError } from "../errors.js";
import {
  checkList,
  clalitGrids,
  gridById,
  gridHeadings,
  hasRowClass,
  isActionsCell,
  isClalitGrid,
  isDataRow,
  otherGridDataRows,
  saysNoResults,
  tableRows,
  type ListParseOptions,
  type ListRule,
} from "../list-check.js";
import { openRef, signRef } from "../ref-signing.js";
import { assertNotFailedPage, visiblePage } from "../webforms.js";
export { selectOptions } from "../documents/list.js";
import { recordSource, type RecordSource } from "./sources.js";
import type { RecordRef, RecordRow } from "./types.js";

const DATE_RE = /\b(\d{2})[./](\d{2})[./](\d{4})\b/;
/** Action URLs are portal-issued API paths; anything else is not ours to call. */
const ACTION_URL_RE = /^\/OnlineWeb\/api\/[\w/]+(\?[\w=&%.-]*)?$/i;

function cleanText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function portalPath(raw: string, base: string = PORTAL_ORIGIN): string {
  try {
    const url = new URL(raw, base);
    return url.origin === PORTAL_ORIGIN ? url.pathname + url.search : "";
  } catch {
    return "";
  }
}

function isActionData(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const parsed = JSON.parse(value) as unknown;
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      Object.values(parsed).every((v) => typeof v === "string")
    );
  } catch {
    return false;
  }
}

export function encodeRecordRef(ref: RecordRef): string {
  return signRef(JSON.stringify(ref));
}

export function decodeRecordRef(token: string): RecordRef {
  try {
    const raw = JSON.parse(openRef(token)) as Partial<RecordRef>;
    if (typeof raw.source !== "string" || !recordSource(raw.source)) throw new Error("source");
    if (typeof raw.actionUrl !== "string" || !ACTION_URL_RE.test(raw.actionUrl)) throw new Error("url");
    if (raw.actionData !== undefined && !isActionData(raw.actionData)) throw new Error("data");
    return {
      source: raw.source,
      actionUrl: raw.actionUrl,
      ...(raw.actionData !== undefined ? { actionData: raw.actionData } : {}),
    };
  } catch {
    throw new ParseError("INVALID_REF", "Record ref token is invalid.");
  }
}

/** The portal's own date form, whichever separator the grid used. */
function portalDate(text: string): string | undefined {
  const m = DATE_RE.exec(text);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : undefined;
}

/** The row's PDF action, when it has one, as a validated ref. */
function rowRef($: cheerio.CheerioAPI, tr: AnyNode, source: RecordSource): RecordRef | undefined {
  if (!source.pdfPath) return undefined;
  const a = $(tr).find("a[data-actionurl]").first();
  if (a.length === 0) return undefined;
  const actionUrl = portalPath(a.attr("data-actionurl")?.trim() ?? "");
  const actionData = a.attr("data-actiondata")?.trim() || undefined;
  if (!ACTION_URL_RE.test(actionUrl) || (actionData && !isActionData(actionData))) return undefined;
  return { source: source.id, actionUrl, ...(actionData ? { actionData } : {}) };
}

/** Same-origin `.aspx` links in the row, as portal paths with their query (a detail page, say). */
function rowLinks($: cheerio.CheerioAPI, tr: AnyNode, pagePath: string): string[] {
  const links = new Set<string>();
  $(tr)
    .find("a[href]")
    .each((_, a) => {
      const href = $(a).attr("href") ?? "";
      if (/^\s*javascript:/i.test(href)) return;
      // Relative hrefs ("HospitalsLabTestDetails.aspx?s=…") resolve against the page, not the origin.
      const path = portalPath(href, PORTAL_ORIGIN + pagePath);
      if (/\.aspx/i.test(path)) links.add(path);
    });
  return [...links];
}

/**
 * The page's record grid: by id part when the source names one (never another table in its place), else the
 * first Clalit grid, preferring one with headings and rows.
 */
function findGrid($: cheerio.CheerioAPI, source: RecordSource): AnyNode | undefined {
  if (source.gridId) return gridById($, source.gridId)[0];
  const grids = clalitGrids($);
  const withRows = grids.filter((t) => tableRows($, t).some((tr) => hasRowClass($, tr)));
  return withRows.find((t) => $(t).find("th").length > 0) ?? withRows[0] ?? grids[0];
}

/**
 * Parse one record grid into rows: headers from `th`, one row per
 * `ClalitGridRow` / `ClalitGridAltRow` (the hidden description rows the grid
 * expands on click are skipped), cells as shown, plus any PDF action and page
 * links the row carries. A data row without the known class is an error.
 */
export function parseRecordGridHtml(html: string, sourceId: string, options: ListParseOptions = {}): RecordRow[] {
  const source = recordSource(sourceId);
  if (!source) throw new ParseError("UNKNOWN_SOURCE", "Unknown record source.");
  const $ = cheerio.load(html);
  const done = (rows: RecordRow[], check: Omit<Parameters<typeof checkList>[0], "rows" | "page">) => {
    if (rows.length === 0) assertNotFailedPage(html);
    const confirmed = rows.length === 0 && saysNoResults(html);
    const outcome = checkList({ ...check, confirmed, rows: rows.length, ...(options.page ? { page: options.page } : {}) });
    options.onOutcome?.(outcome);
    return rows;
  };
  const grid = findGrid($, source);
  if (!grid) {
    return done([], { unread: source.gridId ? [{ code: "LIST_OTHER_TABLE", count: otherGridDataRows($) }] : [] });
  }
  const headers = gridHeadings($, grid);
  const rows: RecordRow[] = [];
  $(grid)
    .find("tr")
    .each((_, tr) => {
      if (!hasRowClass($, tr)) return;
      const tds = $(tr).children("td").toArray();
      const cells = tds.map((td) => cleanText($(td).text()));
      if (cells.length === 0) return;
      const fields: Record<string, string> = {};
      cells.forEach((cell, i) => {
        const h = headers[i];
        if (h) {
          if (!/^פעולות$/.test(h)) fields[h] = cell;
        } else if (cell && !isActionsCell($, tds[i]!, h)) {
          fields[`עמודה ${i + 1}`] = cell;
        }
      });
      const dateCell = cells.find((c) => DATE_RE.test(c));
      const ref = rowRef($, tr, source);
      const links = rowLinks($, tr, source.path);
      rows.push({
        source: source.id,
        ...(dateCell ? { date: portalDate(dateCell) } : {}),
        fields,
        cells,
        ...(links.length ? { links } : {}),
        ...(ref ? { ref, refToken: encodeRecordRef(ref) } : {}),
      });
    });
  const data = tableRows($, grid).filter((tr) => isDataRow($, tr, headers));
  const unread = data.filter((tr) => !hasRowClass($, tr)).length;
  return done(rows, {
    unread: [{ code: "LIST_ROWS_WITHOUT_CLASS", count: unread, of: data.length }],
    dataRows: data.length,
    headingsMissing: headers.length === 0,
  });
}

/** The pager's link for page `current + 1`, when the page shows one. */
export function nextRecordPagerPage(html: string, source: RecordSource, current: number): number | undefined {
  if (!source.pagerLinkPrefix) return undefined;
  const next = current + 1;
  const target = `${source.pagerLinkPrefix}${next}`;
  return html.includes(target) || html.includes(target.replace(/\$/g, "_")) ? next : undefined;
}

// ---- Referrals (הפניות): a repeater of referrals, each with a services table ----

export const REFERRALS_SOURCE_ID = "referrals";
/** `__EVENTTARGET` of the referrals pager's "next" link. */
export const REFERRALS_NEXT_TARGET = "ctl00$ctl00$cphBody$bodyContent$MedicalReferralsList$btnNext";

/**
 * Each referral is a `.dataHead` block (what it is for, its date, who referred,
 * valid until) followed by a table of the services it covers. The block's
 * "show" action carries the PDF's action URL. A page without referrals is an
 * empty list only when it visibly says so.
 */
export function parseReferralsHtml(html: string, options: ListParseOptions = {}): RecordRow[] {
  const $ = cheerio.load(html);
  const rows: RecordRow[] = [];
  const claimed = new Set<AnyNode>();
  let headingless = 0;
  $(".dataHead").each((_, head) => {
    const block = $(head);
    const title = cleanText(block.find(".info.title .medicalReferralheaderData").first().text());
    const infos = block
      .find(".text .info")
      .map((_, el) => cleanText($(el).text()))
      .get()
      .filter(Boolean);
    const date = infos.map(portalDate).find((d, i) => d && !/בתוקף/.test(infos[i]!));
    const validUntil = infos.find((t) => /בתוקף עד/.test(t));
    const referrer = infos.find((t) => !DATE_RE.test(t) && !/בתוקף/.test(t));
    const fields: Record<string, string> = {
      "הפניה ל": title,
      ...(date ? { תאריך: date } : {}),
      ...(referrer ? { מפנה: referrer } : {}),
      ...(validUntil ? { "בתוקף עד": portalDate(validUntil) ?? validUntil.replace(/^בתוקף עד\s*/, "") } : {}),
    };
    // The services table is the next grid after this header.
    const table = block.nextAll("table").first().length ? block.nextAll("table").first() : block.parent().find("table").first();
    const items: Record<string, string>[] = [];
    const grid = table[0];
    if (grid) {
      claimed.add(grid);
      const headers = gridHeadings($, grid);
      const serviceRows = tableRows($, grid).filter((tr) => hasRowClass($, tr) || isDataRow($, tr, headers));
      if (headers.length === 0) headingless += serviceRows.length;
      for (const tr of serviceRows) {
        const cells = $(tr)
          .children("td")
          .map((_, td) => cleanText($(td).text()))
          .get();
        const item: Record<string, string> = {};
        headers.forEach((h, i) => {
          if (h && !/^(פעולות|טופס 17)$/.test(h) && cells[i]) item[h] = cells[i]!;
        });
        if (Object.keys(item).length) items.push(item);
      }
    }
    const a = block.find("a[data-actionurl]").first();
    const actionUrl = a.length ? portalPath(a.attr("data-actionurl")?.trim() ?? "") : "";
    const ref: RecordRef | undefined = ACTION_URL_RE.test(actionUrl) ? { source: REFERRALS_SOURCE_ID, actionUrl } : undefined;
    rows.push({
      source: REFERRALS_SOURCE_ID,
      ...(date ? { date } : {}),
      fields,
      cells: Object.values(fields),
      items,
      ...(ref ? { ref, refToken: encodeRecordRef(ref) } : {}),
    });
  });
  if (rows.length === 0) assertNotFailedPage(html);
  const outside = $("a[data-actionurl]")
    .toArray()
    // A button inside a referral's own services table belongs to that referral.
    .filter((a) => $(a).closest(".dataHead").length === 0 && !$(a).parents("table").toArray().some((t) => claimed.has(t))).length;
  const unclaimed = $("table")
    .toArray()
    .filter((t) => !claimed.has(t) && isClalitGrid($, t))
    .filter((t) => tableRows($, t).some((tr) => isDataRow($, tr, gridHeadings($, t)))).length;
  const unread: ListRule[] = [
    { code: "LIST_UNREAD_ROWS", count: outside, of: outside + rows.length, kind: "referral link outside a referral" },
    { code: "LIST_UNREAD_ROWS", count: unclaimed, of: unclaimed + claimed.size, kind: "referral service table" },
  ];
  const confirmed =
    rows.length === 0 &&
    (visiblePage(html)("[id$='MedicalReferralsList_lblNoResultsMessage']").length > 0 || saysNoResults(html));
  const understood = rows.length > 0 || confirmed || unread.some((u) => "count" in u && u.count > 0) || (options.page ?? 1) > 1;
  if (!understood) throw new ParseError("REFERRALS_LIST_SHAPE", `REFERRALS_LIST_SHAPE: Referrals list not found. ${NOTHING_READ}`);
  const outcome = checkList({
    rows: rows.length,
    unread,
    headingsMissing: headingless > 0,
    dataRows: headingless,
    confirmed,
    ...(options.page ? { page: options.page } : {}),
  });
  options.onOutcome?.(outcome);
  return rows;
}

/** Whether the referrals page offers a "next" page. */
export function referralsHaveNextPage(html: string): boolean {
  const $ = cheerio.load(html);
  const next = $("a[id$='MedicalReferralsList_btnNext']");
  return next.length > 0 && (next.attr("href") ?? "").includes("__doPostBack");
}
