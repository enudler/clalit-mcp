import { describe, expect, test } from "vitest";
import { parseDocumentsListHtml } from "../src/documents/index.js";
import { parseLabsListHtml } from "../src/labs/list.js";
import { checkList, hasPageLink, listError, type ListRule } from "../src/list-check.js";
import { parseApiJson } from "../src/records/pages.js";
import { parseRecordGridHtml } from "../src/records/parse.js";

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
