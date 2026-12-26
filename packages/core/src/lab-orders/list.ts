import * as cheerio from "cheerio";
import { NOTHING_READ, ParseError } from "../errors.js";
import { checkList, gridById, gridHeadings, isDataRow, otherGridDataRows, type ListParseOptions, type ListRule } from "../list-check.js";
import { assertNotFailedPage, looksLikeLabOrdersListChrome, visiblePage } from "../webforms.js";
import type { LabOrderListItem, LabOrderRef } from "./types.js";

const DETAIL_PATH_HINT = /LabOrderDetails\.aspx/i;

function cleanText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function parseOrderRef(href: string): LabOrderRef | undefined {
  try {
    const url = new URL(href, "https://e-services.clalit.co.il");
    if (!DETAIL_PATH_HINT.test(url.pathname)) return undefined;
    const ord = url.searchParams.get("ord");
    if (!ord) return undefined;
    return { ord };
  } catch {
    return undefined;
  }
}

/**
 * Parse LabOrderList.aspx HTML into owner lab-order rows.
 * Prefer lnkOrderDetails / row presence over NoLabOrdersFound alone (marker may
 * still appear alongside rows).
 */
export function parseLabOrdersListHtml(html: string, options: ListParseOptions = {}): LabOrderListItem[] {
  const $ = cheerio.load(html);
  const items: LabOrderListItem[] = [];
  const seen = new Set<string>();

  const byId = gridById($, "gvLabOrdersList");
  const grid =
    byId.length > 0
      ? byId
      : $("table")
          .filter((_, t) => $(t).find('a[href*="LabOrderDetails.aspx"], a[id*="lnkOrderDetails"]').length > 0)
          .first();
  // Empty history is confirmed only when the portal's own page says so: its chrome alone is also on a failed page.
  const marked = () => looksLikeLabOrdersListChrome(html) && visiblePage(html)(".NoLabOrdersFound").length > 0;
  const done = (rows: LabOrderListItem[], unread: ListRule[], seenGrid: { headingsMissing?: boolean; dataRows?: number } = {}) => {
    if (rows.length === 0) assertNotFailedPage(html);
    const outcome = checkList({ ...seenGrid, rows: rows.length, unread, confirmed: rows.length === 0 && marked(), ...(options.page ? { page: options.page } : {}) });
    options.onOutcome?.(outcome);
    return rows;
  };

  if (grid.length === 0) {
    assertNotFailedPage(html);
    const other = otherGridDataRows($);
    if (other > 0 || marked()) return done([], [{ code: "LIST_OTHER_TABLE", count: other }]);
    throw new ParseError("LAB_ORDERS_LIST_SHAPE", `LAB_ORDERS_LIST_SHAPE: Lab orders list grid not found. ${NOTHING_READ}`);
  }

  const headings = gridHeadings($, grid[0]!);
  let dataRows = 0;
  let unread = 0;
  grid.find("tr").each((_, tr) => {
    const row = $(tr);
    if (row.find("th").length > 0) return;
    const data = isDataRow($, tr, headings);
    if (data) dataRows++;

    const link = row
      .find('a[href*="LabOrderDetails.aspx"], a[id*="lnkOrderDetails"]')
      .first();
    const href = link.attr("href");
    const ref = href ? parseOrderRef(href) : undefined;

    const issuanceDate =
      cleanText(row.find("[id*='dcOrderIssuanceDate']").first().text()) || undefined;
    const referer = cleanText(row.find("[id*='dcReferer']").first().text()) || undefined;
    const validTo =
      cleanText(row.find("[id*='txtValidTo'], [id*='dcValidTo']").first().text()) || undefined;
    const section =
      cleanText(row.find("[id*='dcLabSectionList']").first().text()) || undefined;

    // Fallback: td cell texts when control ids absent
    const cells = row
      .find("td")
      .toArray()
      .map((td) => cleanText($(td).text()))
      .filter(Boolean);

    if (!ref && cells.length === 0 && !issuanceDate && !section) {
      if (data) unread++;
      return;
    }

    if (ref) {
      if (seen.has(ref.ord)) return;
      seen.add(ref.ord);
    }

    const issuance = issuanceDate || cells[0] || undefined;
    const refererText = referer || (cells.length > 1 ? cells[1] : undefined);
    const valid = validTo || (cells.length > 2 ? cells[2] : undefined);

    // A row without a detail link needs a date or a section of its own.
    if (!ref && !issuance && !section) {
      if (data) unread++;
      return;
    }

    items.push({
      ref: ref ?? { ord: "" },
      ...(issuance ? { issuanceDate: issuance } : {}),
      ...(refererText ? { referer: refererText } : {}),
      ...(valid ? { validTo: valid } : {}),
      ...(section ? { section } : {}),
      hasDetail: Boolean(ref),
    });
  });

  return done(items, [{ code: "LIST_UNREAD_ROWS", count: unread, of: dataRows, kind: "lab order row" }], { headingsMissing: headings.length === 0, dataRows });
}

/** Encode a lab-order ref into a stable CLI/MCP handle. */
export function encodeLabOrderRef(ref: LabOrderRef): string {
  if (!ref.ord) throw new ParseError("INVALID_REF", "Incomplete lab-order ref.");
  return Buffer.from(JSON.stringify(ref), "utf8").toString("base64url");
}

export function decodeLabOrderRef(token: string): LabOrderRef {
  try {
    const raw = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as Partial<LabOrderRef>;
    if (typeof raw.ord !== "string" || !raw.ord) throw new Error("shape");
    return { ord: raw.ord };
  } catch {
    throw new ParseError("INVALID_REF", "Lab-order ref token is invalid.");
  }
}
