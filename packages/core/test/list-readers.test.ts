import { describe, expect, test } from "vitest";
import { ClalitReaders } from "../src/readers.js";
import { recordSource } from "../src/records/index.js";
import type { ClalitTransport } from "../src/transport.js";

// Every page here is made up.
const select = recordSource("hospital_visits")!.search!.fanOutSelect!;
const framed = (content: string) => `<html><body><form><input type="hidden" name="__VIEWSTATE" value="vs"/>${content}</form></body></html>`;
const menu = (values: string[]) =>
  `<select name="${select}"><option value="0">בחר</option>${values.map((v) => `<option value="${v}">MARKHOSPITAL${v}</option>`).join("")}</select>`;
const GRID = `<table class="ClalitGridTable" id="x_gvTestListInDateRange"><tr><th>תאריך</th><th>שם</th></tr><tr class="ClalitGridRow"><td>01.02.2026</td><td>EXAMPLE</td></tr></table>`;

/** `answer` gets the hospital a search posted; the landing page (a GET) carries the menu. */
function portal(values: string[], answer: (hospital: string) => string) {
  const asked: string[] = [];
  const readers = new ClalitReaders({
    assertNotIdleExpired(): void {},
    async request(_url: string | URL, init?: RequestInit): Promise<Response> {
      const hospital = new URLSearchParams(String(init?.body ?? "")).get(select);
      if (init?.method === "POST") asked.push(hospital ?? "");
      return new Response(init?.method === "POST" ? answer(hospital ?? "") : framed(menu(values)));
    },
  } as unknown as ClalitTransport);
  return { readers, asked };
}

async function visits(values: string[], answer: (hospital: string) => string) {
  const { readers, asked } = portal(values, answer);
  const seen = { unconfirmed: false, failed: [] as Array<{ name: string; rule?: string }> };
  const rows = await readers.listRecords("hospital_visits", {
    onUnconfirmedEmpty: () => (seen.unconfirmed = true),
    onFailedHospitals: (f) => seen.failed.push(...f),
  });
  return { ...seen, rows, asked };
}

const unknown = framed("<p>MARKTEXT</p>");

describe("a search per hospital", () => {
  test("one unknown page is named with its rule, and the others are returned", async () => {
    const result = await visits(["1", "2"], (h) => (h === "1" ? unknown : framed(menu(["1", "2"]) + GRID)));
    expect(result.rows).toHaveLength(1);
    expect(result.failed).toMatchObject([{ name: "MARKHOSPITAL1", rule: expect.stringMatching(/^LIST_NO_HOSPITAL_MENU: /) }]);
    expect(result.failed[0]!.rule).not.toContain("MARK");
  });

  test("all unknown is an error, and the first three unknown stop the search", async () => {
    await expect(visits(["1", "2"], () => unknown)).rejects.toMatchObject({ code: "LIST_NO_HOSPITAL_MENU" });
    const { readers, asked } = portal(["1", "2", "3", "4", "5"], () => unknown);
    await expect(readers.listRecords("hospital_visits")).rejects.toMatchObject({ code: "LIST_NO_HOSPITAL_MENU" });
    expect(new Set(asked)).toEqual(new Set(["1", "2", "3"]));
  });

  test("menus and no rows anywhere is unconfirmed, with no failed hospital", async () => {
    expect(await visits(["1", "2"], () => framed(menu(["1", "2"])))).toMatchObject({ rows: [], unconfirmed: true, failed: [] });
  });

  test("an empty hospital menu is unconfirmed", async () => {
    expect(await visits([], () => framed(menu([])))).toMatchObject({ rows: [], unconfirmed: true, failed: [] });
  });
});

describe("the portal's nothing-found mark, hospital by hospital", () => {
  const marked = () => framed(menu(["1", "2"]) + '<div class="NoResultsWrapper"><span>לא נמצאו תוצאות להצגה.</span></div>');

  test("confirms only when every hospital shows it", async () => {
    expect(await visits(["1", "2"], marked)).toMatchObject({ rows: [], unconfirmed: false, failed: [] });
    expect(await visits(["1", "2"], (h) => (h === "1" ? marked() : framed(menu(["1", "2"]))))).toMatchObject({ rows: [], unconfirmed: true });
  });

  test("does not confirm when a hospital failed", async () => {
    const result = await visits(["1", "2"], (h) => (h === "1" ? unknown : marked()));
    expect(result).toMatchObject({ rows: [], unconfirmed: true });
    expect(result.failed).toHaveLength(1);
  });
});

describe("documents without a PDF", () => {
  const action = (id: number) => `<a data-actionurl="/OnlineWeb/api/SummaryLetterPdf/DoesPdfExists/2/1?docId=${id}">v</a>`;
  const row = (date: string, button = "") => `<tr class="ClalitGridRow"><td>${date}</td><td>EXAMPLE</td><td class="ClalitGridActions">${button}</td></tr>`;
  const table = (...rows: string[]) => framed(`<table class="ClalitGridTable"><tr><th>תאריך</th><th>שם</th><th></th></tr>${rows.join("")}</table>`);
  /** form17 is one page with no search, so the landing page is the list. */
  const form17 = (page: string) =>
    new ClalitReaders({ assertNotIdleExpired(): void {}, request: async () => new Response(page) } as unknown as ClalitTransport).listDocuments("form17");

  test("are listed in order without a ref, equal ones both", async () => {
    const bare = row("02.02.2026");
    const rows = await form17(table(row("03.02.2026", action(1)), bare, bare, row("01.02.2026", action(2))));
    expect(rows.map((r) => [r.date, Boolean(r.noDocument), Boolean(r.refToken), Boolean(r.ref)])).toEqual([
      ["03.02.2026", false, true, true],
      ["02.02.2026", true, false, false],
      ["02.02.2026", true, false, false],
      ["01.02.2026", false, true, true],
    ]);
  });

  test("a list where no row has an action is an error", async () => {
    await expect(form17(table(row("02.02.2026"), row("01.02.2026")))).rejects.toMatchObject({ code: "LIST_NO_ACTION" });
  });
});

test("an empty second page of hospital lab results is an error, not the end of the list", async () => {
  const source = recordSource("hospital_labs")!;
  const hospital = source.search!.fanOutSelect!;
  const grid = `<table id="x_gvTestListInDateRange"><tr><th>תאריך</th><th>מספר</th></tr><tr class="ClalitGridRow"><td>01.02.2026</td><td>111</td></tr></table><a href="javascript:__doPostBack('${source.pagerLinkPrefix}2','')">2</a>`;
  let posts = 0;
  const readers = new ClalitReaders({
    assertNotIdleExpired(): void {},
    request: async (_url: string | URL, init?: RequestInit) =>
      new Response(init?.method !== "POST" ? framed("") : ++posts === 1 ? framed(grid) : framed("")),
  } as unknown as ClalitTransport);
  await expect(readers.getHospitalLabResult({ context: { select: hospital, value: "1" }, testNumber: "111" })).rejects.toMatchObject({ code: "LIST_PAGE_EMPTY" });
});
