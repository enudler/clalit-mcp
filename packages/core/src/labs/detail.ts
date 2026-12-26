import * as cheerio from "cheerio";
import { NOTHING_READ, ParseError } from "../errors.js";
import { assertNotFailedPage } from "../webforms.js";
import type { LabAnalyte, LabDetailRef, LabResultDetail } from "./types.js";

const DOWNLOAD_HINT = /download|הורד|pdf|שמור|מסמך|Print|btnDownload|lnkDownload/i;
/** The number a result cell starts with, separators and all. */
const LEADING_NUMBER = /^[-+]?\d[\d.,]*/;
/**
 * A unit written per count or per day ("/100 WBC", "/1000", "/24h"), and no further number after it.
 * It is one only with a space before the slash: "1/100" and "120/80" are not a value with a unit.
 */
const PER_COUNT_UNIT = /^\s+\/(10{2,}|24\s?(h|hr|hrs|hours?)(?![a-z]))(?!\s*[.,:'’/\-–]?\s*\d)/i;
const NAME_HEADING = /^(שם ה?בדיקה|בדיקה|test( name)?)$/i;
const RESULT_HEADING = /^(תוצאה|result)$/i;

/**
 * Parse LabTestDetails.aspx HTML into structured analytes + document affordance.
 *
 * The live page (2026-10, read from redacted captures of six results) has two layouts:
 *
 * - **Numeric / qualitative results** — `table#tblSingleTestResult`, one `tr[trtype="labData"]` per
 *   analyte: `td.LabTestNameCol span#TestName` (name), `td.LabTestMeasureUnitCol span` (the result as
 *   shown: `113 %`, `10.6 Sec`, `0.91`, `Negative`, `0.52 Negative`, `FEW`), `td.LabTestGraphColumn`
 *   (empty when the test has no reference range; otherwise a bar whose `span.LABTD_JSC_MIN_VAL_TITLE`
 *   and `span.LABTD_JSC_MAX_VAL_TITLE` hold the range and whose `span[title^="ערך:"]` holds the value —
 *   the page's own script positions the marker and shows the out-of-range warning, so the flag is
 *   computed here from value and range, as that script does; a range may have one side only, and a number
 *   that cannot be read without guessing gets no flag), `td.LabSlaCol` (turnaround, "N ימי
 *   עבודה") and `td.LabTestMoreInfoCol` (the "הערות והסבר" toggle and a `LabTestCompare.aspx` link
 *   with opaque `labId`/`labName`). The row after each, `tr.MoreInfoTR`, holds Clalit's explanation of
 *   the test in `.LabTestCommentDiv`. A `table.LabTestNotes` after the grid carries the lab's remarks
 *   on particular tests. Nothing in a row is a value's third copy: the old column heuristic read the
 *   bar's numbers as rows of their own and the explanation's close button as units.
 * - **Microbiology** — `#gvMicroProcesses table`: `td.LabDetailsMicroProcessName`,
 *   `td.LabDetailsMicroProcessResult` (result, then turnaround), `.MicroTestMoreInfoCol`; an organism
 *   heading in `.LabDetailsMicroKotOrganism h3` and a `#gvMicroTreatments` grid when there is one.
 *
 * The header (`.UserDetails`) names the member and their ID number; neither is read. Only the
 * sample's date-time is taken from it.
 *
 * A page with no results, organism or lab remarks throws: sign-in, the portal's temporary fault, or
 * `LAB_DETAIL_SHAPE`.
 */
export function parseLabDetailHtml(html: string, ref: LabDetailRef): LabResultDetail {
  if (!ref.s || !ref.d || !ref.ls) throw new ParseError("INVALID_REF");

  const $ = cheerio.load(html);
  const clean = (text: string): string => text.replace(/\s+/g, " ").trim();
  /** Text with the element's <br>s kept as line breaks (an explanation, a remark). */
  const lines = (el: ReturnType<cheerio.CheerioAPI>): string => {
    const copy = el.clone();
    copy.find("br").replaceWith("\n");
    return copy.text().replace(/[ \t\r]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
  };

  const section = clean($("[id$='lblLabSection']").first().text()).replace(/\s*\|\s*$/, "");
  const microTitle = clean($("[id$='dtrmResults_sectionTitle']").first().text());
  const title =
    section ||
    microTitle ||
    clean($("h1, h2, .page-title, #ctl00_ctl00_cphBody_bodyContent_lblTitle").first().text()) ||
    clean($("title").text()) ||
    "Lab result";

  // "HH:MM dd.MM.yyyy" in the sample block; the member's name and ID in the same block are left alone.
  const header = clean($(".UserDetails").text());
  const when = /(\d{2}:\d{2})\s+(\d{2}\.\d{2}\.\d{4})/.exec(header) ?? /(\d{2}\.\d{2}\.\d{4})/.exec(header);
  const dateText = when ? (when[2] ?? when[1]) : clean($("[id*='lblDate'], .lab-date").first().text()) || undefined;
  const timeText = when && when[2] ? when[1] : undefined;
  const testNumber = /(\d{6,})/.exec(clean($("[id$='lblPageSubtitle']").first().text()))?.[1];

  const analytes: LabAnalyte[] = [];
  const notes: string[] = [];

  // Layout 1: the results grid.
  $("tr[trtype='labData'], tr[trType='labData']").each((_, tr) => {
    const row = $(tr);
    const name = clean(row.find("#TestName, .LabTestNameCol").first().text());
    const shown = clean(row.find(".LabTestMeasureUnitCol").first().text());
    if (!name) return;
    const graph = row.find(".LabTestGraphColumn").first();
    const minText = clean(graph.find(".LABTD_JSC_MIN_VAL_TITLE").first().text());
    const maxText = clean(graph.find(".LABTD_JSC_MAX_VAL_TITLE").first().text());
    // The bar's own copy of the value counts only when the result cell is empty: a result that is there
    // but cannot be read ("<5", "1,023") must not get a flag from elsewhere.
    const marked = shown ? "" : clean(graph.find("span[title^='ערך:']").first().attr("title")?.replace(/^ערך:/, "") ?? "");
    const thousands = commasAreThousands([LEADING_NUMBER.exec(shown)?.[0] ?? marked, minText, maxText]);
    const analyte: LabAnalyte = { name, result: shown, ...splitResult(shown, thousands) };

    const min = readNumber(minText, thousands);
    const max = readNumber(maxText, thousands);
    const unread = (minText !== "" && min === undefined) || (maxText !== "" && max === undefined);
    if (unread || (min !== undefined && max !== undefined && min > max)) {
      analyte.referenceRange = showRange(minText, maxText);
    } else if (min !== undefined || max !== undefined) {
      analyte.referenceRange = showRange(min === undefined ? "" : String(min), max === undefined ? "" : String(max));
      if (min !== undefined) analyte.rangeMin = min;
      if (max !== undefined) analyte.rangeMax = max;
      const value = analyte.value ?? readNumber(marked, thousands);
      if (value !== undefined) {
        if (min !== undefined && value < min) analyte.flag = "L";
        else if (max !== undefined && value > max) analyte.flag = "H";
      }
    }

    const sla = clean(row.find(".LabSlaCol").first().text());
    if (sla) analyte.turnaround = sla;

    const compare = row.find("a[href*='LabTestCompare.aspx']").first().attr("href");
    if (compare) {
      try {
        const u = new URL(compare, "https://e-services.clalit.co.il");
        const labId = u.searchParams.get("labId");
        const labName = u.searchParams.get("labName");
        if (labId && labName) analyte.compare = { labId, labName };
      } catch {
        /* a link that is not a URL carries nothing */
      }
    }

    const more = row.next("tr.MoreInfoTR");
    const explanation = lines(more.find(".LabTestCommentDiv p").first());
    if (explanation) analyte.explanation = explanation;

    analytes.push(analyte);
  });

  // Layout 2: microbiology.
  if (analytes.length === 0) {
    $("#gvMicroProcesses tr").each((_, tr) => {
      const row = $(tr);
      if (row.find("th").length) return;
      const name = clean(row.find(".LabDetailsMicroProcessName").first().text());
      const cells = row.find(".LabDetailsMicroProcessResult").toArray().map((td) => clean($(td).text()));
      if (!name) return;
      const analyte: LabAnalyte = { name, result: cells[0] ?? "" };
      if (cells[1]) analyte.turnaround = cells[1];
      const more = clean(row.find(".MicroTestMoreInfoCol").first().text());
      if (more) analyte.explanation = more;
      analytes.push(analyte);
    });
    const organism = clean($(".LabDetailsMicroKotOrganism").first().text());
    if (organism) notes.push(organism);
    $("#gvMicroTreatments tr").each((_, tr) => {
      const row = $(tr);
      if (row.find("th").length) return;
      const cells = row.find("td").toArray().map((td) => clean($(td).text())).filter(Boolean);
      if (cells.length >= 2) analytes.push({ name: cells[0]!, result: cells.slice(1).join(" · ") });
    });
  }

  // Layout 0: the shape the first fixture guessed (plain name | result | units | range | flag table),
  // kept so an older or simpler page still yields something.
  // Only a table headed by a test name and a result: any other two-column table is page chrome.
  if (analytes.length === 0) {
    for (const table of $("table").toArray()) {
      // A table's own rows and headings, not those of tables nested in it.
      const own = (selector: string) => $(table).find(selector).toArray().filter((el) => $(el).closest("table").is(table));
      const headings = own("th").map((th) => clean($(th).text()));
      if (!headings.some((h) => NAME_HEADING.test(h)) || !headings.some((h) => RESULT_HEADING.test(h))) continue;
      for (const tr of own("tr")) {
        if ($(tr).find("th").length) continue;
        const cells = $(tr).find("td").toArray().map((td) => clean($(td).text()));
        const [name, result, units, referenceRange, flag] = cells;
        if (cells.length < 2 || !name || !result || /^(שם|בדיקה|name|test)$/i.test(name)) continue;
        analytes.push({
          name,
          result,
          ...(units ? { units } : {}),
          ...(referenceRange ? { referenceRange } : {}),
          ...(flag ? { flag } : {}),
        });
      }
    }
  }

  // No results at all: a failed page, or one this parser does not know, is not an empty result.
  if (analytes.length === 0) {
    assertNotFailedPage(html);
    const organism = clean($(".LabDetailsMicroKotOrganism").first().text());
    const remarks = $("table.LabTestNotes").toArray().some((table) => $(table).find("tr").toArray().slice(1).some((tr) => clean($(tr).text())));
    if (!organism && !remarks) {
      throw new ParseError("LAB_DETAIL_SHAPE", `The lab result page was not recognised. ${NOTHING_READ}`);
    }
  }

  // The lab's own remarks on particular tests ("הערות המעבדה": test name, then lines).
  $("table.LabTestNotes").each((_, table) => {
    const rows = $(table).find("tr").toArray().map((tr) => lines($(tr))).filter(Boolean);
    // The first row is the heading; each later row is "<test name> <remark lines>".
    for (const text of rows.slice(1)) notes.push(text);
  });
  $("[id*='Remark'], [id*='Comment'], .lab-notes, .remarks").each((_, el) => {
    if ($(el).closest(".MoreInfoTR").length || $(el).closest("tr[trtype='labData']").length) return;
    const text = clean($(el).text());
    if (text && !notes.includes(text)) notes.push(text);
  });

  const documentEventTarget = documentControlIn($);

  return {
    ref,
    title,
    ...(dateText ? { date: dateText } : {}),
    ...(timeText ? { time: timeText } : {}),
    ...(testNumber ? { testNumber } : {}),
    analytes,
    notes,
    hasDocument: Boolean(documentEventTarget),
    ...(documentEventTarget ? { documentEventTarget } : {}),
  };
}

/**
 * The result cell as shown, split: a leading number becomes `value` and the rest `units`
 * ("113 %", "10.6 Sec", "0 /HPF", "7 /100 WBC") or, when the rest is a word like Negative, a `qualifier`
 * ("0.52 Negative"). Text alone ("Negative", "FEW") stays as the result only, and so does anything
 * that is not one whole number ("0-2 /HPF", "1:160", "1 234"). `thousands` says whether an
 * ambiguous "1,234" is known from its row to mean 1234; without it there is no value.
 */
export function splitResult(shown: string, thousands = false): Pick<LabAnalyte, "value" | "units" | "qualifier"> {
  const run = LEADING_NUMBER.exec(shown)?.[0];
  if (!run) return {};
  const value = readNumber(run, thousands);
  if (value === undefined) return {};
  const after = shown.slice(run.length);
  const rest = after.trim();
  if (!rest) return { value };
  if (PER_COUNT_UNIT.test(after)) return { value, units: rest };
  // The number goes on: a space-grouped thousand, a range, ratio or fraction, or an exponent.
  if (/^\d{3}(?![\d^])/.test(rest) || /^[.,:'’/\-–]\s*\d/.test(rest) || /^[eE][-+]?\d/.test(rest)) return {};
  if (/^(negative|positive|normal|abnormal|reactive|non-?reactive|borderline|equivocal|trace|שלילי|חיובי|תקין)$/i.test(rest)) {
    return { value, qualifier: rest };
  }
  return { value, units: rest };
}

type NumberForm = "plain" | "grouped" | "ambiguous" | "decimal-comma";

/** What a whole token is, and what it reads as; an ambiguous "1,234" is given as thousands. */
function classifyNumber(text: string): { form: NumberForm; value: number } | undefined {
  const t = text.trim();
  const as = (form: NumberForm, digits: string) => ({ form, value: Number(digits) });
  if (/^[-+]?\d+(\.\d+)?$/.test(t)) return as("plain", t);
  const ungrouped = t.replace(/,/g, "");
  if (/^[-+]?[1-9]\d{0,2}((,\d{3})+\.\d+|(,\d{3}){2,})$/.test(t)) return as("grouped", ungrouped);
  if (/^[-+]?[1-9]\d{0,2},\d{3}$/.test(t)) return as("ambiguous", ungrouped);
  if (/^[-+]?\d+,\d+$/.test(t)) return as("decimal-comma", t.replace(",", "."));
  return undefined;
}

/** A whole token as a number, or nothing when it cannot be read without guessing. */
function readNumber(text: string, thousands: boolean): number | undefined {
  const n = classifyNumber(text);
  if (!n || (n.form === "ambiguous" && !thousands)) return undefined;
  return n.value;
}

/**
 * Whether a row's "1,234" means thousands: its result and limits must show numbers of 100 or more
 * and no decimal comma. Urine specific gravity can be written "1,023", so it is never assumed.
 */
function commasAreThousands(row: string[]): boolean {
  const numbers = row.map(classifyNumber).filter((n) => n !== undefined);
  return (
    numbers.some((n) => (n.form === "plain" || n.form === "grouped") && Math.abs(n.value) >= 100) &&
    !numbers.some((n) => n.form === "decimal-comma")
  );
}

/** "min-max", or "≤max" / "≥min" when the range has one side. */
function showRange(min: string, max: string): string {
  if (min && max) return `${min}-${max}`;
  return max ? `≤${max}` : `≥${min}`;
}

/** The postback control that downloads the result's document, when the page offers one. */
export function findDocumentControl(html: string): string | undefined {
  return documentControlIn(cheerio.load(html));
}

function documentControlIn($: cheerio.CheerioAPI): string | undefined {
  let target: string | undefined;
  // The live page: a left-menu link "לשמור את התוצאות כ־PDF" that posts back (onclick Export('pdf')).
  $("a[onclick*=\"Export('pdf')\"], a[onclick*='Export(&#39;pdf&#39;)']").each((_, el) => {
    const post = /__doPostBack\(\s*['"]([^'"]+)['"]/.exec($(el).attr("href") ?? "");
    if (post?.[1]) {
      target = post[1];
      return false;
    }
  });
  if (target) return target;
  $("a[href*='__doPostBack'], a[id], input[type='submit'], input[type='button'], button").each((_, el) => {
    const id = $(el).attr("id") ?? "";
    const name = $(el).attr("name") ?? "";
    const text = $(el).text() + ($(el).attr("value") ?? "") + id + name;
    const href = $(el).attr("href") ?? "";
    if (!DOWNLOAD_HINT.test(text) && !DOWNLOAD_HINT.test(href)) return;
    const post = /__doPostBack\(\s*['"]([^'"]+)['"]/.exec(href);
    if (post?.[1]) {
      target = post[1];
      return false;
    }
    if (name) {
      target = name;
      return false;
    }
    if (id) {
      target = id.replace(/_/g, "$"); // ASP.NET id → uniqueID often replaces _ with $
      return false;
    }
  });
  return target;
}
