/**
 * Pages of their own shape: the home page's upcoming appointments, the
 * Measures accordion, and the JSON endpoints behind the React pages
 * (vaccinations, blood type). Each is read into RecordRow[] like a grid,
 * so the CLI, MCP tools and export treat every source alike.
 */
import * as cheerio from "cheerio";
import { NOTHING_READ, ParseError } from "../errors.js";
import { checkList, listError, saysNoResults, type ListParseOptions, type UnreadKind } from "../list-check.js";
import { assertNotFailedPage } from "../webforms.js";
import type { RecordRow } from "./types.js";

const DATE_RE = /\b(\d{2})[./](\d{2})[./](\d{4})\b/;

function cleanText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/** The few entities an inline script attribute carries (`ד&quot;ר`). */
function decodeEntities(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** The shared check for a page of its own shape. `noneMarked`: the page's own mark says this list is empty. */
function checked(html: string, rows: RecordRow[], unread: number, total: number, kind: UnreadKind, options: ListParseOptions, noneMarked: (html: string) => boolean): RecordRow[] {
  if (rows.length === 0) assertNotFailedPage(html);
  const outcome = checkList({
    rows: rows.length,
    unread: [{ code: "LIST_UNREAD_ROWS", count: unread, of: total, kind }],
    confirmed: rows.length === 0 && noneMarked(html),
  });
  options.onOutcome?.(outcome);
  return rows;
}

/**
 * The home page lists upcoming visits as `PopUpVisit('<doctor>', '<member name>',
 * '<member id>', '<visit guid>', '<service>', '<dd.MM.yyyy>', '<HH:mm>')` calls.
 * Only the doctor, the service, the date and the time are kept: the member's
 * name and id are the owner's own and never belong in a record, and the guid
 * is an opaque handle for the portal's own popup.
 */
export function parseAppointmentsHtml(html: string, options: ListParseOptions = {}): RecordRow[] {
  const rows: RecordRow[] = [];
  const seen = new Set<string>();
  const re = /PopUpVisit\(\s*'((?:[^'\\]|\\.)*)'\s*,\s*'(?:[^'\\]|\\.)*'\s*,\s*'(?:[^'\\]|\\.)*'\s*,\s*'(?:[^'\\]|\\.)*'\s*,\s*'((?:[^'\\]|\\.)*)'\s*,\s*'((?:[^'\\]|\\.)*)'\s*,\s*'((?:[^'\\]|\\.)*)'\s*\)/g;
  let matched = 0;
  for (const m of html.matchAll(re)) {
    matched++;
    const [, doctor, service, date, time] = m.map((v) => decodeEntities(cleanText(v ?? "").replace(/\\'/g, "'")));
    const key = `${date}|${time}|${service}|${doctor}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const fields: Record<string, string> = {
      תאריך: date!,
      שעה: time!,
      ...(doctor ? { "רופא/ה": doctor } : {}),
      ...(service ? { שירות: service } : {}),
    };
    rows.push({ source: "appointments", ...(DATE_RE.test(date!) ? { date: date! } : {}), fields, cells: Object.values(fields) });
  }
  // Calls pass quoted arguments; the function's own definition names them bare.
  const calls = [...html.matchAll(/PopUpVisit\(\s*(?:['"]|&#39;|&quot;)/g)].length;
  // The home page holds other lists too, so a "nothing found" box there says nothing about visits.
  return checked(html, rows, Math.max(0, calls - matched), calls, "visit link", options, () => false);
}

/**
 * Measures.aspx: one accordion panel per recommendation — the title in a
 * `ShowMeasure` span, the text in the panel, and "מעודכנת לתאריך dd.MM.yyyy".
 */
export function parseRecommendationsHtml(html: string, options: ListParseOptions = {}): RecordRow[] {
  const $ = cheerio.load(html);
  const rows: RecordRow[] = [];
  $("[id$='_ShowMeasure']").each((_, titleEl) => {
    const title = cleanText($(titleEl).text()).replace(/^המלצה רפואית בשבילך:\s*/, "");
    const header = $(titleEl).closest("h2");
    const panelId = header.attr("aria-controls");
    const panel = panelId ? $(`#${panelId.replace(/([$:.[\]])/g, "\\$1")}`) : header.next();
    const copy = panel.clone();
    copy.find("br").replaceWith("\n");
    copy.find("p").after("\n");
    const text = copy
      .text()
      .split("\n")
      .map((l) => cleanText(l))
      .filter(Boolean)
      .join("\n");
    const updated = /מעודכנת לתאריך\s*(\d{2}\.\d{2}\.\d{4})/.exec(text)?.[1];
    const fields: Record<string, string> = {
      המלצה: title,
      ...(updated ? { "מעודכנת לתאריך": updated } : {}),
      טקסט: text,
    };
    rows.push({ source: "recommendations", ...(updated ? { date: updated } : {}), fields, cells: [title, updated ?? "", text] });
  });
  // A panel beside the ones read, whose title was not recognised.
  const unknown = new Set(
    $("[id$='_ShowMeasure']")
      .closest("h2")
      .siblings("h2[aria-controls]")
      .toArray()
      .filter((h) => $(h).find("[id$='_ShowMeasure']").length === 0),
  ).size;
  return checked(html, rows, unknown, unknown + rows.length, "recommendation", options, saysNoResults);
}

/** `/Date(1700000000000)/`, ISO, or `dd.MM.yyyy` → the portal's `dd.MM.yyyy`; anything else as given. */
export function apiDate(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const ms = /^\/Date\((-?\d+)/.exec(value)?.[1];
  const d = ms ? new Date(Number(ms)) : /^\d{4}-\d{2}-\d{2}/.test(value) ? new Date(value) : undefined;
  if (d && !Number.isNaN(d.getTime())) {
    return `${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")}.${d.getFullYear()}`;
  }
  return DATE_RE.test(value) ? value.replace(DATE_RE, "$1.$2.$3") : value;
}

/**
 * A JSON endpoint's answer as rows. The portal's React pages read a JSON
 * string that itself holds JSON (`JSON.parse(responseJson)`), so both layers
 * are unwrapped. An array gives one row per element; an object one row;
 * status-only answers ("no data") give none. Every scalar is kept as text under
 * its own key; dates are also surfaced as the row's `date`. An answer that is
 * not JSON, or is a bare number or boolean, is an error, never an empty list.
 */
export function parseApiJson(text: string, sourceId: string, options: ListParseOptions = {}): RecordRow[] {
  let value: unknown = text.trim();
  let notJson = false;
  for (let i = 0; i < 2 && typeof value === "string"; i++) {
    const raw: string = value;
    try {
      value = JSON.parse(raw);
    } catch {
      // An empty string inside the JSON is "nothing"; an empty body or any other text is not an answer.
      notJson = i === 0 || raw.trim() !== "";
      break;
    }
  }
  // A bare number or `false` is not "nothing on record" either.
  if (notJson || typeof value === "number" || typeof value === "boolean") {
    assertNotFailedPage(text);
    throw new ParseError("API_ANSWER_SHAPE", `The portal did not answer with data. ${NOTHING_READ}`);
  }
  const { list, confirmed, unconfirmed } = apiList(value);
  const items = list;
  const rows: RecordRow[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const fields: Record<string, string> = {};
    let date: string | undefined;
    for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
      if (v === null || v === undefined) continue;
      if (typeof v === "object") {
        fields[k] = JSON.stringify(v);
        continue;
      }
      const asDate = /date|time/i.test(k) ? apiDate(v) : undefined;
      fields[k] = asDate ?? String(v);
      if (!date && asDate && DATE_RE.test(asDate)) date = asDate;
    }
    if (Object.keys(fields).length === 0) continue;
    rows.push({ source: sourceId, ...(date ? { date } : {}), fields, cells: Object.values(fields) });
  }
  const none = items.length - rows.length;
  const outcome = checkList({
    rows: rows.length,
    unread: [{ code: "LIST_API_SHAPE", problem: "items", count: none, of: items.length }],
    confirmed: confirmed && !unconfirmed,
  });
  options.onOutcome?.(outcome);
  return rows;
}

const LIST_KEYS = ["Results", "results", "Result", "result", "Data", "data", "Items", "items"];

/**
 * The list in an unwrapped JSON answer. Envelopes: `{ Results: "[…]", Status: "Success" }` / `{ data: [...] }`,
 * where the list may itself be a JSON string. A numeric `Status` is ordinary data.
 */
function apiList(value: unknown): { list: unknown[]; confirmed?: boolean; unconfirmed?: boolean } {
  const unknownShape = () => listError({ code: "LIST_API_SHAPE", problem: "unknown shape" });
  const errorStatus = () => listError({ code: "LIST_API_SHAPE", problem: "error status" });
  if (value === null || value === "") return { list: [], unconfirmed: true };
  if (Array.isArray(value)) return { list: value, confirmed: true };
  if (typeof value !== "object") throw unknownShape();
  const env = value as Record<string, unknown>;
  const status = typeof env.Status === "string" ? env.Status : undefined;
  if (status !== undefined && /error|fail/i.test(status)) throw errorStatus();
  const success = status !== undefined && /^success$/i.test(status);
  const keys = Object.keys(env);
  if (keys.length === 0) throw unknownShape();
  for (const k of LIST_KEYS) {
    let inner = env[k];
    if (typeof inner === "string") {
      try {
        inner = JSON.parse(inner);
      } catch {
        throw unknownShape();
      }
    }
    if (Array.isArray(inner)) {
      if (status !== undefined && !success) throw errorStatus();
      return { list: inner, confirmed: true };
    }
  }
  const rest = keys.filter((k) => k !== "Status" && env[k] !== null);
  const emptyKey = LIST_KEYS.some((k) => env[k] === null);
  if (rest.length === 0 && (emptyKey || success)) return { list: [], unconfirmed: true };
  return { list: [value] };
}
