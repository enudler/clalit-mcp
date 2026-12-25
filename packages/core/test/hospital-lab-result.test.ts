import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { ReauthenticationRequired } from "../src/errors.js";
import { ClalitReaders } from "../src/readers.js";
import { recordSource } from "../src/records/index.js";
import type { ClalitTransport } from "../src/transport.js";

// Every test, number and date here is made up.
const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const DETAIL = readFileSync(join(fixtures, "lab-detail.html"), "utf8");
const LOGIN = readFileSync(join(fixtures, "login-page.html"), "utf8");
const source = recordSource("hospital_labs")!;
const search = source.search!;

interface Row {
  date: string;
  section: string;
  number: string;
}
const row = (number: string, section = "Section A", date = "05.03.2020"): Row => ({ date, section, number });

/**
 * A portal that searches by range, shows `size` rows per page and, like the real one, issues new result
 * links on every render: only a link of the latest render opens, an older one redirects.
 */
function portal(rows: Row[], { size = 2, searchAnswer }: { size?: number; searchAnswer?: string } = {}) {
  const searches: Array<{ from: string; to: string }> = [];
  const pages: number[] = [];
  const opened: string[] = [];
  let requests = 0;
  let render = 0;
  const ms = (d: string) => Date.UTC(Number(d.slice(6)), Number(d.slice(3, 5)) - 1, Number(d.slice(0, 2)));
  const html = (body: string) => new Response(body, { status: 200, headers: { "content-type": "text/html" } });
  const framed = (content: string) => `<html><body><form><input type="hidden" name="__VIEWSTATE" value="vs"/>${content}</form></body></html>`;
  const readers = new ClalitReaders({
    assertNotIdleExpired(): void {},
    async request(input: string | URL, init?: RequestInit): Promise<Response> {
      requests++;
      const url = String(input);
      if (url.includes("HospitalsLabTestDetails.aspx")) {
        opened.push(url);
        const asked = new URL(url, "https://e-services.clalit.co.il").searchParams;
        return html(Number(asked.get("d")) === render ? DETAIL : "<html>Object moved</html>");
      }
      if (init?.method !== "POST") return html(framed(""));
      if (searchAnswer) return html(searchAnswer);
      const form = new URLSearchParams(String(init.body));
      const from = form.get(search.fromField)!;
      const to = form.get(search.toField)!;
      const target = form.get("__EVENTTARGET")!;
      const page = target.startsWith(source.pagerLinkPrefix!) ? Number(target.slice(source.pagerLinkPrefix!.length)) : 1;
      if (page === 1) searches.push({ from, to });
      pages.push(page);
      render++;
      const found = rows.filter((r) => ms(r.date) >= ms(from) && ms(r.date) <= ms(to));
      const body = found
        .slice((page - 1) * size, page * size)
        .map(
          (r) =>
            `<tr class="ClalitGridRow"><td>${r.date}</td><td>${r.section}</td><td>${r.number}</td><td><a href="HospitalsLabTestDetails.aspx?s=${r.number || "none"}&amp;d=${render}&amp;h=1">view</a></td></tr>`,
        )
        .join("");
      const next = page * size < found.length ? `<a href="javascript:__doPostBack('${source.pagerLinkPrefix}${page + 1}','')">${page + 1}</a>` : "";
      return html(framed(`<table id="${source.gridId}"><tr><th>תאריך</th><th>תחום המעבדה</th><th>מספר הבדיקה</th><th>פעולות</th></tr>${body}</table>${next}`));
    },
  } as unknown as ClalitTransport);
  const get = (by: { date?: string; testNumber?: string; section?: string }) =>
    readers.getHospitalLabResult({ context: { select: search.fanOutSelect!, value: "1" }, ...by });
  return { get, searches, pages, opened, requests: () => requests };
}

const numbers = (opened: string[]) => opened.map((u) => new URL(u, "https://e-services.clalit.co.il").searchParams.get("s"));

describe("a hospital lab result by date", () => {
  test.each([
    ["on one page", 2],
    ["on different pages", 1],
  ])("two tests of a day %s are refused and listed", async (_name, size) => {
    const p = portal([row("100", "Section A"), row("101", "Section B")], { size });
    await expect(p.get({ date: "05.03.2020" })).rejects.toMatchObject({
      code: "SEVERAL_TESTS",
      message: expect.stringContaining("100 (Section A), 101 (Section B). Ask again with one test number"),
    });
    expect(p.opened).toEqual([]);
  });

  test("only that day is searched", async () => {
    const p = portal([row("99", "Section A", "04.03.2020"), row("100"), row("101", "Section A", "06.03.2020")]);
    await p.get({ date: "05.03.2020" });
    expect(p.searches).toEqual([{ from: "05.03.2020", to: "05.03.2020" }]);
    expect(numbers(p.opened)).toEqual(["100"]);
  });

  test("a match on an earlier page is searched for again, so its link is the latest", async () => {
    const p = portal([row("100", "Section A"), row("101", "Section B")], { size: 1 });
    await expect(p.get({ date: "05.03.2020", section: "Section A" })).resolves.toMatchObject({ analytes: expect.any(Array) });
    expect(p.pages).toEqual([1, 2, 1]);
    expect(numbers(p.opened)).toEqual(["100"]);
  });

  test("a match on the last page is opened without another search", async () => {
    const p = portal([row("100", "Section A"), row("101", "Section B")], { size: 1 });
    await p.get({ date: "05.03.2020", section: "Section B" });
    expect(p.pages).toEqual([1, 2]);
    expect(numbers(p.opened)).toEqual(["101"]);
  });

  test("identical rows are one test", async () => {
    const p = portal([row("100"), row("100")], { size: 1 });
    await p.get({ date: "05.03.2020" });
    expect(numbers(p.opened)).toEqual(["100"]);
  });

  test("a test without a number is listed as such", async () => {
    const p = portal([row("100"), row("", "Section B")]);
    await expect(p.get({ date: "05.03.2020" })).rejects.toMatchObject({
      message: expect.stringMatching(/100 \(Section A\), no test number \(Section B\).*`export` reads every result/),
    });
  });

  test("a test number still works on a day with two tests, over the whole range", async () => {
    const p = portal([row("100"), row("101", "Section B")]);
    await p.get({ testNumber: "101", date: "05.03.2020" });
    expect(p.searches[0]!.from).toBe(search.minDate);
    expect(numbers(p.opened)).toEqual(["101"]);
  });

  test("a day without a test is DETAIL_NOT_FOUND", async () => {
    await expect(portal([row("100")]).get({ date: "06.03.2020" })).rejects.toMatchObject({ code: "DETAIL_NOT_FOUND" });
  });

  test("a date in another format is refused before any request", async () => {
    const p = portal([row("100")]);
    await expect(p.get({ date: "2020-03-05" })).rejects.toMatchObject({ code: "INVALID_DATE" });
    expect(p.requests()).toBe(0);
  });

  test("a fault and a sign-in page stay what they are", async () => {
    const fault = "<html><body><p>תקלה זמנית. נסה שוב מאוחר יותר</p></body></html>";
    await expect(portal([], { searchAnswer: fault }).get({ date: "05.03.2020" })).rejects.toMatchObject({ code: "PORTAL_TEMPORARY_FAULT" });
    await expect(portal([], { searchAnswer: LOGIN }).get({ date: "05.03.2020" })).rejects.toThrow(ReauthenticationRequired);
  });
});
