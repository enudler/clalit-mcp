import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";
import { PORTAL_ORIGIN } from "../constants.js";
import { ParseError } from "../errors.js";
import {
  checkList,
  clalitGrids,
  gridHeadings,
  hasRowClass,
  isActionsCell,
  isDataRow,
  saysNoResults,
  type ListParseOptions,
} from "../list-check.js";
import { openRef, signRef } from "../ref-signing.js";
import { assertNotFailedPage, isHidden } from "../webforms.js";
import { documentSource } from "./sources.js";
import type { DocumentListItem, DocumentRef } from "./types.js";

const DATE_RE = /\b(\d{2})[./](\d{2})[./](\d{4})\b/;
/** Action URLs are portal-issued API paths; anything else is not ours to call. */
const ACTION_URL_RE = /^\/OnlineWeb\/api\/[\w/]+(\?[\w=&%.-]*)?$/i;

function cleanText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/** Some grids give absolute portal URLs; keep the path, drop anything off-portal. */
function portalPath(raw: string): string {
  try {
    const url = new URL(raw, PORTAL_ORIGIN);
    return url.origin === PORTAL_ORIGIN ? url.pathname + url.search : "";
  } catch {
    return "";
  }
}

/** A flat JSON object of strings, as the portal puts in data-actiondata. */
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

export function encodeDocumentRef(ref: DocumentRef): string {
  return signRef(JSON.stringify(ref));
}

export function decodeDocumentRef(token: string): DocumentRef {
  try {
    const raw = JSON.parse(openRef(token)) as Partial<DocumentRef>;
    if (typeof raw.source !== "string" || !documentSource(raw.source)) throw new Error("source");
    if (typeof raw.actionUrl !== "string" || !ACTION_URL_RE.test(raw.actionUrl)) throw new Error("url");
    if (raw.actionData !== undefined && !isActionData(raw.actionData)) throw new Error("data");
    return {
      source: raw.source,
      actionUrl: raw.actionUrl,
      ...(raw.actionData !== undefined ? { actionData: raw.actionData } : {}),
    };
  } catch {
    throw new ParseError("INVALID_REF", "Document ref token is invalid.");
  }
}

/** The anchor's action as a ref, when it is the portal's own. */
function actionRef($: cheerio.CheerioAPI, a: AnyNode, sourceId: string): DocumentRef | undefined {
  const actionUrl = portalPath($(a).attr("data-actionurl")?.trim() ?? "");
  const actionData = $(a).attr("data-actiondata")?.trim() || undefined;
  if (!ACTION_URL_RE.test(actionUrl) || (actionData && !isActionData(actionData))) return undefined;
  return { source: sourceId, actionUrl, ...(actionData ? { actionData } : {}) };
}

/** A row's date and other cells as shown, the actions left out. */
function rowContent($: cheerio.CheerioAPI, cells: AnyNode[]): { date?: string; details: string[] } {
  const texts = cells.map((td) => cleanText($(td).text())).filter(Boolean);
  const date = texts.find((c) => DATE_RE.test(c));
  // Some grids use dd/MM/yyyy; report the portal's dd.MM.yyyy throughout.
  return { ...(date ? { date: DATE_RE.exec(date)!.slice(1).join(".") } : {}), details: texts.filter((c) => c !== date) };
}

/**
 * Parse a document grid. A row whose action button carries `data-actionurl` is a
 * document with a ref; a data row without one is listed with `noDocument`. The
 * date is the first dd.MM.yyyy cell; the other cells are kept as shown.
 */
export function parseDocumentsListHtml(html: string, sourceId: string, options: ListParseOptions = {}): DocumentListItem[] {
  const $ = cheerio.load(html);
  const items: DocumentListItem[] = [];
  const seen = new Set<string>();
  const clalit = new Set(clalitGrids($));
  const grids = new Set(clalit);
  for (const a of $("a[data-actionurl]").toArray()) {
    const table = $(a).closest("table")[0];
    if (table) grids.add(table);
  }
  const inGrid = (tr: AnyNode, of: Set<AnyNode>) => of.has($(tr).closest("table")[0] as AnyNode);
  const handled = new Set<AnyNode>();
  let dataRows = 0;
  let unreadable = 0;
  // Rows of a Clalit grid without `th` that may as well be its headings.
  let headingless = 0;

  const add = (a: AnyNode, ref: DocumentRef) => {
    // View and print buttons share a row's action; keep one per document.
    const key = `${ref.actionUrl}|${ref.actionData ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    const cells = $(a).closest("tr").find("td").not(".ClalitGridActions").toArray();
    items.push({ source: sourceId, ...rowContent($, cells), ref, refToken: encodeDocumentRef(ref) });
  };

  for (const el of $("tr, a[data-actionurl]").toArray()) {
    if (!$(el).is("tr")) {
      const ref = handled.has(el) ? undefined : actionRef($, el, sourceId);
      if (ref) add(el, ref);
      continue;
    }
    // A table nested in a grid row belongs to that row.
    if (!inGrid(el, grids) || $(el).parents("tr").toArray().some((tr) => inGrid(tr, clalit))) continue;
    const anchors = $(el).find("a[data-actionurl]").toArray();
    const valid = anchors.flatMap((a) => {
      const ref = actionRef($, a, sourceId);
      return ref ? [{ a, ref }] : [];
    });
    for (const a of anchors) handled.add(a);
    const headings = gridHeadings($, $(el).closest("table")[0]!);
    const data = isDataRow($, el, headings);
    if (data || valid.length) dataRows++;
    if (valid.length) {
      for (const { a, ref } of valid) add(a, ref);
    } else if (data) {
      if (anchors.some((a) => $(a).attr("data-actionurl")?.trim())) {
        unreadable++;
        continue;
      }
      if (headings.length === 0 && !hasRowClass($, el) && clalit.has($(el).closest("table")[0] as AnyNode)) {
        headingless++;
        continue;
      }
      const cells = $(el)
        .children("td")
        .toArray()
        .filter((td, i) => !isActionsCell($, td, headings[i]) && !isHidden($, td));
      items.push({ source: sourceId, ...rowContent($, cells), noDocument: true });
    }
  }

  if (items.every((i) => i.noDocument)) assertNotFailedPage(html);
  const outcome = checkList({
    rows: items.length,
    unread: [{ code: "LIST_ACTION_UNREADABLE", count: unreadable, of: dataRows }],
    headingsMissing: headingless > 0,
    dataRows: headingless > 0 ? dataRows : 0,
    confirmed: items.length === 0 && saysNoResults(html),
    ...(options.page ? { page: options.page } : {}),
  });
  options.onOutcome?.(outcome);
  return items;
}

/** Non-placeholder options of a dropdown, as [value, label]. */
export function selectOptions(html: string, name: string): Array<[string, string]> {
  const $ = cheerio.load(html);
  return $(`select[name="${name}"] option`)
    .map((_, o) => [[$(o).attr("value") ?? "", cleanText($(o).text())]] as Array<[string, string]>)
    .get()
    .filter(([value]) => value !== "" && value !== "0");
}
