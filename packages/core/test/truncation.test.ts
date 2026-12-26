import { describe, expect, test } from "vitest";
import { LABS_LIST_FIELDS } from "../src/constants.js";
import { ClalitReaders } from "../src/readers.js";
import type { ClalitTransport } from "../src/transport.js";
import { newestDate, oldestDate, truncationFields, type Truncation } from "../src/truncation.js";

// Every name, date and value here is made up.
const PAGER = "ctl00$ctl00$cphBody$bodyContent$";

/** `dd.MM.yyyy`, `n` days before 01.06.2025. */
function daysBack(n: number, separator = "."): string {
  const d = new Date(Date.UTC(2025, 5, 1 - n));
  return [d.getUTCDate(), d.getUTCMonth() + 1, d.getUTCFullYear()].map((v) => String(v).padStart(2, "0")).join(separator);
}

const form = (body: string) => `<html><body><form><input type="hidden" name="__VIEWSTATE" value="vs"/>${body}</form></body></html>`;
const ok = (html: string) => new Response(html, { status: 200, headers: { "content-type": "text/html" } });
const link = (target: string, argument = "") => `<a href="javascript:__doPostBack('${target}','${argument}')">x</a>`;

interface Post {
  params: URLSearchParams;
  page: number;
}

/** A portal whose GET is an empty form and whose POSTs are answered by `answer`; page numbers come from the pager posted. */
function portal(answer: (post: Post) => Response | string, landing = form("")) {
  const posts: Post[] = [];
  let referralPage = 1;
  const transport = {
    assertNotIdleExpired(): void {},
    async request(_url: string | URL, init?: RequestInit): Promise<Response> {
      if ((init?.method ?? "GET") === "GET") return ok(landing);
      const params = new URLSearchParams(String(init?.body));
      const target = params.get("__EVENTTARGET") ?? "";
      let page = Number(/PagerLink-(\d+)$/.exec(target)?.[1] ?? (params.get("__EVENTARGUMENT") || 1));
      if (target.endsWith("MedicalReferralsList$btnNext")) page = ++referralPage;
      else if (target.includes("MedicineSearch") || target.includes("btnShow")) referralPage = 1;
      const post = { params, page };
      posts.push(post);
      const out = answer(post);
      return typeof out === "string" ? ok(out) : out;
    },
  } as unknown as ClalitTransport;
  return { readers: new ClalitReaders(transport), posts };
}

/** Rows of page `page`, newest first: each one day older than the one before. */
const pageDays = (page: number, size: number) => Array.from({ length: size }, (_, i) => (page - 1) * size + i);

function labsPage(page: number, pages: number, size = 5): string {
  const rows = pageDays(page, size)
    .map((n) => `<tr><td>${daysBack(n)}</td><td><a href="LabTestDetails.aspx?s=s${n}&amp;d=d${n}&amp;ls=l">בדיקה לדוגמה ${n}</a></td><td>סיכום</td></tr>`)
    .join("");
  return form(`<table><tr><th>תאריך</th><th>שם</th><th></th></tr>${rows}</table>${page < pages ? link(`${PAGER}LabsHistory1$gvTestListInDateRange$PagerLink-${page + 1}`) : ""}`);
}

function rxPage(page: number, pages: number): string {
  const rows = pageDays(page, 2)
    .map(
      (n) => `<tr><td class="colPrescriptionFullNo">RX-${n}</td><td><table><tr><td><div id="pnlMedicalDetails" data-prescription="rx${n}" data-medicineId="med${n}" data-medicineFormName="TAB" data-medicineStartDate="${daysBack(n, "/")};"><span id="colMedicineName">EXAMPLE ${n}</span></div></td></tr></table></td></tr>`,
    )
    .join("");
  const next = page < pages ? link("ctl00$ctl00$cphBody$bodyContent$gridPager", String(page + 1)) : "";
  return form(`<input type="hidden" name="${PAGER}gridPager$hiddenPager" value="${page}"/><table class="DrugsTable">${rows}</table>${next}`);
}

function gridRows(days: number[], gridId = "MedicineSearchCustomGrid"): string {
  return `<table class="ClalitGridTable" id="x_${gridId}"><tr><th>תאריך</th><th>שם</th></tr>${days
    .map((n) => `<tr class="ClalitGridRow"><td>${daysBack(n)}</td><td>EXAMPLE ${n}</td></tr>`)
    .join("")}</table>`;
}

const medicinesPage = (page: number, pages: number) =>
  form(gridRows(pageDays(page, 3)) + (page < pages ? link(`${PAGER}MedicineSearchCustomGrid$PagerLink-${page + 1}`) : ""));

function referralsPage(page: number, pages: number, contentPage = page): string {
  const rows = pageDays(contentPage, 2)
    .map(
      (n) => `<div class="dataHead"><div class="text"><span class="info"><span class="medicalReferralheaderData">${daysBack(n)}</span></span></div>
<a class="GridBtn" data-actionurl="/OnlineWeb/api/MedicalReferral/DoesPdfExists/${n}">הצגה</a></div>`,
    )
    .join("");
  const next = page < pages ? `<a id="x_MedicalReferralsList_btnNext" href="javascript:__doPostBack('n','')">הבא</a>` : "";
  return form(rows + next);
}

type Read = (readers: ClalitReaders, onTruncated: (cut: Truncation) => void) => Promise<unknown[]>;

const LISTS: Array<{ name: string; size: number; page: (page: number, pages: number) => string; read: Read }> = [
  { name: "labs", size: 5, page: labsPage, read: (r, onTruncated) => r.listLabs({ onTruncated }) },
  { name: "prescriptions", size: 2, page: rxPage, read: (r, onTruncated) => r.listPrescriptions({ onTruncated }) },
  { name: "medicines_purchased", size: 3, page: medicinesPage, read: (r, onTruncated) => r.listRecords("medicines_purchased", { onTruncated }) },
  { name: "referrals", size: 2, page: referralsPage, read: (r, onTruncated) => r.listRecords("referrals", { onTruncated }) },
];

/** An empty list is accepted only with the portal's own mark for it; these are all of them on one page. */
const EMPTY = `<p id="LabsHistory rptPatientPrescriptions">לא נמצאו תוצאות. אין מרשמים להצגה</p>
<div class="NoPrescriptionFound">לא נמצאו מרשמים.</div>
<span id="ctl00_ctl00_cphBody_bodyContent_MedicalReferralsList_lblNoResultsMessage">לא נמצאו נתונים להצגה.</span>`;

async function collect(read: Read, readers: ClalitReaders) {
  const cuts: Truncation[] = [];
  const rows = await read(readers, (c) => cuts.push(c));
  return { rows, cuts };
}

describe.each(LISTS)("$name at the page limit", ({ size, page: render, read }) => {
  test("40 pages are the whole list", async () => {
    const { readers, posts } = portal(({ page }) => render(page, 40));
    const { rows, cuts } = await collect(read, readers);
    expect(rows).toHaveLength(40 * size);
    expect(cuts).toEqual([]);
    expect(posts).toHaveLength(40);
  });

  test("41 pages are cut: said once, with the oldest date read, and page 41 is not asked for", async () => {
    const { readers, posts } = portal(({ page }) => render(page, 41));
    const { rows, cuts } = await collect(read, readers);
    expect(rows).toHaveLength(40 * size);
    expect(cuts).toEqual([{ oldestDateRead: daysBack(40 * size - 1) }]);
    expect(posts).toHaveLength(40);
    expect(Math.max(...posts.map((p) => p.page))).toBe(40);
  });

  test("a short list, one without a pager and an empty one say nothing", async () => {
    for (const html of [render(1, 1), form(EMPTY)]) {
      const { readers } = portal(() => html);
      expect((await collect(read, readers)).cuts).toEqual([]);
    }
  });

  test("a failed page 40 is an error, not a cut list", async () => {
    const { readers } = portal(({ page }) => (page === 40 ? new Response("error", { status: 500 }) : render(page, 60)));
    const cuts: Truncation[] = [];
    await expect(read(readers, (c) => cuts.push(c))).rejects.toThrow();
    expect(cuts).toEqual([]);
  });
});

test("60 pages of 5 lab rows give 200 rows and say there are more; a narrower range that fits says nothing", async () => {
  const { readers, posts } = portal(({ page, params }) => labsPage(page, params.get(LABS_LIST_FIELDS.toDate) === "01.01.2025" ? 3 : 60));
  const cuts: Truncation[] = [];
  expect(await readers.listLabs({ onTruncated: (c) => cuts.push(c) })).toHaveLength(200);
  expect(cuts).toHaveLength(1);
  cuts.length = 0;
  expect(await readers.listLabs({ toDate: "01.01.2025", onTruncated: (c) => cuts.push(c) })).toHaveLength(15);
  expect(cuts).toEqual([]);
  expect(posts.at(-1)!.params.get(LABS_LIST_FIELDS.toDate)).toBe("01.01.2025");
});

test("a referrals pager that repeats the same rows is stuck, not cut", async () => {
  const { readers } = portal(({ page }) => referralsPage(page, 99, 1));
  expect((await collect(LISTS[3]!.read, readers)).cuts).toEqual([]);
});

describe("several searches", () => {
  const hospitalSelect = `${PAGER}LabsHistory1$ddlHospitalName`;
  const menu = `<select name="${hospitalSelect}"><option value="0">בחר</option><option value="1">בית חולים א</option><option value="2">בית חולים ב</option></select>`;
  const landing = form(menu);
  /** `first` is the day (counted back) each hospital's rows start at. */
  function hospitals(config: Array<{ pages: number; first: number }>) {
    return portal(({ page, params }) => {
      const { pages, first } = config[Number(params.get(hospitalSelect)) - 1]!;
      return form(menu + gridRows([first + page - 1], "gvTestListInDateRange") + (page < pages ? link(`${PAGER}LabsHistory1$gvTestListInDateRange$PagerLink-${page + 1}`) : ""));
    }, landing);
  }
  const read: Read = (r, onTruncated) => r.listRecords("hospital_labs", { onTruncated });

  test("one hospital cut, the other complete and much older: the cut one's date", async () => {
    const { readers } = hospitals([{ pages: 41, first: 0 }, { pages: 2, first: 3000 }]);
    expect((await collect(read, readers)).cuts).toEqual([{ oldestDateRead: daysBack(39) }]);
  });

  test("both cut: the newer of the two dates, said once", async () => {
    const { readers } = hospitals([{ pages: 41, first: 500 }, { pages: 41, first: 100 }]);
    expect((await collect(read, readers)).cuts).toEqual([{ oldestDateRead: daysBack(139) }]);
  });

  const fault = form("<span>תקלה זמנית. נסה שוב מאוחר יותר.</span>");
  const whole = (params: URLSearchParams) => [...params.values()].filter((v) => /^\d\d\.\d\d\.\d{4}$/.test(v)).join(" ") === "01.08.2008 01.06.2025";

  test("a range that faults on page 12 and fits in halves says nothing", async () => {
    const { readers } = portal(({ page, params }) => {
      if (!whole(params)) return medicinesPage(page, 2);
      return page === 12 ? fault : medicinesPage(page, 60);
    });
    const cuts: Truncation[] = [];
    await readers.listRecords("medicines_purchased", { toDate: "01.06.2025", onTruncated: (c) => cuts.push(c) });
    expect(cuts).toEqual([]);
  });

  test("halves that are cut are reported once", async () => {
    const { readers } = portal(({ page, params }) => (whole(params) ? fault : medicinesPage(page, 41)));
    const cuts: Truncation[] = [];
    await readers.listRecords("medicines_purchased", { toDate: "01.06.2025", onTruncated: (c) => cuts.push(c) });
    expect(cuts).toEqual([{ oldestDateRead: daysBack(119) }]);
  });
});

test("one medicine that started long ago does not say how far back a prescription list was read", async () => {
  const { readers } = portal(({ page }) => {
    const html = rxPage(page, 60).replace(/data-medicineStartDate="[^"]*"/g, 'data-medicineStartDate="15/06/2024;"');
    return page === 1 ? html.replace("15/06/2024", "01/01/2012") : html;
  });
  const cuts: Truncation[] = [];
  await readers.listPrescriptions({ onTruncated: (c) => cuts.push(c) });
  expect(cuts).toEqual([{ oldestDateRead: "01.01.2012" }]);
  const { advice } = truncationFields(cuts[0], "prescriptions");
  expect(advice).not.toContain("complete back to");
  expect(advice).not.toContain("(--to) 01.01.2012");
  expect(advice).toContain("01.01.2012 is only the oldest medicine start date seen");
  expect(advice).toContain("narrower date ranges (fromDate/toDate, --from/--to) that overlap");
});

describe("truncation helpers", () => {
  test("dates are read in both forms and compared across years", () => {
    expect(oldestDate(["01.01.2020", "31/12/2019;", undefined, "", "not a date"])).toBe("31.12.2019");
    expect(newestDate(["01/01/2020 08:00", "31.12.2019"])).toBe("01.01.2020");
    expect(oldestDate(["", "soon"])).toBeUndefined();
  });

  test("the fields a cut answer carries", () => {
    expect(truncationFields(undefined)).toEqual({});
    expect(truncationFields({ oldestDateRead: "05.03.2019" })).toMatchObject({ truncated: true, oldestDateRead: "05.03.2019" });
    expect(truncationFields({ oldestDateRead: "05.03.2019" }).advice).toContain("toDate (--to) 05.03.2019");
    expect(truncationFields({ oldestDateRead: "05.03.2019" }).advice).toContain("complete back to about 05.03.2019; older entries may be missing");
    expect(truncationFields({ oldestDateRead: "05.03.2019" }).advice).not.toContain("prescriptionNo");
    expect(truncationFields({ oldestDateRead: "05.03.2019" }, "prescriptions").advice).toContain("dropping repeated prescriptions by prescriptionNo");
    expect(truncationFields({}, "prescriptions").advice).toContain("dropping repeated prescriptions by prescriptionNo");
    const undated = truncationFields({});
    expect(undated).not.toHaveProperty("oldestDateRead");
    expect(undated.truncated).toBe(true);
    expect(undated.advice).not.toContain("for example");
  });
});
