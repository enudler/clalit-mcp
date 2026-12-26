import { describe, expect, test } from "vitest";
import { parseDocumentsListHtml } from "../src/documents/index.js";
import { parseLabsListHtml } from "../src/labs/list.js";
import { checkList, hasPageLink, listError, saysNoResults, type ListRule } from "../src/list-check.js";
import { parsePrescriptionsListHtml } from "../src/prescriptions/list.js";
import { parseApiJson, parseAppointmentsHtml, parseRecommendationsHtml } from "../src/records/pages.js";
import { parseRecordGridHtml, parseReferralsHtml } from "../src/records/parse.js";

// Every page here is made up.

describe("checkList", () => {
  test("outcomes", () => {
    expect(checkList({ rows: 1, unread: [] })).toBe("rows");
    expect(checkList({ rows: 0, unread: [], confirmed: true })).toBe("confirmed-empty");
    expect(checkList({ rows: 0, unread: [] })).toBe("unconfirmed-empty");
    expect(() => checkList({ rows: 0, unread: [], page: 2 })).toThrow("LIST_PAGE_EMPTY: page 2 had no rows.");
    expect(() => checkList({ rows: 0, dataRows: 5, headingsMissing: true, unread: [] })).toThrow("LIST_HEADINGS_MISSING: the grid has 5 data rows and no headings.");
  });

  test.each<[ListRule, string]>([
    [{ code: "LIST_ROWS_WITHOUT_CLASS", count: 3, of: 5 }, "3 of 5 data rows do not have the known row class"],
    [{ code: "LIST_OTHER_TABLE", count: 4 }, "another grid with 4 data rows was not read"],
    [{ code: "LIST_ACTION_UNREADABLE", count: 1, of: 5 }, "1 of 5 data rows has a document action that cannot be read"],
    [{ code: "LIST_NO_ACTION", count: 5 }, "none of 5 data rows has a document action"],
    [{ code: "LIST_UNREAD_ROWS", count: 2, of: 5, kind: "lab row" }, "2 of 5 entries could not be read (lab row)"],
    [{ code: "LIST_NO_HOSPITAL_MENU" }, "the answer to a hospital search has no hospital menu"],
    [{ code: "LIST_PART_MISSING", part: "visits section" }, "the visits section was not found"],
    [{ code: "LIST_UNREAD_ROWS", count: 1, of: 2, kind: "pharmacy visit" }, "1 of 2 entries could not be read (pharmacy visit)"],
    [{ code: "LIST_API_SHAPE", problem: "items", count: 2, of: 5 }, "2 of 5 items give no row"],
  ])("$code says its rule", (rule, text) => {
    const error = listError(rule);
    expect(error.code).toBe(rule.code);
    expect(error.message.startsWith(`${rule.code}: `)).toBe(true);
    expect(error.message).toContain(text);
    expect(error.message).toContain("does not mean there are no records");
  });

  test("no page text reaches a message", () => {
    const html = `<table class="ClalitGridTable"><tr><th>MARKHEAD</th><th>b</th></tr><tr class="NewRow"><td>MARKCELL</td><td><a href="/MARKURL">x</a></td></tr></table>`;
    for (const run of [
      () => parseRecordGridHtml(html, "recommendations"),
      () => parseApiJson('{"Status":"Error MARKSTATUS"}', "vaccinations"),
    ]) {
      expect(run).toThrow(expect.objectContaining({ message: expect.not.stringContaining("MARK") }));
    }
  });
});

test.each<[string, string | number]>([
  ["[]", 0],
  ['{"Results":"[]","Status":"Success"}', 0],
  ["null", 0],
  ['{"Results":null}', 0],
  ['{"Status":"Success"}', 0],
  ['{"Status":10206}', 1],
  ['{"Results":"[]","Status":"Error"}', "LIST_API_SHAPE"],
  ['{"Status":"Error"}', "LIST_API_SHAPE"],
  ['{"Results":"[]","Status":"Other"}', "LIST_API_SHAPE"],
  ["{}", "LIST_API_SHAPE"],
  ['{"Results":"not a list"}', "LIST_API_SHAPE"],
  ['[{"a":"1"},{}]', "LIST_API_SHAPE"],
])("JSON answer %s", (body, expected) => {
  if (typeof expected === "number") expect(parseApiJson(body, "blood_type")).toHaveLength(expected);
  else expect(() => parseApiJson(body, "blood_type")).toThrow(expect.objectContaining({ code: expected }));
});

describe("what counts as unread", () => {
  const table = (body: string) => `<table class="ClalitGridTable" id="x_gvDiagnosis gvTestListInDateRange"><tr><th>א</th><th>ב</th><th>פעולות</th></tr>${body}</table>`;
  const ignored = [
    '<tr style="display:none"><td>x</td><td>y</td></tr>',
    '<tr style="visibility: hidden"><td>x</td><td>y</td></tr>',
    '<tr class="DisplayNone"><td>x</td><td>y</td></tr>',
    "<tr hidden><td>x</td><td>y</td></tr>",
    '<tbody class="NoDisplay"><tr><td>x</td><td>y</td></tr></tbody>',
    "<tfoot><tr><td>x</td><td>y</td></tr></tfoot>",
    '<tr class="GridPager"><td>x</td><td>y</td></tr>',
    '<tr><td class="gridFooter">x</td><td>y</td></tr>',
    `<tr><td><a href="javascript:__doPostBack('a$gridPager','2')">2</a></td><td>y</td></tr>`,
    "<tr><td></td><td>&nbsp;</td><td>x</td></tr>",
    '<tr><td colspan="3">nothing to show</td></tr>',
    "<tr><td>nothing to show</td></tr>",
  ];

  test.each(ignored)("%s is not data", (row) => {
    expect(parseRecordGridHtml(table(row), "diagnoses")).toEqual([]);
    expect(parseDocumentsListHtml(table(row), "form17")).toEqual([]);
    // The lab parser reads any row with a date and a name, as before; none of these may be an error.
    expect(() => parseLabsListHtml(table(row))).not.toThrow();
  });

  test("the same row, visible and filled, is", () => {
    const row = "<tr><td>x</td><td>y</td></tr>";
    expect(() => parseRecordGridHtml(table(row), "diagnoses")).toThrow("1 of 1 data rows do not have the known row class");
    expect(parseDocumentsListHtml(table(row), "form17")).toEqual([{ source: "form17", details: ["x", "y"], noDocument: true }]);
  });

  test("a cell without a heading is kept in the fields", () => {
    const rows = parseRecordGridHtml(table('<tr class="ClalitGridRow"><td>x</td><td>y</td><td></td><td>extra</td></tr>'), "diagnoses");
    expect(rows[0]!.fields["עמודה 4"]).toBe("extra");
  });

  test("another grid is never read in place of the source's own", () => {
    const other = '<table class="ClalitGridTable"><tr><th>א</th></tr><tr class="ClalitGridRow"><td>x</td></tr></table>';
    expect(() => parseRecordGridHtml(other, "diagnoses")).toThrow(expect.objectContaining({ code: "LIST_OTHER_TABLE" }));
  });
});

test("hasPageLink: a visible link to a further page only", () => {
  for (const link of [
    '<a id="x_PagerLink-2">2</a>',
    `<a href="javascript:__doPostBack('g','Page$2')">2</a>`,
    `<a href="javascript:__doPostBack('a$gridPager','2')">2</a>`,
    '<a class="PagerNumberLink">2</a>',
    '<a href="x.aspx?page=2">2</a>',
  ]) {
    expect(hasPageLink(link)).toBe(true);
    expect(hasPageLink(`<div style="display:none">${link}</div>`)).toBe(false);
  }
  expect(hasPageLink('<a id="x_PagerLink-1">1</a><a href="x.aspx?page=1">1</a>')).toBe(false);
});

describe("a prescription medicine drawn as two sibling nodes", () => {
  const id = (i: number) => `x_rptPatientPrescriptions_ctl01_rptMedicine_ctl0${i}`;
  const medicine = (i: number, idAttribute = "data-medicineid") =>
    `<a id="${id(i)}_ButtonView" data-prescription="rx1" ${idAttribute}="med${i}" data-medicineformname="TAB" data-medicinestartdate="01/01/2025;">v</a><div id="${id(i)}_pnlMedicalDetails">EXAMPLE</div>`;

  test("is read from either node", () => {
    const [item] = parsePrescriptionsListHtml(medicine(1) + medicine(2) + medicine(3));
    expect(item!.medicines.map((m) => m.medicineId)).toEqual(["med1", "med2", "med3"]);
  });

  test("is unread only when neither node is read", () => {
    expect(() => parsePrescriptionsListHtml(medicine(1) + medicine(2, "data-other") + medicine(3))).toThrow(
      "LIST_UNREAD_ROWS: 1 of 3 entries could not be read (prescription medicine)",
    );
  });
});

describe("the portal's nothing-found mark", () => {
  const mark = (text = "לא נמצאו נתונים להצגה.", attributes = "") =>
    `<div class="NoResultsWrapper MobileNoResultsWrapper" ${attributes}><span id="x_NoResultsFound1_lblMessage">${text}</span></div>`;
  const lists: Array<[string, (html: string, onOutcome: (o: string) => void) => unknown[]]> = [
    ["record grid", (html, onOutcome) => parseRecordGridHtml(html, "diagnoses", { onOutcome })],
    ["document list", (html, onOutcome) => parseDocumentsListHtml(html, "form17", { onOutcome })],
    ["referrals list", (html, onOutcome) => parseReferralsHtml(html, { onOutcome })],
    ["appointments list", (html, onOutcome) => parseAppointmentsHtml(html, { onOutcome })],
    ["recommendations list", (html, onOutcome) => parseRecommendationsHtml(html, { onOutcome })],
  ];

  test.each(lists)("confirms an empty %s", (_, parse) => {
    let outcome = "";
    expect(parse(mark(), (o) => (outcome = o))).toEqual([]);
    expect(outcome).toBe("confirmed-empty");
  });

  test("does not confirm when hidden or saying something else", () => {
    const hidden = [mark(undefined, 'style="display:none"'), `<div class="DisplayNone">${mark()}</div>`];
    for (const html of [...hidden, mark("אירעה שגיאה")]) expect(saysNoResults(html)).toBe(false);
  });

  test("loses to rows and to anything unread", () => {
    const row = (cls: string) => `<table class="ClalitGridTable" id="x_gvDiagnosis"><tr><th>א</th><th>ב</th></tr><tr class="${cls}"><td>x</td><td>y</td></tr></table>`;
    let outcome = "";
    parseRecordGridHtml(row("ClalitGridRow") + mark(), "diagnoses", { onOutcome: (o) => (outcome = o) });
    expect(outcome).toBe("rows");
    expect(() => parseRecordGridHtml(row("NewRow") + mark(), "diagnoses")).toThrow("LIST_ROWS_WITHOUT_CLASS");
  });
});

describe("a document grid whose headings are td", () => {
  const head = "<tr><td>תאריך</td><td>רופא</td><td>פעולות</td></tr>";
  const row = `<tr class="ClalitGridRow"><td>01.02.2026</td><td>EXAMPLE</td><td><a data-actionurl="/OnlineWeb/api/SummaryLetterPdf/DoesPdfExists/2/1?docId=1">v</a></td></tr>`;

  test.each([head + row, head])("never lists the heading row as a document", (body) => {
    expect(() => parseDocumentsListHtml(`<table class="ClalitGridTable">${body}</table>`, "form17")).toThrow(
      expect.objectContaining({ code: "LIST_HEADINGS_MISSING" }),
    );
  });
});

test("a button inside a referral's own services table does not fail the list", () => {
  const html = `<div class="dataHead"><span class="medicalReferralheaderData">EXAMPLE</span></div>
    <table class="ClalitGridTable"><tr><th>שירות</th><th>טופס 17</th></tr><tr class="ClalitGridRow"><td>EXAMPLE</td><td><a data-actionurl="/OnlineWeb/api/Example/1">v</a></td></tr></table>`;
  expect(parseReferralsHtml(html)).toMatchObject([{ items: [{ שירות: "EXAMPLE" }] }]);
});
