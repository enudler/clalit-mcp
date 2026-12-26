import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { documentSource, type ListDocumentsOptions } from "../src/documents/index.js";
import { UpstreamError } from "../src/errors.js";
import { ClalitReaders } from "../src/readers.js";
import { ALL_RECORD_SOURCES, recordSource, type FailedHospital } from "../src/records/index.js";
import type { ClalitTransport } from "../src/transport.js";
import { truncationFields, type Truncation } from "../src/truncation.js";

// Every hospital, row and date here is made up.
const FAULT = "תקלה זמנית. נסה שוב מאוחר יותר";
const LOGIN = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "login-page.html"), "utf8");
const summaries = documentSource("hospital_summaries")!;
const select = summaries.search!.fanOutSelect!;

interface Search {
  hospital: string;
  from: string;
  to: string;
}

type Doc = { id: number; date: string };
type Answer = Doc[] | "fault" | "signed-out" | "redirect" | "bot" | "500";

const html = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/html" } });
const framed = (content: string, menu: string, hospitals: string[]) =>
  `<html><body><form><input type="hidden" name="__VIEWSTATE" value="vs"/><select name="${menu}"><option value="0">בחר</option>${hospitals
    .map((v) => `<option value="${v}">בית חולים ${v}</option>`)
    .join("")}</select>${content}</form></body></html>`;
/** One made-up grid stands for every record source, so its id names all their grids. */
const GRID_IDS = ALL_RECORD_SOURCES.flatMap((s) => s.gridId ?? []).join(" ");
const grid = (rows: Doc[]) =>
  `<table class="ClalitGridTable" id="${GRID_IDS}"><tr><th>תאריך</th><th>שם</th></tr>${rows
    .map(
      (r) =>
        `<tr class="ClalitGridRow"><td>${r.date}</td><td>row-${r.id}</td><td class="ClalitGridActions"><a data-actionurl="/OnlineWeb/api/SummaryLetterPdf/DoesPdfExists/2/1?docId=${r.id}">v</a></td></tr>`,
    )
    .join("")}</table>`;

/** A portal with a hospital menu (`menu`) whose searches are answered by `answer`; its landing page shows `landing`. */
function portal(answer: (s: Search) => Answer, hospitals = ["1", "2"], menu = select, landing: Doc[] = []) {
  const searches: Search[] = [];
  const readers = new ClalitReaders({
    assertNotIdleExpired(): void {},
    async request(_url: string | URL, init?: RequestInit): Promise<Response> {
      if (init?.method !== "POST") return html(framed(landing.length ? grid(landing) : "", menu, hospitals));
      const form = new URLSearchParams(String(init.body));
      const date = (field: string) => [...form.entries()].find(([k]) => k.endsWith(field))![1];
      const asked = { hospital: form.get(menu) ?? "", from: date("txtFromDate"), to: date("txtToDate") };
      searches.push(asked);
      const a = answer(asked);
      if (a === "fault") return html(framed(`<p>${FAULT}</p>`, menu, hospitals));
      if (a === "signed-out") return html(LOGIN);
      if (a === "redirect") return new Response("", { status: 302, headers: { location: "/OnlineWeb/General/Error.aspx" } });
      if (a === "bot") throw new UpstreamError("BOT_CHALLENGE");
      if (a === "500") return html("<html><body>Server Error</body></html>", 500);
      return html(framed(grid(a), menu, hospitals));
    },
  } as unknown as ClalitTransport);

  const run = async <T>(read: (options: ListDocumentsOptions) => Promise<T[]>) => {
    const failed: FailedHospital[][] = [];
    const cuts: Truncation[] = [];
    const rows = await read({ fromDate: "01.02.2025", toDate: "04.02.2025", onFailedHospitals: (f) => failed.push(f), onTruncated: (c) => cuts.push(c) });
    return { rows, failed, cuts };
  };
  const list = (source = "hospital_summaries") => run((o) => readers.listDocuments(source, o));
  const records = (source: string) => run((o) => readers.listRecords(source, o));
  return { readers, list, records, searches };
}

const many = (n: number, date = "02.02.2025", first = 1): Doc[] => Array.from({ length: n }, (_, i) => ({ id: first + i, date }));
const one = (id: number) => many(1, "02.02.2025", id);
const hospital = (value: string) => ({ value, name: `בית חולים ${value}` });
const ids = (rows: Array<{ details: string[] }>) => rows.map((r) => r.details.at(-1));
const ten = Array.from({ length: 10 }, (_, i) => String(i + 1));
const dayOf = (d: string) => Number(d.slice(0, 2));
/** The rows of the asked range, the first 10 of them: what a grid without a pager shows. */
const inRange = (rows: Doc[], s: Search) => rows.filter((r) => dayOf(r.date) >= dayOf(s.from) && dayOf(r.date) <= dayOf(s.to)).slice(0, 10);

describe("hospital summaries with a hospital that fails", () => {
  test.each([
    ["2", "1"],
    ["1", "2"],
  ])("hospital %s failing keeps the rows of hospital %s", async (bad, good) => {
    const { rows, failed } = await portal((s) => (s.hospital === bad ? "fault" : one(Number(s.hospital)))).list();
    expect(ids(rows)).toEqual([`row-${good}`]);
    expect(rows[0]!.details[0]).toBe(`בית חולים ${good}`);
    expect(failed).toEqual([[hospital(bad)]]);
  });

  test.each([[["1"]], [["1", "2"]]])("every hospital of %j failing is an error", async (hospitals) => {
    const told: FailedHospital[][] = [];
    const p = portal(() => "fault", hospitals);
    await expect(p.readers.listDocuments("hospital_summaries", { onFailedHospitals: (f) => told.push(f) })).rejects.toMatchObject({ code: "PORTAL_TEMPORARY_FAULT" });
    expect(told).toEqual([]);
  });

  test("the first three of ten failing is an error, and the others are not asked", async () => {
    const p = portal(() => "fault", ten);
    await expect(p.list()).rejects.toMatchObject({ code: "PORTAL_TEMPORARY_FAULT" });
    expect(p.searches.map((s) => s.hospital)).toEqual(["1", "2", "3"]);
  });

  test("goes on when one had answered, also with nothing", async () => {
    const { rows, failed } = await portal((s) => (s.hospital === "1" ? [] : "fault"), ten).list();
    expect(rows).toEqual([]);
    expect(failed[0]).toHaveLength(9);
  });

  test("a faulting half of a split keeps the rows read, once each", async () => {
    // The whole range and its older half fill a page; the newest search of the split faults.
    const p = portal((s) => (s.hospital === "2" ? [] : s.from === "01.02.2025" ? many(10) : "fault"));
    const { rows, failed } = await p.list();
    expect(rows).toHaveLength(10);
    expect(failed).toEqual([[hospital("1")]]);
  });

  test.each([
    ["signed-out", { code: "REAUTHENTICATION_REQUIRED" }],
    ["redirect", { code: "UNEXPECTED_REDIRECT" }],
    ["bot", { code: "BOT_CHALLENGE" }],
    ["500", { code: "UPSTREAM_ERROR" }],
  ] as const)("%s stops the whole read at once", async (bad, error) => {
    const p = portal((s) => (s.hospital === "2" ? bad : one(1)), ["1", "2", "3"]);
    await expect(p.list()).rejects.toMatchObject(error);
    expect(p.searches.map((s) => s.hospital)).toEqual(["1", "2"]);
  });
});

describe.each([
  ["documents", "visit_summaries"],
  ["records", "medication_approvals"],
] as const)("a full page of one day (%s)", (kind, source) => {
  const read = (p: ReturnType<typeof portal>) => (kind === "documents" ? p.list(source) : p.records(source));

  test.each([
    [10, [{ fullPage: true, fullDays: ["02.02.2025"] }]],
    [9, []],
  ])("%i rows", async (n, expected) => {
    const rows = many(n);
    expect((await read(portal((s) => inRange(rows, s)))).cuts).toEqual(expected);
  });

  test("a wide range that splits into days that fit says nothing", async () => {
    const rows = [...many(6, "01.02.2025"), ...many(6, "04.02.2025", 100)];
    const answer = await read(portal((s) => inRange(rows, s)));
    expect(answer.rows).toHaveLength(12);
    expect(answer.cuts).toEqual([]);
  });

  test("full days are said once, oldest first", async () => {
    const rows = [...many(10, "03.02.2025"), ...many(10, "01.02.2025", 100)];
    expect((await read(portal((s) => inRange(rows, s)))).cuts).toEqual([{ fullPage: true, fullDays: ["01.02.2025", "03.02.2025"] }]);
  });
});

test.each(["hospital_summaries", "imaging_hospitals"])("%s: the same full day of two hospitals is listed once", async (source) => {
  const menu = source === "hospital_summaries" ? select : recordSource(source)!.search!.fanOutSelect!;
  const p = portal((s) => inRange(many(10, "02.02.2025", Number(s.hospital) * 100), s), ["1", "2"], menu);
  const { cuts } = source === "hospital_summaries" ? await p.list(source) : await p.records(source);
  expect(cuts).toEqual([{ fullPage: true, fullDays: ["02.02.2025"] }]);
});

test.each([
  [10, [{ fullPage: true }]],
  [9, []],
])("form17 with %i rows", async (n, expected) => {
  const p = portal(() => [], ["1"], select, many(n));
  expect((await p.list("form17")).cuts).toEqual(expected);
});

test("what a full page says does not speak of the page limit or a range to ask for", () => {
  for (const cut of [{ fullPage: true as const }, { fullPage: true as const, fullDays: ["02.02.2025"] }]) {
    const fields = truncationFields(cut);
    expect(fields).toMatchObject({ truncated: true, fullPage: true });
    expect(fields.advice).toContain("May be more");
    expect(fields.advice).not.toMatch(/40-page|--from|--to/);
  }
  expect(truncationFields({ fullPage: true })).not.toHaveProperty("fullDays");
});
