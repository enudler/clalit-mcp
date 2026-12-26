import * as cheerio from "cheerio";
import { ParseError } from "../errors.js";
import { checkList, gridById, gridHeadings, isDataRow, otherGridDataRows, type ListParseOptions, type ListRule } from "../list-check.js";
import { assertNotFailedPage, looksLikeLabsListChrome } from "../webforms.js";
import type { LabDetailRef, LabListItem } from "./types.js";

const DETAIL_PATH_HINT = /LabTestDetails\.aspx/i;

/** Page numbers offered by LabsTestList pager controls in the HTML. */
export function listVisibleLabPagerPages(html: string): number[] {
  const pages = new Set<number>();
  for (const match of html.matchAll(/gvTestListInDateRange[_$]PagerLink-(\d+)/g)) {
    pages.add(Number(match[1]));
  }
  return [...pages].sort((a, b) => a - b);
}

/** Next pager page after `currentPage`, or undefined when this is the last page. */
export function nextLabPagerPage(html: string, currentPage: number): number | undefined {
  return listVisibleLabPagerPages(html).find((page) => page > currentPage);
}


function parseDetailRef(href: string): LabDetailRef | undefined {
  try {
    const url = new URL(href, "https://e-services.clalit.co.il");
    if (!DETAIL_PATH_HINT.test(url.pathname)) return undefined;
    const s = url.searchParams.get("s");
    const d = url.searchParams.get("d");
    const ls = url.searchParams.get("ls");
    if (s === null || d === null || ls === null) return undefined;
    // Reject empty or obviously non-opaque garbage
    if (!s || !d || !ls) return undefined;
    return { s, d, ls };
  } catch {
    return undefined;
  }
}

/**
 * Parse LabsTestList.aspx HTML into owner lab rows.
 * Only follows detail links present in the list (own record). Never invents refs.
 */
export function parseLabsListHtml(html: string, options: ListParseOptions = {}): LabListItem[] {
  const $ = cheerio.load(html);
  const items: LabListItem[] = [];
  const seen = new Set<string>();

  const done = (rows: LabListItem[], unread: ListRule[], grid: { headingsMissing?: boolean; dataRows?: number } = {}) => {
    if (rows.length === 0) assertNotFailedPage(html);
    const outcome = checkList({ ...grid, rows: rows.length, unread, ...(options.page ? { page: options.page } : {}) });
    options.onOutcome?.(outcome);
    return rows;
  };

  // Prefer the observed grid id; fall back to any table that links to LabTestDetails.
  const byId = gridById($, "gvTestListInDateRange");
  const grid = byId.length > 0 ? byId : $("table").filter((_, t) => $(t).find('a[href*="LabTestDetails.aspx"]').length > 0).first();

  if (grid.length === 0) {
    // Login redirect "Object moved" bodies mention LabsTestList only inside ReturnUrl —
    // never treat that as an empty labs list.
    assertNotFailedPage(html);
    const other = otherGridDataRows($);
    // Empty history needs real list chrome, and even then nothing says there are none.
    if (other > 0 || looksLikeLabsListChrome(html)) return done([], [{ code: "LIST_OTHER_TABLE", count: other }]);
    // Say which page came back instead: the title and the portal's own page heading, never a value.
    const title = $("title").first().text().replace(/\s+/g, " ").trim();
    const heading = $("[id$='lblPageTitle_adm'], h1").first().text().replace(/\s+/g, " ").trim();
    const where = [title, heading].filter(Boolean).join(" / ");
    throw new ParseError("LABS_LIST_SHAPE", `LABS_LIST_SHAPE: Labs list grid not found${where ? ` (the portal answered with: ${where})` : ""}.`);
  }

  const headings = gridHeadings($, grid[0]!);
  let dataRows = 0;
  let unread = 0;
  grid.find("tr").each((_, tr) => {
    const row = $(tr);
    if (row.find("th").length > 0) return;
    const data = isDataRow($, tr, headings);
    if (data) dataRows++;

    const link = row.find('a[href*="LabTestDetails.aspx"]').first();
    const href = link.attr("href");
    const ref = href ? parseDetailRef(href) : undefined;

    const cells = row
      .find("td")
      .toArray()
      .map((td) => $(td).text().replace(/\s+/g, " ").trim())
      .filter(Boolean);

    if (cells.length === 0 && !ref) return;

    // The live grid (2026-10): date | lab section | referring doctor | test number | actions ("הצגה").
    // Each cell is a span whose id ends in dcArrivalDate / dcLabSectionName / dcDoctorName / dcStickerCode;
    // without those ids the cells are read in that order. The action link's text is never the name.
    const byId = (suffix: string): string | undefined => {
      const text = row.find(`[id$='${suffix}']`).first().text().replace(/\s+/g, " ").trim();
      return text || undefined;
    };
    const linkText = link.text().replace(/\s+/g, " ").trim();
    // An action link ("הצגה") is not the row's name; a link whose text is a test name (older layout) is.
    const actionLink = /^(הצגה|הצג|פרטים|show|view|details)$/i.test(linkText);
    const plain = actionLink ? cells.filter((c) => c !== linkText) : cells;
    const date = byId("dcArrivalDate") ?? plain[0] ?? "";
    const section = byId("dcLabSectionName") ?? (actionLink ? plain[1] : linkText || plain[1]);
    const doctor = byId("dcDoctorName") ?? plain[2];
    const testNumber = byId("dcStickerCode") ?? plain[3];
    const name = section || "—";
    const summary = [doctor, testNumber].filter(Boolean).join(" · ") || undefined;

    if (ref) {
      const key = `${ref.s}|${ref.d}|${ref.ls}`;
      if (seen.has(key)) return;
      seen.add(key);
    }

    // A row without a result link needs a date and a name of its own.
    if (!ref && (!date || name === "—")) {
      if (data) unread++;
      return;
    }

    items.push({
      ...(ref ? { ref } : { ref: { s: "", d: "", ls: "" } }),
      date,
      name,
      ...(summary ? { summary } : {}),
      ...(doctor ? { doctor } : {}),
      ...(testNumber ? { testNumber } : {}),
      hasDetail: Boolean(ref),
    });
  });

  return done(items, [{ code: "LIST_UNREAD_ROWS", count: unread, of: dataRows, kind: "lab row" }], { headingsMissing: headings.length === 0, dataRows });
}

/** Encode a detail ref into a stable CLI/MCP handle (not a portal secret format guarantee). */
export function encodeLabRef(ref: LabDetailRef): string {
  if (!ref.s || !ref.d || !ref.ls) throw new ParseError("INVALID_REF", "Incomplete lab ref.");
  return Buffer.from(JSON.stringify(ref), "utf8").toString("base64url");
}

export function decodeLabRef(token: string): LabDetailRef {
  try {
    const raw = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as Partial<LabDetailRef>;
    if (typeof raw.s !== "string" || typeof raw.d !== "string" || typeof raw.ls !== "string") {
      throw new Error("shape");
    }
    if (!raw.s || !raw.d || !raw.ls) throw new Error("empty");
    return { s: raw.s, d: raw.d, ls: raw.ls };
  } catch {
    throw new ParseError("INVALID_REF", "Lab ref token is invalid.");
  }
}
