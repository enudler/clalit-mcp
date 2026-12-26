import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { DOCUMENT_SOURCE_IDS, documentSource } from "../src/documents/index.js";
import { ALL_RECORD_SOURCES, RECORD_SOURCE_IDS, recordSource } from "../src/records/index.js";
import { ClalitReaders } from "../src/readers.js";
import type { ClalitTransport } from "../src/transport.js";

// Every page here is made up.
const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixture = (name: string) => readFileSync(join(fixtures, name), "utf8");

type Family = "grid" | "prescriptions" | "referrals" | "appointments" | "recommendations" | "json";

interface Source {
  name: string;
  family: Family;
  /** For grids: whether a row without the known class is an error, or still read. */
  strictRows?: boolean;
  /** Headings are required (record and lab grids, not documents). */
  needsHeadings?: boolean;
  paged: boolean;
  select?: string;
  list: (r: ClalitReaders, options: Options) => Promise<unknown[]>;
}

interface Options {
  onUnconfirmedEmpty: () => void;
  onTruncated: (cut: { morePages?: true }) => void;
  onFailedHospitals: (failed: Array<{ value: string; rule?: string }>) => void;
}

const family = (id: string): Family => {
  const kind = recordSource(id)!.kind;
  return kind === "api" ? "json" : kind === "referrals" || kind === "appointments" || kind === "recommendations" ? kind : "grid";
};

const SOURCES: Source[] = [
  { name: "labs", family: "grid", needsHeadings: true, paged: true, list: (r, o) => r.listLabs(o) },
  {
    name: "prescriptions",
    family: "prescriptions",
    paged: true,
    // No option for an unconfirmed empty list: an unmarked one is an error.
    list: (r, o) => r.listPrescriptions(o),
  },
  { name: "lab-orders", family: "grid", needsHeadings: true, paged: false, list: (r, o) => r.listLabOrders(o) },
  ...DOCUMENT_SOURCE_IDS.map((id): Source => {
    const select = documentSource(id)!.search?.fanOutSelect;
    return { name: id, family: "grid", paged: false, ...(select ? { select } : {}), list: (r, o) => r.listDocuments(id, o) };
  }),
  ...RECORD_SOURCE_IDS.map((id): Source => {
    const source = recordSource(id)!;
    const select = source.search?.fanOutSelect;
    return {
      name: id,
      family: family(id),
      strictRows: true,
      needsHeadings: true,
      paged: source.kind === "referrals" || Boolean(source.pagerLinkPrefix),
      ...(select ? { select } : {}),
      list: (r, o) => r.listRecords(id, o),
    };
  }),
];

test("every list source is in the table", () => {
  expect(SOURCES).toHaveLength(3 + DOCUMENT_SOURCE_IDS.length + ALL_RECORD_SOURCES.length);
  expect(SOURCES.filter((s) => s.paged).map((s) => s.name).sort()).toEqual(["hospital_labs", "labs", "medicines_purchased", "prescriptions", "referrals"]);
});

// ---- made-up pages ----

/** One made-up grid stands for every grid source, so its id names all their grids. */
const GRID_IDS = [...ALL_RECORD_SOURCES.flatMap((s) => s.gridId ?? []), "gvTestListInDateRange", "gvLabOrdersList"].join(" ");

interface Grid {
  classes?: string[];
  headings?: string[];
  /** Which headings are `td` instead of `th`. */
  asCells?: number[];
}

function grid({ classes = ["ClalitGridRow", "ClalitGridAltRow"], headings = ["תאריך", "שם", ""], asCells = [] }: Grid = {}): string {
  const head = headings.map((h, i) => (asCells.includes(i) ? `<td>${h}</td>` : `<th>${h}</th>`)).join("");
  const rows = classes
    .map(
      (cls, i) =>
        `<tr class="${cls}"><td>0${i + 1}.02.2026</td><td>EXAMPLE ${i}</td><td class="ClalitGridActions"><a href="/OnlineWeb/Services/Labs/LabTestDetails.aspx?s=s${i}&amp;d=d&amp;ls=l" data-actionurl="/OnlineWeb/api/SummaryLetterPdf/DoesPdfExists/2/1?docId=${i + 1}">v</a></td></tr>`,
    )
    .join("");
  return `<table class="ClalitGridTable" id="${GRID_IDS}"><tr>${head}</tr>${rows}</table>`;
}

const medicine = (i: number, idAttribute = "data-medicineId") =>
  `<div id="x${i}_pnlMedicalDetails" data-prescription="rx${i}" ${idAttribute}="med${i}" data-medicineFormName="TAB" data-medicineStartDate="01/01/2025;"></div>`;
const referral = (i: number, cls = "dataHead") =>
  `<div class="${cls}"><span class="medicalReferralheaderData">0${i}.02.2026</span><a data-actionurl="/OnlineWeb/api/MedicalReferral/DoesPdfExists/${i}">v</a></div>`;
const visit = (i: number, name = "PopUpVisit", extra = "") =>
  `<div onclick="${name}('EXAMPLE','a','b','c','EXAMPLE ${i}','0${i}.11.2026','11:20'${extra});"></div>`;
const measure = (i: number, title = "ShowMeasure") =>
  `<h2 aria-controls="p${i}"><span id="x${i}_${title}">EXAMPLE ${i}</span></h2><div id="p${i}">EXAMPLE</div>`;

const GOOD: Record<Family, string> = {
  grid: grid(),
  prescriptions: medicine(1) + medicine(2),
  referrals: referral(1) + referral(2),
  appointments: visit(1) + visit(2),
  recommendations: measure(1) + measure(2),
  json: '[{"a":"1"},{"a":"2"}]',
};

/** A page framed as the portal frames it. */
function framed(content: string, select?: string, hospitals = ["1"]): string {
  const dropdown = select
    ? `<select name="${select}"><option value="0">בחר</option>${hospitals.map((v) => `<option value="${v}">בית חולים ${v}</option>`).join("")}</select>`
    : "";
  return `<html><body><form><input type="hidden" name="__VIEWSTATE" value="vs"/>${dropdown}${content}</form></body></html>`;
}

async function outcome(source: Source, readers: ClalitReaders) {
  const seen = { unconfirmed: false, morePages: false, failed: [] as Array<{ value: string; rule?: string }> };
  try {
    const rows = await source.list(readers, {
      onUnconfirmedEmpty: () => (seen.unconfirmed = true),
      onTruncated: (c) => (seen.morePages ||= Boolean(c.morePages)),
      onFailedHospitals: (f) => seen.failed.push(...f),
    });
    return { ...seen, rows: rows.length, error: undefined as string | undefined };
  } catch (e) {
    return { ...seen, rows: 0, error: (e as { code?: string }).code ?? "ERROR" };
  }
}

function portal(answer: (request: { post: boolean; hospital: string }) => string, select?: string) {
  return new ClalitReaders({
    assertNotIdleExpired(): void {},
    async request(_url: string | URL, init?: RequestInit): Promise<Response> {
      const hospital = (select && new URLSearchParams(String(init?.body ?? "")).get(select)) || "";
      return new Response(answer({ post: init?.method === "POST", hospital }), { headers: { "content-type": "text/html" } });
    },
  } as unknown as ClalitTransport);
}

/** Read a source whose page holds `content`. */
const read = (source: Source, content: string) =>
  outcome(source, portal(() => (source.family === "json" ? content : framed(content, source.select)), source.select));

describe.each(SOURCES)("$name", (source) => {
  const { name, family: kind } = source;

  test("a good page gives its rows", async () => {
    expect(await read(source, GOOD[kind])).toMatchObject({ error: undefined, unconfirmed: false, morePages: false, failed: [] });
    expect((await read(source, GOOD[kind])).rows).toBeGreaterThan(0);
  });

  test("an unknown or maintenance page is flagged or an error, never a plain empty list", async () => {
    const text = "<p>האתר בתחזוקה</p>";
    for (const page of [framed(text), `<html><body>${text}</body></html>`]) {
      const result = await outcome(source, portal(() => page));
      expect(result.unconfirmed || result.error !== undefined).toBe(true);
      if (["prescriptions", "lab-orders", "referrals"].includes(name) || kind === "json") expect(result.error).toBeDefined();
    }
  });

  test("every row renamed", async () => {
    if (kind === "json") return; // no row class in a JSON answer
    if (kind === "grid") {
      const result = await read(source, grid({ classes: ["NewRow", "NewRow"] }));
      if (source.strictRows) expect(result.error).toBe("LIST_ROWS_WITHOUT_CLASS");
      else expect(result.rows).toBe(2);
      return;
    }
    const renamed = {
      prescriptions: medicine(1, "data-medId") + medicine(2, "data-medId"),
      referrals: referral(1, "newHead") + referral(2, "newHead"),
      appointments: visit(1, "OpenVisit") + visit(2, "OpenVisit"),
      recommendations: measure(1, "NewTitle") + measure(2, "NewTitle"),
    }[kind];
    const result = await read(source, renamed);
    if (kind === "appointments" || kind === "recommendations") expect(result).toMatchObject({ rows: 0, unconfirmed: true });
    else expect(result.error).toBe("LIST_UNREAD_ROWS");
  });

  test("some rows renamed, or unreadable", async () => {
    if (kind === "grid") {
      const result = await read(source, grid({ classes: ["ClalitGridRow", "NewRow"] }));
      if (source.strictRows) expect(result.error).toBe("LIST_ROWS_WITHOUT_CLASS");
      else expect(result.rows).toBe(2);
      return;
    }
    const partly = {
      prescriptions: medicine(1) + medicine(2, "data-medId"),
      referrals: referral(1) + referral(2, "newHead"),
      appointments: visit(1) + visit(2, "PopUpVisit", ",'new'"),
      recommendations: measure(1) + measure(2, "NewTitle"),
      json: '[{"a":"1"},7]',
    }[kind];
    expect((await read(source, partly)).error).toBe(kind === "json" ? "LIST_API_SHAPE" : "LIST_UNREAD_ROWS");
  });

  test("changed headings", async () => {
    if (kind !== "grid") {
      // An extra or renamed label, or a new key, loses nothing.
      const changed = kind === "json" ? '[{"b":"1","c":"x"},{"b":"2"}]' : `<p>כותרת חדשה</p>${GOOD[kind]}`;
      expect((await read(source, changed)).rows).toBe(2);
      return;
    }
    expect((await read(source, grid({ headings: ["א", "ב", "ג"] }))).rows).toBe(2);
    expect((await read(source, grid({ asCells: [1] }))).rows).toBe(2);
    if (source.needsHeadings) expect((await read(source, grid({ asCells: [0, 1, 2] }))).error).toMatch(/^LIST_/);
  });

  test("an empty table is flagged, or plain with the portal's own mark", async () => {
    if (kind === "json") {
      expect(await read(source, "[]")).toMatchObject({ rows: 0, unconfirmed: false, error: undefined });
      return;
    }
    const result = await read(source, kind === "grid" ? grid({ classes: [] }) : "");
    if (kind === "prescriptions" || kind === "referrals") {
      expect(result.error).toMatch(/_LIST_SHAPE$/);
      const marked = fixture(`${name === "referrals" ? "referrals" : "prescriptions"}-list-empty.html`);
      expect(await outcome(source, portal(() => marked))).toMatchObject({ rows: 0, unconfirmed: false, error: undefined });
      return;
    }
    expect(result).toMatchObject({ rows: 0, unconfirmed: true, error: undefined });
    if (name === "lab-orders") {
      expect(await outcome(source, portal(() => fixture("lab-orders-list-empty.html")))).toMatchObject({ rows: 0, unconfirmed: false, error: undefined });
    }
  });

  test("a bad page 2", async () => {
    if (kind === "json") return; // not applicable: a JSON answer is one page
    if (!source.paged) {
      const link = `<a href="List.aspx?page=2">2</a>`;
      expect(await read(source, GOOD[kind] + link)).toMatchObject({ morePages: true, error: undefined });
      return;
    }
    const pager = "ctl00$ctl00$cphBody$bodyContent$";
    const next: Record<string, string> = {
      labs: `<a id="x_gvTestListInDateRange_PagerLink-2">2</a>`,
      hospital_labs: `<a href="javascript:__doPostBack('${recordSource("hospital_labs")!.pagerLinkPrefix}2','')">2</a>`,
      medicines_purchased: `<a href="javascript:__doPostBack('${recordSource("medicines_purchased")!.pagerLinkPrefix}2','')">2</a>`,
      prescriptions: `<a href="javascript:__doPostBack('${pager}gridPager','2')">2</a>`,
      referrals: `<a id="x_MedicalReferralsList_btnNext" href="javascript:__doPostBack('next','')">next</a>`,
    };
    const unread: Record<string, string> = {
      grid: source.strictRows ? grid({ classes: ["NewRow"] }) : `<table id="${GRID_IDS}"><tr><th>א</th><th>ב</th></tr><tr><td></td><td>y</td></tr></table>`,
      prescriptions: medicine(3, "data-medId"),
      referrals: `<a data-actionurl="/OnlineWeb/api/MedicalReferral/DoesPdfExists/3">v</a>`,
    };
    for (const bad of [kind === "grid" ? grid({ classes: [] }) : "", "<p>האתר בתחזוקה</p>", unread[kind]!]) {
      // With a hospital menu: two hospitals, and the first one's page 2 is bad.
      const hospitals = ["1", "2"];
      // A search's first POST is page 1; the next one is page 2. Every GET is the landing page.
      let posts = 0;
      const readers = portal(({ post, hospital }) => {
        const first = hospital !== "2";
        if (!post) return framed(GOOD[kind] + next[name], source.select, hospitals);
        const page = first ? ++posts : 1;
        const body = page === 2 ? bad : GOOD[kind] + (first ? next[name] : "");
        return framed(body, source.select, hospitals);
      }, source.select);
      const result = await outcome(source, readers);
      if (source.select) {
        expect(result.failed).toMatchObject([{ value: "1", rule: expect.stringMatching(/^LIST_/) }]);
        expect(result.rows).toBeGreaterThan(0);
      } else {
        expect(result.error).toMatch(/_/);
      }
    }
  });
});
