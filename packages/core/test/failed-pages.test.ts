import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { DOCUMENT_SOURCE_IDS, documentSource } from "../src/documents/index.js";
import { ReauthenticationRequired } from "../src/errors.js";
import { ALL_RECORD_SOURCES, RECORD_SOURCE_IDS, recordSource } from "../src/records/index.js";
import { ClalitReaders } from "../src/readers.js";
import type { ClalitTransport } from "../src/transport.js";

// Every page here is made up.
const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixture = (name: string) => readFileSync(join(fixtures, name), "utf8");

interface Answer {
  body: string;
  status?: number;
  location?: string;
}

/** One request as a test sees it: its number (from 1), and the form it posted. */
interface Asked {
  n: number;
  method: string;
  form: URLSearchParams;
}

function readers(answer: (asked: Asked) => Answer) {
  let n = 0;
  return new ClalitReaders({
    assertNotIdleExpired(): void {},
    async request(_input: string | URL, init?: RequestInit): Promise<Response> {
      const { body, status = 200, location } = answer({
        n: ++n,
        method: init?.method ?? "GET",
        form: new URLSearchParams(String(init?.body ?? "")),
      });
      return new Response(body, { status, headers: { "content-type": "text/html", ...(location ? { location } : {}) } });
    },
  } as unknown as ClalitTransport);
}

const ERROR_PAGE: Answer = { status: 500, body: "<html><body><h1>Server Error</h1></body></html>" };
const ELSEWHERE: Answer = { status: 302, location: "/OnlineWeb/General/Error.aspx", body: "" };

/** A page as the portal would frame it: a form with its state, and a dropdown with the options given. */
function framed(content: string, select?: string, options: string[] = ["1"]): string {
  const dropdown = select
    ? `<select name="${select}"><option value="0">בחר</option>${options.map((v) => `<option value="${v}">בית חולים ${v}</option>`).join("")}</select>`
    : "";
  return `<html><body><form><input type="hidden" name="__VIEWSTATE" value="vs"/>${dropdown}${content}</form></body></html>`;
}

interface Source {
  name: string;
  list: (r: ClalitReaders) => Promise<unknown[]>;
  /** The source's fan-out dropdown, when it has one. */
  select?: string;
  /** The source's page when there really is nothing to list. */
  empty?: string;
  /** What the source's own page shows around the list, enough to pass for it. */
  chrome?: string;
}

const SOURCES: Source[] = [
  {
    name: "labs",
    list: (r) => r.listLabs(),
    empty: framed(`<table id="gvTestListInDateRange"><tr><th>תאריך</th></tr></table>`),
    chrome: "<h1>בדיקות מעבדה</h1>",
  },
  {
    name: "prescriptions",
    list: (r) => r.listPrescriptions(),
    empty: fixture("prescriptions-list-empty.html"),
    chrome: `<input name="dateRange$txtFromDate"/>`,
  },
  {
    name: "lab-orders",
    list: (r) => r.listLabOrders(),
    empty: fixture("lab-orders-list-empty.html"),
    chrome: `<div id="divLabOrders"></div>`,
  },
  ...DOCUMENT_SOURCE_IDS.map((id) => ({
    name: id,
    list: (r: ClalitReaders) => r.listDocuments(id),
    ...(documentSource(id)!.search?.fanOutSelect ? { select: documentSource(id)!.search!.fanOutSelect! } : {}),
  })),
  ...RECORD_SOURCE_IDS.map((id) => ({
    name: id,
    list: (r: ClalitReaders) => r.listRecords(id),
    ...(recordSource(id)!.search?.fanOutSelect ? { select: recordSource(id)!.search!.fanOutSelect! } : {}),
    ...(id === "referrals" ? { empty: fixture("referrals-list-empty.html") } : {}),
  })),
];

test("every list source is in the table", () => {
  expect(RECORD_SOURCE_IDS).toHaveLength(ALL_RECORD_SOURCES.length);
  expect(SOURCES).toHaveLength(3 + DOCUMENT_SOURCE_IDS.length + ALL_RECORD_SOURCES.length);
});

const FAULT = "תקלה זמנית. נסה שוב מאוחר יותר";
const API_SOURCES = new Set(ALL_RECORD_SOURCES.filter((s) => s.kind === "api").map((s) => s.id));

describe.each(SOURCES)("$name", ({ name, list, select, empty, chrome = "" }) => {
  // The JSON endpoints' empty answer is data; every other source's is a page.
  const emptyPage = API_SOURCES.has(name) ? "[]" : (empty ?? framed("<p>לא נמצאו תוצאות</p>", select));
  const serve = (body: string) => list(readers(() => ({ body })));

  test("an HTTP 500 page is an error, not an empty list", async () => {
    await expect(list(readers(() => ERROR_PAGE))).rejects.toMatchObject({
      code: "UPSTREAM_ERROR",
      status: 500,
      message: expect.stringMatching(/HTTP 500.*does not mean there are no records/),
    });
  });

  test("a redirect that is not to sign-in is an error", async () => {
    await expect(list(readers(() => ELSEWHERE))).rejects.toMatchObject({ code: "UNEXPECTED_REDIRECT", status: 302 });
  });

  test("the portal's visible fault is an error, although the page looks like the source's own", async () => {
    await expect(serve(framed(`${chrome}<div><span>${FAULT}</span></div>`, select))).rejects.toMatchObject({ code: "PORTAL_TEMPORARY_FAULT" });
  });

  test("a fault page without a form is reported as the fault", async () => {
    await expect(serve(`<html><body><p>${FAULT}</p></body></html>`)).rejects.toMatchObject({ code: "PORTAL_TEMPORARY_FAULT" });
  });

  test("a sign-in page asks to sign in again", async () => {
    await expect(serve(fixture("login-page.html"))).rejects.toThrow(ReauthenticationRequired);
  });

  test("a really empty page is an empty list, with hidden fault text too", async () => {
    await expect(serve(emptyPage)).resolves.toEqual([]);
    if (API_SOURCES.has(name)) return;
    for (const hidden of [`<span style="display:none">${FAULT}</span>`, `<div><span class="NoDisplay">${FAULT}</span></div>`]) {
      await expect(serve(emptyPage.replace("</form>", `${hidden}</form>`))).resolves.toEqual([]);
    }
  });
});

describe("a failure partway through a list gives no partial rows", () => {
  const row = (date: string) =>
    `<tr class="ClalitGridRow"><td>${date}</td><td><a data-actionurl="/OnlineWeb/api/Rentgen/GetPDFDocument/${date.replace(/\./g, "")}/1">v</a></td></tr>`;
  const grid = (content: string) => `<table id="x_MedicineSearchCustomGrid"><tr><th>תאריך</th></tr>${content}</table>`;
  const FAULT_PAGE: Answer = { body: framed(`<p>${FAULT}</p>`) };

  test("the search after a good page fails", async () => {
    for (const source of ["visit_summaries", "medication_approvals"]) {
      const r = readers(({ method }) => (method === "POST" ? ERROR_PAGE : { body: framed("") }));
      const listed = documentSource(source) ? r.listDocuments(source) : r.listRecords(source);
      await expect(listed).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });
    }
  });

  test.each([
    {
      name: "labs",
      page: framed(
        `<table id="gvTestListInDateRange"><tr><th>תאריך</th><th>שם</th></tr><tr><td>01.02.2026</td><td><a href="/OnlineWeb/Services/Labs/LabTestDetails.aspx?s=a&amp;d=b&amp;ls=c">בדיקה</a></td></tr></table><a id="x_gvTestListInDateRange_PagerLink-2">2</a>`,
      ),
      list: (r: ClalitReaders) => r.listLabs(),
    },
    { name: "prescriptions", page: fixture("prescriptions-list.html").replace("</form>", `<a href="PatientPrescriptionsex.aspx?page=2">2</a></form>`), list: (r: ClalitReaders) => r.listPrescriptions() },
    {
      name: "a record pager",
      page: framed(`${grid(row("01.02.2026"))}<a href="javascript:__doPostBack('${recordSource("medicines_purchased")!.pagerLinkPrefix}2','')">2</a>`),
      list: (r: ClalitReaders) => r.listRecords("medicines_purchased", { fromDate: "01.01.2026", toDate: "01.02.2026" }),
    },
    {
      name: "referrals",
      page: framed(`<div class="dataHead"></div><a id="x_MedicalReferralsList_btnNext" href="javascript:__doPostBack('next','')">next</a>`),
      list: (r: ClalitReaders) => r.listRecords("referrals"),
    },
  ])("page 2 of $name fails", async ({ page, list }) => {
    for (const bad of [ERROR_PAGE, FAULT_PAGE]) {
      // Page 1 is the GET and the search; the third request is page 2.
      let asked = 0;
      const r = readers(({ n }) => ((asked = n) < 3 ? { body: page } : bad));
      await expect(list(r)).rejects.toMatchObject({ code: bad === ERROR_PAGE ? "UPSTREAM_ERROR" : "PORTAL_TEMPORARY_FAULT" });
      expect(asked).toBe(3);
    }
  });

  test("the second hospital of a fan-out search fails: the first one's rows, and the second is named", async () => {
    const select = recordSource("imaging_hospitals")!.search!.fanOutSelect!;
    const r = readers(({ method, form }) =>
      method === "POST" && form.get(select) === "2" ? FAULT_PAGE : { body: framed(method === "POST" ? grid(row("01.02.2026")) : "", select, ["1", "2"]) },
    );
    const failed: unknown[] = [];
    await expect(r.listRecords("imaging_hospitals", { onFailedHospitals: (f) => failed.push(...f) })).resolves.toHaveLength(1);
    expect(failed).toEqual([{ value: "2", name: "בית חולים 2" }]);
  });

  test("a fault for a wide range is halved until it answers; a fault for every range is an error", async () => {
    const from = `${recordSource("medicines_purchased")!.search!.fromField}`;
    const to = `${recordSource("medicines_purchased")!.search!.toField}`;
    const year = (form: URLSearchParams, field: string) => Number(form.get(field)!.slice(-4));
    let answered = 0;
    const r = readers(({ method, form }) => {
      if (method !== "POST") return { body: framed("") };
      if (year(form, to) - year(form, from) > 10) return FAULT_PAGE;
      return { body: framed(grid(row(`0${++answered}.02.2026`))) };
    });
    const rows = await r.listRecords("medicines_purchased", { toDate: "31.12.2026" });
    expect(answered).toBeGreaterThan(1);
    expect(rows).toHaveLength(answered);

    const always = readers(({ method }) => (method === "POST" ? FAULT_PAGE : { body: framed("") }));
    await expect(always.listRecords("medicines_purchased")).rejects.toMatchObject({ code: "PORTAL_TEMPORARY_FAULT" });
  });
});
