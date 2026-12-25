import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { ReauthenticationRequired, UpstreamError } from "../src/errors.js";
import { recordSource } from "../src/records/index.js";
import type { FailedHospital, ListRecordsOptions, RecordRow } from "../src/records/index.js";
import { ClalitReaders } from "../src/readers.js";
import type { ClalitTransport } from "../src/transport.js";

// Every page, hospital and date here is made up.
const PER_HOSPITAL = ["hospital_labs", "hospital_visits", "imaging_hospitals"] as const;
type Id = (typeof PER_HOSPITAL)[number];

const FAULT = "תקלה זמנית. נסה שוב מאוחר יותר";
const LOGIN = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "login-page.html"), "utf8");

/** One search as posted: the hospital, the range, and the pager's page. */
interface Search {
  hospital: string;
  from: string;
  to: string;
  page: number;
}

type Answer = string[] | "fault" | "signed-out" | "redirect" | "bot" | "500" | { rows: string[]; next: number };

function portal(id: Id, hospitals: string[], answer: (s: Search) => Answer) {
  const source = recordSource(id)!;
  const search = source.search!;
  const select = search.fanOutSelect!;
  const requests: string[] = [];
  const searches: Search[] = [];
  let hospital = "";
  const framed = (content: string) =>
    `<html><body><form><input type="hidden" name="__VIEWSTATE" value="vs"/><select name="${select}"><option value="0">בחר</option>${hospitals
      .map((v) => `<option value="${v}">בית חולים ${v}</option>`)
      .join("")}</select>${content}</form></body></html>`;
  const grid = (rows: string[]) =>
    `<table id="${source.gridId ?? "grid"}"><tr><th>תאריך</th><th>בדיקה</th></tr>${rows
      .map((r) => `<tr class="ClalitGridRow"><td>01.02.2020</td><td>${r}</td></tr>`)
      .join("")}</table>`;
  const readers = new ClalitReaders({
    assertNotIdleExpired(): void {},
    async request(_url: string | URL, init?: RequestInit): Promise<Response> {
      requests.push(init?.method ?? "GET");
      const html = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/html" } });
      if (init?.method !== "POST") return html(framed(""));
      const form = new URLSearchParams(String(init.body));
      hospital = form.get(select) ?? hospital;
      const target = form.get("__EVENTTARGET") ?? "";
      const page = source.pagerLinkPrefix && target.startsWith(source.pagerLinkPrefix) ? Number(target.slice(source.pagerLinkPrefix.length)) : 1;
      const asked = { hospital, from: form.get(search.fromField)!, to: form.get(search.toField)!, page };
      searches.push(asked);
      const a = answer(asked);
      if (a === "fault") return html(framed(`<p>${FAULT}</p>`));
      if (a === "signed-out") return html(LOGIN);
      if (a === "redirect") return new Response("", { status: 302, headers: { location: "/OnlineWeb/General/Error.aspx" } });
      if (a === "bot") throw new UpstreamError("BOT_CHALLENGE");
      if (a === "500") return html("<html><body>Server Error</body></html>", 500);
      if (Array.isArray(a)) return html(framed(grid(a)));
      return html(framed(`${grid(a.rows)}<a href="javascript:__doPostBack('${source.pagerLinkPrefix}${a.next}','')">${a.next}</a>`));
    },
  } as unknown as ClalitTransport);

  const list = async (options: ListRecordsOptions = {}) => {
    const failed: FailedHospital[][] = [];
    let cuts = 0;
    const rows = await readers.listRecords(id, {
      fromDate: "01.01.2000",
      toDate: "31.12.2025",
      onFailedHospitals: (f) => failed.push(f),
      onTruncated: () => cuts++,
      ...options,
    });
    return { rows, failed, cuts };
  };
  return { list, requests, searches };
}

const names = (rows: RecordRow[]) => rows.map((r) => r.cells.at(-1));
const hospital = (value: string) => ({ value, name: `בית חולים ${value}` });
const DAY = 86_400_000;
const ms = (d: string) => Date.UTC(Number(d.slice(6)), Number(d.slice(3, 5)) - 1, Number(d.slice(0, 2)));
const days = (s: Search) => (ms(s.to) - ms(s.from)) / DAY;
/** The ranges, joined, are exactly `from`..`to`: nothing left out and nothing inverted. */
function expectCover(ranges: Search[], from: string, to: string) {
  const sorted = [...ranges].sort((a, b) => ms(a.from) - ms(b.from));
  expect(sorted[0]!.from).toBe(from);
  expect(sorted.at(-1)!.to).toBe(to);
  for (const [i, r] of sorted.entries()) {
    expect(ms(r.to)).toBeGreaterThanOrEqual(ms(r.from));
    if (i) expect(ms(r.from)).toBe(ms(sorted[i - 1]!.to) + DAY);
  }
}

describe.each(PER_HOSPITAL)("%s", (id) => {
  test.each([
    ["2", "1"],
    ["1", "2"],
  ])("hospital %s failing keeps the rows of hospital %s", async (bad, good) => {
    const p = portal(id, ["1", "2"], (s) => (s.hospital === bad ? "fault" : [`row-${s.hospital}`]));
    const { rows, failed } = await p.list();
    expect(names(rows)).toEqual([`row-${good}`]);
    expect(failed).toEqual([[hospital(bad)]]);
  });

  test("one failing and the others empty is an empty list that names the failed one", async () => {
    const { rows, failed } = await portal(id, ["1", "2", "3"], (s) => (s.hospital === "2" ? "fault" : [])).list();
    expect(rows).toEqual([]);
    expect(failed).toEqual([[hospital("2")]]);
  });

  test.each([[["1"]], [["1", "2"]]])("every hospital of %j failing is an error", async (hospitals) => {
    const failed: unknown[] = [];
    await expect(portal(id, hospitals, () => "fault").list({ onFailedHospitals: (f) => failed.push(f) })).rejects.toMatchObject({ code: "PORTAL_TEMPORARY_FAULT" });
    expect(failed).toEqual([]);
  });

  test.each([
    ["signed-out", { code: new ReauthenticationRequired().code }],
    ["redirect", { code: "UNEXPECTED_REDIRECT" }],
    ["bot", { code: "BOT_CHALLENGE" }],
    ["500", { code: "UPSTREAM_ERROR", status: 500 }],
  ] as const)("%s stops the whole read at once", async (bad, error) => {
    const p = portal(id, ["1", "2", "3"], (s) => (s.hospital === "2" ? bad : ["row"]));
    await expect(p.list()).rejects.toMatchObject(error);
    expect(p.searches.map((s) => s.hospital)).toEqual(["1", "2"]);
  });

  test("the same row from two hospitals is two records", async () => {
    const { rows } = await portal(id, ["1", "2"], () => ["same"]).list();
    expect(rows.map((r) => r.context?.value)).toEqual(["1", "2"]);
  });

  test("onPage still gets the rows with their hospital", async () => {
    const pages: RecordRow[] = [];
    await portal(id, ["1", "2"], (s) => (s.hospital === "2" ? "fault" : ["a"])).list({ onPage: async (r) => void pages.push(...r) });
    expect(pages).toMatchObject([{ cells: ["בית חולים 1", "01.02.2020", "a"], context: { value: "1" } }]);
  });
});

describe("hospital_labs probes before splitting", () => {
  test("a hospital that always fails costs 4 requests", async () => {
    const p = portal("hospital_labs", ["1", "2"], (s) => (s.hospital === "1" ? "fault" : ["a"]));
    await p.list();
    // The first GET is the menu; then a GET and a POST per search, and one of each for the good hospital.
    expect(p.requests).toHaveLength(1 + 4 + 2);
    const bad = p.searches.filter((s) => s.hospital === "1");
    expect(bad).toHaveLength(2);
    expect(bad[1]).toMatchObject({ from: "02.11.2025", to: "31.12.2025" });
  });

  test("a signed-out answer to the probe stops the read", async () => {
    const p = portal("hospital_labs", ["1", "2"], (s) => (days(s) === 59 ? "signed-out" : "fault"));
    await expect(p.list()).rejects.toThrow(ReauthenticationRequired);
    expect(p.searches).toHaveLength(2);
  });

  test("a range under 60 days is not probed", async () => {
    const p = portal("hospital_labs", ["1", "2"], (s) => (s.hospital === "1" ? "fault" : ["a"]));
    await p.list({ fromDate: "01.12.2025" });
    expect(p.searches.filter((s) => s.hospital === "1")).toHaveLength(1);
    expect(p.requests).toHaveLength(1 + 2 + 2);
  });

  test("a range that is only too wide is read fully", async () => {
    const answered: Search[] = [];
    const p = portal("hospital_labs", ["1"], (s) => {
      if (days(s) > 3653) return "fault";
      answered.push(s);
      return [`${s.from}-${s.to}`];
    });
    const { rows, failed } = await p.list();
    expect(failed).toEqual([]);
    expectCover(answered, "01.01.2000", "31.12.2025");
    expect(names(rows).sort()).toEqual(answered.map((s) => `${s.from}-${s.to}`).sort());
  });

  // 31.12.2025 minus 60 and 119 days: what is left after the probe is shorter than 60 days.
  test.each(["01.11.2025", "03.09.2025"])("from %s the rest is asked for in one piece", async (from) => {
    const answered: Search[] = [];
    const p = portal("hospital_labs", ["1"], (s) => {
      if (s.from === from && s.to === "31.12.2025") return "fault";
      answered.push(s);
      return [];
    });
    await p.list({ fromDate: from });
    expect(answered).toHaveLength(2);
    expectCover(answered, from, "31.12.2025");
  });
});

describe("rows read before a hospital failed are kept, and it is reported", () => {
  test("a pager's second page always faults", async () => {
    const p = portal("hospital_labs", ["1", "2"], (s) => {
      if (s.hospital === "2") return ["other"];
      return s.page === 1 ? { rows: ["first"], next: 2 } : "fault";
    });
    const { rows, failed } = await p.list();
    expect(names(rows)).toEqual(["first", "other"]);
    expect(failed).toEqual([[hospital("1")]]);
  });

  test("the probe answers and an older range always faults", async () => {
    const p = portal("hospital_labs", ["1", "2"], (s) => {
      if (s.hospital === "2") return [];
      return ms(s.from) < ms("01.01.2010") ? "fault" : [`${s.from}`];
    });
    const { rows, failed } = await p.list();
    expect(names(rows)).toContain("02.11.2025");
    expect(failed).toEqual([[hospital("1")]]);
  });

  test("half of a full page's split faults", async () => {
    const ten = Array.from({ length: 10 }, (_, i) => `r${i}`);
    const p = portal("imaging_hospitals", ["1", "2"], (s) => {
      if (s.hospital === "2") return [];
      return s.from === "01.01.2000" && s.to === "31.12.2025" ? ten : "fault";
    });
    const { rows, failed } = await p.list();
    expect(names(rows)).toEqual(ten);
    expect(failed).toEqual([[hospital("1")]]);
  });

  test("a cut and a failed hospital are both reported", async () => {
    const p = portal("hospital_labs", ["1", "2"], (s) => (s.hospital === "2" ? "fault" : { rows: [`p${s.page}`], next: s.page + 1 }));
    const { failed, cuts } = await p.list();
    expect(failed).toEqual([[hospital("2")]]);
    expect(cuts).toBe(1);
  });
});

describe("a portal that is down is not asked for every hospital", () => {
  const ten = Array.from({ length: 10 }, (_, i) => String(i + 1));

  // The menu's GET, then a GET and a POST per search: hospital_labs probes once per hospital.
  test.each([
    ["hospital_labs", 1 + 3 * 4],
    ["hospital_visits", 1 + 3 * 2],
    ["imaging_hospitals", 1 + 3 * 2],
  ] as const)("%s stops after the first three hospitals fail", async (id, requests) => {
    const p = portal(id, ten, () => "fault");
    await expect(p.list()).rejects.toMatchObject({ code: "PORTAL_TEMPORARY_FAULT" });
    expect(p.requests).toHaveLength(requests);
    expect([...new Set(p.searches.map((s) => s.hospital))]).toEqual(["1", "2", "3"]);
  });

  test.each([
    ["the first hospital answered with nothing", ["1"]],
    ["the third hospital answered", ["3"]],
  ])("goes on when %s", async (_name, good) => {
    const p = portal("hospital_labs", ten, (s) => (good.includes(s.hospital) ? [] : "fault"));
    const { failed } = await p.list();
    expect(failed[0]).toHaveLength(9);
    expect(new Set(p.searches.map((s) => s.hospital)).size).toBe(10);
  });

  test("goes on when a failed hospital had answered a page", async () => {
    const p = portal("hospital_labs", ten, (s) => {
      if (s.hospital === "1") return s.page === 1 ? { rows: ["first"], next: 2 } : "fault";
      return s.hospital === "10" ? ["last"] : "fault";
    });
    const { rows } = await p.list();
    expect(names(rows)).toEqual(["first", "last"]);
  });
});
