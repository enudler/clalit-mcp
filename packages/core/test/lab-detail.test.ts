import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { ReauthenticationRequired } from "../src/errors.js";
import { parseLabDetailHtml, splitResult } from "../src/labs/detail.js";
import { assertPdfBytes, buildLabDocument, filenameFromContentDisposition } from "../src/labs/document.js";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const ref = { s: "opaqueS1", d: "20250315", ls: "opaqueLS1" };

describe("parseLabDetailHtml", () => {
  test("reads the live results grid: one analyte per row, the range from the bar, the flag from value and range", () => {
    const html = readFileSync(join(fixtures, "lab-detail.html"), "utf8");
    const detail = parseLabDetailHtml(html, ref);
    expect(detail.title).toBe("המטולוגיה");
    expect(detail.date).toBe("15.03.2025");
    expect(detail.time).toBe("08:15");
    expect(detail.testNumber).toBe("100000001");
    expect(detail.analytes.map((a) => a.name)).toEqual(["PT-INR", "PT %", "APTT-sec", "TOXOPLASMA IgG", "EPITHELIAL-SED"]);
    expect(detail.analytes[0]).toEqual({
      name: "PT-INR",
      result: "0.91",
      value: 0.91,
      turnaround: "1 ימי עבודה",
      compare: { labId: "opaqueLabId1", labName: "opaqueLabName1" },
      explanation: "שם הבדיקה בעברית: בדיקת קרישת דם INR\nהסבר כללי על הבדיקה, לדוגמה בלבד.",
    });
    expect(detail.analytes[1]).toMatchObject({ name: "PT %", result: "113 %", value: 113, units: "%", referenceRange: "85-150", rangeMin: 85, rangeMax: 150, turnaround: "1 ימי עבודה" });
    expect(detail.analytes[1]!.flag).toBeUndefined();
    expect(detail.analytes[2]).toMatchObject({ name: "APTT-sec", result: "35.8 Sec", value: 35.8, units: "Sec", referenceRange: "20.9-32.9", flag: "H" });
    expect(detail.analytes[3]).toMatchObject({ name: "TOXOPLASMA IgG", result: "0.52 Negative", value: 0.52, qualifier: "Negative" });
    expect(detail.analytes[3]!.units).toBeUndefined();
    expect(detail.analytes[4]).toEqual({ name: "EPITHELIAL-SED", result: "FEW", turnaround: "1 ימי עבודה" });
    // The bar's placeholders (8.99 / 9.99) and the explanation's close button are not analytes.
    expect(JSON.stringify(detail.analytes)).not.toContain("8.99");
    expect(JSON.stringify(detail.analytes)).not.toContain("סגירת הערות");
    expect(detail.notes).toEqual(["APTT-sec\nהדגימה המוליטית\nתוצאה לדוגמה בלבד"]);
    // The member's name and ID number in the header are not read.
    expect(JSON.stringify(detail)).not.toContain("פלונית");
    expect(JSON.stringify(detail)).not.toContain("000000000");
    expect(detail.hasDocument).toBe(true);
    expect(detail.documentEventTarget).toBe("ctl00$ctl00$cphLeftMenu$cphPageLeftMenu$ctl00$ctl00$ctl07");
  });

  test("reads a microbiology result from its own grid", () => {
    const html = readFileSync(join(fixtures, "lab-detail-micro.html"), "utf8");
    const detail = parseLabDetailHtml(html, { s: "opaqueS3", d: "20251011", ls: "opaqueLS3" });
    expect(detail.title).toBe("מיקרוביולוגיה");
    expect(detail.date).toBe("11.10.2025");
    expect(detail.analytes).toEqual([{ name: "Urine culture", result: "אין צמיחה", turnaround: "3 ימי עבודה" }]);
    expect(detail.documentEventTarget).toBe("ctl00$ctl00$cphLeftMenu$cphPageLeftMenu$ctl00$ctl00$ctl07");
  });

  test("still reads a plain name | result | units | range table", () => {
    const html = `<html><body><h1>ספירת דם</h1><table><tr><th>בדיקה</th><th>תוצאה</th></tr><tr><td>המוגלובין</td><td>14.2</td><td>g/dL</td><td>12.0-16.0</td><td></td></tr></table>
      <a id="ctl00_ctl00_cphBody_leftMenu_lnkDownloadPdf" href="javascript:__doPostBack('ctl00$ctl00$cphBody$leftMenu$lnkDownloadPdf','')">הורד PDF</a></body></html>`;
    const detail = parseLabDetailHtml(html, ref);
    expect(detail.title).toBe("ספירת דם");
    expect(detail.analytes).toEqual([{ name: "המוגלובין", result: "14.2", units: "g/dL", referenceRange: "12.0-16.0" }]);
    expect(detail.documentEventTarget).toBe("ctl00$ctl00$cphBody$leftMenu$lnkDownloadPdf");
  });

  test("splitResult", () => {
    expect(splitResult("113 %")).toEqual({ value: 113, units: "%" });
    expect(splitResult("10.6 Sec")).toEqual({ value: 10.6, units: "Sec" });
    expect(splitResult("0 /HPF")).toEqual({ value: 0, units: "/HPF" });
    expect(splitResult("0.52 Negative")).toEqual({ value: 0.52, qualifier: "Negative" });
    expect(splitResult("Negative")).toEqual({});
    expect(splitResult("<1")).toEqual({});
    expect(splitResult("1,023")).toEqual({});
  });
});

/** One analyte of a results grid made of one row. `undefined` leaves a limit's span out. All values invented. */
function gridRow(result: string, min?: string, max?: string, marked?: string) {
  const span = (cls: string, text?: string) => (text === undefined ? "" : `<span class="${cls}">${text}</span>`);
  const title = marked === undefined ? "" : `<span title="ערך: ${marked}"></span>`;
  const html = `<table><tr trtype="labData"><td class="LabTestNameCol"><span id="TestName">EXAMPLE</span></td>
    <td class="LabTestMeasureUnitCol"><span>${result}</span></td>
    <td class="LabTestGraphColumn">${span("LABTD_JSC_MIN_VAL_TITLE", min)}${span("LABTD_JSC_MAX_VAL_TITLE", max)}${title}</td></tr></table>`;
  return parseLabDetailHtml(html, ref).analytes[0]!;
}

describe("numbers are read only without guessing", () => {
  test("a comma beside numbers of 100 or more is thousands", () => {
    expect(gridRow("1,234", "100", "2,000")).toEqual({ name: "EXAMPLE", result: "1,234", value: 1234, referenceRange: "100-2000", rangeMin: 100, rangeMax: 2000 });
    expect(gridRow("2,500", "100", "2,000")).toMatchObject({ value: 2500, flag: "H" });
  });

  test("a decimal comma", () => {
    expect(gridRow("0,91", "0,5", "1,5")).toMatchObject({ value: 0.91, rangeMin: 0.5, rangeMax: 1.5 });
    expect(gridRow("0,91").value).toBe(0.91);
    expect(gridRow("0,91", "100", "200")).toMatchObject({ value: 0.91, flag: "L" });
  });

  test.each([
    ["1.005", "1.030", "1.005-1.03"],
    ["1,005", "1,030", "1,005-1,030"],
    [undefined, undefined, undefined],
  ])("an ambiguous number keeps its text and has no flag (range %s to %s)", (min, max, shown) => {
    const a = gridRow("1,023", min, max);
    expect(a.result).toBe("1,023");
    expect(a.value).toBeUndefined();
    expect(a.flag).toBeUndefined();
    expect(a.referenceRange).toBe(shown);
  });

  test("an ambiguous number with a small maximum", () => {
    const a = gridRow("1,234", undefined, "5");
    expect(a.value).toBeUndefined();
    expect(a.flag).toBeUndefined();
  });

  test("grouped thousands", () => {
    expect(gridRow("1,234.5").value).toBe(1234.5);
    expect(gridRow("1,234,567").value).toBe(1234567);
  });

  test.each(["1 234", "1.234,5", "1,23,456", "0-2 /HPF", "0 - 2", "1:160", "120/80", "1e5", "<1", ""])("splitResult reads no value from %j", (shown) => {
    expect(splitResult(shown)).toEqual({});
  });

  test.each(["/100 WBC", "/100WBC", "/1000", "/24h", "/24 hours"])("a unit written per count: 7 %s", (units) => {
    expect(splitResult(`7 ${units}`)).toEqual({ value: 7, units });
  });

  test.each(["1/160", "1/100", "7/100 WBC", "120 /80", "1 /160", "7 /24", "7 /100/2", "7 /100-200", "7 /100.5"])(
    "a slash that may be a ratio gives no value: %j",
    (shown) => {
      expect(splitResult(shown)).toEqual({});
    },
  );

  test("a result per count is still flagged", () => {
    expect(gridRow("7 /100 WBC", "0", "2")).toEqual({
      name: "EXAMPLE",
      result: "7 /100 WBC",
      value: 7,
      units: "/100 WBC",
      referenceRange: "0-2",
      rangeMin: 0,
      rangeMax: 2,
      flag: "H",
    });
  });

  test("an exponent in the units is not part of the number", () => {
    expect(splitResult("5.2 10^3/uL")).toEqual({ value: 5.2, units: "10^3/uL" });
  });
});

describe("reference ranges", () => {
  test("a maximum only", () => {
    const a = gridRow("7", "", "5");
    expect(a).toMatchObject({ flag: "H", rangeMax: 5, referenceRange: "≤5" });
    expect(a.rangeMin).toBeUndefined();
  });

  test("a minimum only", () => {
    const a = gridRow("2", "3");
    expect(a).toMatchObject({ flag: "L", rangeMin: 3, referenceRange: "≥3" });
    expect(a.rangeMax).toBeUndefined();
  });

  test("a value equal to the only limit is not flagged", () => {
    expect(gridRow("5", undefined, "5").flag).toBeUndefined();
    expect(gridRow("3", "3", "").flag).toBeUndefined();
  });

  test("no limits, no range", () => {
    for (const a of [gridRow("7", "", ""), gridRow("7")]) {
      expect(a.referenceRange).toBeUndefined();
      expect(a.flag).toBeUndefined();
    }
  });

  test.each([
    ["abc", "5", "abc-5"],
    ["9", "3", "9-3"],
    [undefined, "abc", "≤abc"],
    ["abc", undefined, "≥abc"],
  ])("a range that cannot be used is shown as it is (%s to %s)", (min, max, shown) => {
    const a = gridRow("7", min, max);
    expect(a.referenceRange).toBe(shown);
    expect(a.rangeMin).toBeUndefined();
    expect(a.rangeMax).toBeUndefined();
    expect(a.flag).toBeUndefined();
  });

  test("the bar's value counts only for an empty result cell", () => {
    expect(gridRow("<5", "1", "3", "5").flag).toBeUndefined();
    expect(gridRow("1,023", "1.005", "1.030", "1,023").flag).toBeUndefined();
    expect(gridRow("", "1", "3", "5").flag).toBe("H");
    expect(gridRow("", "100", "1,000", "1,500").flag).toBe("H");
  });
});

describe("failed and unrecognised pages", () => {
  const fault = "<span>תקלה זמנית. נסה שוב מאוחר יותר</span>";
  const error = (html: string) => {
    try {
      parseLabDetailHtml(html, ref);
    } catch (e) {
      return e;
    }
    throw new Error("parsed");
  };

  test("the portal's temporary fault, with and without a form", () => {
    for (const html of [`<html><body>${fault}</body></html>`, `<form><input type="hidden" name="__VIEWSTATE" value="v" />${fault}</form>`]) {
      expect(error(html)).toMatchObject({ code: "PORTAL_TEMPORARY_FAULT" });
    }
  });

  test("a sign-in page", () => {
    expect(error(readFileSync(join(fixtures, "login-page.html"), "utf8"))).toBeInstanceOf(ReauthenticationRequired);
  });

  test.each([
    ["an unknown page", "<html><body><p>Something else</p></body></html>"],
    ["an empty body", ""],
    ["an empty grid", `<table id="tblSingleTestResult"><tr><th>בדיקה</th><th>תוצאה</th></tr></table>`],
    ["a two-column table of page chrome", "<table><tr><td>Menu</td><td>Home</td></tr></table>"],
    ["chrome around a headed table", "<table><tr><td>Menu</td><td><table><tr><th>בדיקה</th><th>תוצאה</th></tr></table></td></tr></table>"],
    ["a remark-like element", `<div id="pageComment">hello</div>`],
  ])("%s is not an empty result", (_, html) => {
    expect(error(html)).toMatchObject({ code: "LAB_DETAIL_SHAPE" });
  });

  test("hidden fault text on a good page changes nothing", () => {
    const html = readFileSync(join(fixtures, "lab-detail.html"), "utf8");
    const hidden = html.replace("</body>", `<div style="display:none">${fault}</div></body>`);
    expect(hidden).not.toBe(html);
    expect(parseLabDetailHtml(hidden, ref)).toEqual(parseLabDetailHtml(html, ref));
  });
});

describe("lab document helpers", () => {
  test("accepts PDF magic and content-disposition", () => {
    const bytes = new Uint8Array(Buffer.from("%PDF-1.4 synthetic fixture"));
    assertPdfBytes(bytes);
    const doc = buildLabDocument(ref, bytes, "application/pdf", 'attachment; filename="lab.pdf"');
    expect(doc.filename).toBe("lab.pdf");
    expect(filenameFromContentDisposition(null, "fallback.pdf")).toBe("fallback.pdf");
  });

  test("rejects non-PDF", () => {
    expect(() => assertPdfBytes(new Uint8Array([1, 2, 3]))).toThrow();
  });
});
