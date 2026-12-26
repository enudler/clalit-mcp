import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { ParseError, ReauthenticationRequired, UpstreamError } from "../src/errors.js";
import { exportAll, exportName, isoDate, safeTitle, shortHash, type ExportClient, type ExportSink } from "../src/export/index.js";
import { decodeDocumentRef, encodeDocumentRef } from "../src/documents/index.js";
import { decodeRecordRef, encodeRecordRef } from "../src/records/index.js";
import { encodeLabRef, parseLabDetailHtml, parseLabsListHtml } from "../src/labs/index.js";
import { parseLabOrderDetailHtml, parseLabOrdersListHtml, encodeLabOrderRef } from "../src/lab-orders/index.js";
import { parsePrescriptionsListHtml } from "../src/prescriptions/index.js";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const read = (name: string) => readFileSync(join(fixtures, name), "utf8");

class MemorySink implements ExportSink {
  files = new Map<string, string | Uint8Array>();
  async exists(rel: string) {
    return this.files.has(rel);
  }
  async readJson(rel: string) {
    return JSON.parse(this.files.get(rel) as string) as unknown;
  }
  async putJson(rel: string, value: unknown) {
    this.files.set(rel, JSON.stringify(value, null, 2));
  }
  async putBytes(rel: string, bytes: Uint8Array) {
    this.files.set(rel, bytes);
  }
  async putText(rel: string, text: string) {
    this.files.set(rel, text);
  }
  json(rel: string): any {
    return JSON.parse(this.files.get(rel) as string);
  }
}

/** A client over the fixtures: every list row's ref answers with the one detail fixture. */
function fakeClient(opts: { failDocument?: boolean; noDocument?: boolean; endSessionAt?: number } = {}) {
  const calls: string[] = [];
  const labs = parseLabsListHtml(read("labs-list.html")).map((item) => ({ ...item, refToken: encodeLabRef(item.ref) }));
  const orders = parseLabOrdersListHtml(read("lab-orders-list.html")).map((item) => ({ ...item, refToken: item.hasDetail ? encodeLabOrderRef(item.ref) : undefined }));
  const client: ExportClient = {
    async listLabs(options) {
      calls.push("listLabs " + JSON.stringify(options));
      return labs;
    },
    async getLabResult(token) {
      calls.push("getLabResult");
      if (opts.endSessionAt !== undefined && calls.length >= opts.endSessionAt) throw new ReauthenticationRequired();
      const item = labs.find((l) => l.refToken === token)!;
      const detail = parseLabDetailHtml(read("lab-detail.html"), item.ref);
      if (opts.noDocument) {
        const { documentEventTarget: _t, ...rest } = detail;
        return { ...rest, hasDocument: false };
      }
      return detail;
    },
    async getLabDocument(token) {
      calls.push("getLabDocument");
      if (opts.noDocument) throw new UpstreamError("NO_DOCUMENT");
      if (opts.failDocument) throw new Error("The Clalit request could not be completed (network error).");
      const item = labs.find((l) => l.refToken === token)!;
      return { ref: item.ref, contentType: "application/pdf", filename: "lab.pdf", bytes: new Uint8Array(Buffer.from("%PDF-1.4 " + token.slice(0, 6))) };
    },
    async listPrescriptions(options) {
      calls.push("listPrescriptions " + JSON.stringify(options));
      return parsePrescriptionsListHtml(read("prescriptions-list.html"));
    },
    async listLabOrders() {
      calls.push("listLabOrders");
      return orders;
    },
    async getLabOrder(token) {
      calls.push("getLabOrder");
      const item = orders.find((o) => o.refToken === token)!;
      return parseLabOrderDetailHtml(read("lab-order-detail.html"), item.ref);
    },
    async listDocuments(sourceId) {
      calls.push("listDocuments " + sourceId);
      if (sourceId !== "visit_summaries") return [];
      const ref = { source: sourceId, actionUrl: "/OnlineWeb/api/SummaryLetterPdf/DoesPdfExists/1/1?docId=1" };
      return [{ source: sourceId, date: "03.05.2024", details: ["ד\"ר פלונית", "קרדיולוגיה"], ref, refToken: encodeDocumentRef(ref) }];
    },
    async getDocument(token) {
      calls.push("getDocument");
      if (opts.failDocument) throw new Error("The Clalit request could not be completed (network error).");
      return { ref: decodeDocumentRef(token), contentType: "application/pdf", filename: "visit.pdf", bytes: new Uint8Array(Buffer.from("%PDF-1.4 visit")) };
    },
    async listRecords(sourceId, options) {
      calls.push("listRecords " + sourceId);
      if (sourceId === "hospital_labs") {
        const rows = [{ source: sourceId, date: "02.09.2026", fields: { "בית חולים": "בית חולים לדוגמה", תאריך: "02.09.2026", "תחום המעבדה": "המטולוגיה", "מספר הבדיקה": "100" }, cells: ["בית חולים לדוגמה", "02.09.2026", "המטולוגיה", "100"], links: ["/OnlineWeb/Services/HospitalsLabs/HospitalsLabTestDetails.aspx?s=a&d=b&h=c"], context: { select: "x", value: "1" } }];
        if (options?.onPage) await options.onPage(rows);
        return rows;
      }
      if (sourceId !== "imaging_clinics") return [];
      const ref = { source: sourceId, actionUrl: "/OnlineWeb/api/Rentgen/GetPDFDocument/1/1000" };
      return [{ source: sourceId, date: "17.05.2026", fields: { "סוג הבדיקה": "צילום", "הגורם המפנה": "רופא" }, cells: ["17.05.2026", "צילום", "רופא"], ref, refToken: encodeRecordRef(ref) }];
    },
    async getRecordDocument(token) {
      calls.push("getRecordDocument");
      if (opts.failDocument) throw new Error("The Clalit request could not be completed (network error).");
      return { ref: decodeRecordRef(token), contentType: "application/pdf", filename: "imaging.pdf", bytes: new Uint8Array(Buffer.from("%PDF-1.4 imaging")) };
    },
    async getHospitalLabResult(row) {
      calls.push("getHospitalLabResult " + (row.testNumber ?? ""));
      const detail = parseLabDetailHtml(read("lab-detail.html"), { s: "s", d: "d", ls: "h" });
      return { ...detail, ref: { s: "s", d: "d", ls: new URL(row.link ?? "", "https://e-services.clalit.co.il").searchParams.get("h") ?? "" } };
    },
  };
  return { client, calls, labs, orders };
}

const clock = { now: () => Date.parse("2026-10-14T10:00:00Z"), sleep: async () => {} };

describe("hospital lab results that share a file name", () => {
  // Made-up hospital and rows; a link is new with every run, the result behind it is not.
  const run = async (sink: MemorySink, tests: string[], { testNumber = "", pageSize = 2 } = {}) => {
    const { client } = fakeClient();
    const rowOf = (test: string) => ({ source: "hospital_labs", date: "05.03.2020", fields: { "תחום המעבדה": "Section A", "מספר הבדיקה": testNumber }, cells: ["05.03.2020", "Section A", testNumber], links: [`/OnlineWeb/Services/HospitalsLabs/HospitalsLabTestDetails.aspx?s=${test}&d=${Math.random()}&h=1`], context: { select: "x", value: "1" } });
    client.listRecords = async (_id, options) => {
      const rows = tests.map(rowOf);
      for (let i = 0; i < rows.length; i += pageSize) await options?.onPage?.(rows.slice(i, i + pageSize));
      return rows;
    };
    client.getHospitalLabResult = async ({ link }) => {
      const test = new URL(link!, "https://e-services.clalit.co.il").searchParams.get("s")!;
      return { ref: { s: test, d: String(Math.random()), ls: "h" }, title: "Section A", analytes: [{ name: "A", result: test }], notes: [], hasDocument: false };
    };
    const report = await exportAll(client, sink, { ...clock, only: ["hospital_labs"] });
    expect(report.problems).toEqual([]);
    const files = [...sink.files.keys()].filter((n) => n.startsWith("records/hospital_labs/details/")).sort();
    return Object.fromEntries(files.map((n) => [n, sink.json(n).data.analytes[0].result as string]));
  };

  test.each([
    ["without a number, on one page", "", 2],
    ["without a number, on two pages", "", 1],
    ["with one number, on one page", "100", 2],
    ["with one number, on two pages", "100", 1],
  ])("both are saved %s, under names that stay over runs", async (_name, testNumber, pageSize) => {
    const sink = new MemorySink();
    const first = await run(sink, ["1", "2"], { testNumber, pageSize });
    expect(Object.values(first).sort()).toEqual(["1", "2"]);
    expect(await run(sink, ["2", "1"], { testNumber, pageSize })).toEqual(first);
  });

  test("an unrecognised result page is reported and does not stop the other rows", async () => {
    const sink = new MemorySink();
    const { client } = fakeClient();
    const rows = ["1", "2"].map((test) => ({ source: "hospital_labs", date: "05.03.2020", fields: { "מספר הבדיקה": test }, cells: [test], links: [`/OnlineWeb/Services/HospitalsLabs/HospitalsLabTestDetails.aspx?s=${test}&d=d&h=1`], context: { select: "x", value: "1" } }));
    client.listRecords = async (_id, options) => {
      for (const row of rows) await options?.onPage?.([row]);
      return rows;
    };
    client.getHospitalLabResult = async ({ link }) => {
      if (link!.includes("s=1&")) throw new ParseError("LAB_DETAIL_SHAPE", "The lab result page was not recognised.");
      return { ref: { s: "2", d: "d", ls: "h" }, title: "Section A", analytes: [], notes: [], hasDocument: false };
    };
    const report = await exportAll(client, sink, { ...clock, only: ["hospital_labs"] });
    expect(report.problems).toEqual([expect.objectContaining({ what: "The lab result page was not recognised." })]);
    expect([...sink.files.keys()].filter((n) => n.startsWith("records/hospital_labs/details/"))).toHaveLength(1);
  });

  test("the name of a single result is unchanged, and a later second one does not replace it", async () => {
    const sink = new MemorySink();
    const [only] = Object.keys(await run(sink, ["1"]));
    expect(only).toMatch(/\/2020-03-05_[0-9a-f]{8}_[^/]*(?<!_[0-9a-f]{8})\.json$/);
    // The new one is listed first, on a page of its own: the old name stays with the old result.
    const both = await run(sink, ["2", "1"], { pageSize: 1 });
    expect(both[only!]).toBe("1");
    expect(Object.values(both).sort()).toEqual(["1", "2"]);
  });
});

describe("exportAll", () => {
  test("writes every section as the folder layout, with the root files, and asks for the whole history", async () => {
    const { client, calls, labs, orders } = fakeClient();
    const sink = new MemorySink();
    const log: string[] = [];
    const report = await exportAll(client, sink, { ...clock, log: (l) => log.push(l) });

    expect(calls[0]).toBe('listLabs {"fromDate":"01.01.1990","toDate":"14.10.2026"}');
    expect(report.problems).toEqual([]);
    expect(report.stopped).toBe(false);
    const names = [...sink.files.keys()].sort();
    expect(names.filter((n) => n.startsWith("labs/details/"))).toHaveLength(labs.filter((l) => l.hasDetail).length);
    expect(names.filter((n) => n.startsWith("labs/files/") && n.endsWith(".pdf"))).toHaveLength(labs.filter((l) => l.hasDetail).length);
    expect(names).toContain("labs/list.json");
    expect(names).toContain("prescriptions/list.json");
    expect(names).toContain("lab-orders/list.json");
    expect(names.filter((n) => n.startsWith("lab-orders/details/"))).toHaveLength(orders.filter((o) => o.hasDetail).length);
    // The session token stays out of the archive for lab orders too.
    const listedOrders = sink.json("lab-orders/list.json").data as Record<string, unknown>[];
    expect(listedOrders).toHaveLength(orders.length);
    for (const row of listedOrders) expect(row).not.toHaveProperty("refToken");
    for (const n of names.filter((n) => n.startsWith("lab-orders/details/"))) {
      expect(sink.json(n).list).toHaveProperty("ref");
      expect(sink.json(n).list).not.toHaveProperty("refToken");
    }
    for (const root of ["README.md", "export-errors.json", "CLAUDE.md", "AGENTS.md"]) expect(names).toContain(root);
    // Documents: a list per source, the PDFs under files/, named by date, a stable id and the row's details.
    for (const source of ["visit_summaries", "hospital_summaries", "medical_approvals", "form17"]) expect(names).toContain(`documents/${source}/list.json`);
    const visitPdfs = names.filter((n) => n.startsWith("documents/visit_summaries/files/"));
    expect(visitPdfs).toHaveLength(1);
    expect(visitPdfs[0]).toMatch(/^documents\/visit_summaries\/files\/2024-05-03_[0-9a-f]{8}_\S+\.pdf$/);
    for (const row of sink.json("documents/visit_summaries/list.json").data) expect(row).not.toHaveProperty("refToken");
    expect(report.folders.documents).toBe(5);
    expect(names.filter((n) => n.startsWith("records/") && n.endsWith("list.json"))).toHaveLength(15);
    expect(names.filter((n) => n.startsWith("records/imaging_clinics/files/"))).toHaveLength(1);
    const hospitalDetails = names.filter((n) => n.startsWith("records/hospital_labs/details/"));
    expect(hospitalDetails).toHaveLength(1);
    expect(sink.json(hospitalDetails[0]!).data.analytes[0]).toMatchObject({ name: "PT-INR" });
    expect(calls).toContain("getHospitalLabResult ");
    expect(report.folders.records).toBe(17);

    // File names: the list date as yyyy-mm-dd, a stable short id from the opaque ref, the test's name.
    const detail = names.filter((n) => n.startsWith("labs/details/")).at(-1)!; // sorted: the newest date last, the list's first row
    expect(detail).toMatch(/^labs\/details\/\d{4}-\d{2}-\d{2}_[0-9a-f]{8}_\S+\.json$/);
    const rec = sink.json(detail);
    expect(rec).toMatchObject({ source: "clalit-mcp", kind: "lab-result", fetched_at: "2026-10-14T10:00:00.000Z" });
    expect(rec.data.analytes[0]).toMatchObject({ name: "PT-INR", result: "0.91" });
    expect(rec.data.analytes[1]).toMatchObject({ name: "PT %", result: "113 %", units: "%" });
    expect(rec.list.ref).toEqual(labs[0]!.ref);
    // The session token stays out of the archive: rows keep only the opaque `ref`.
    expect(rec.list).not.toHaveProperty("refToken");
    const listed = sink.json("labs/list.json").data as Record<string, unknown>[];
    expect(listed).toHaveLength(labs.length);
    for (const row of listed) {
      expect(row).toHaveProperty("ref");
      expect(row).not.toHaveProperty("refToken");
    }
    expect(sink.json("export-errors.json")).toEqual([]);
    const readme = sink.files.get("README.md") as string;
    expect(readme).toContain("export layout 1");
    expect(readme).toContain("`labs/`");
    expect(readme).toContain("`documents/`");
    expect(readme).toContain("`records/`");
    expect(readme).toContain("01.01.1990 to 14.10.2026");
    expect(readme).toContain("Nothing: every request was answered.");
    expect(report.folders).toMatchObject({ labs: 1 + 2 * labs.filter((l) => l.hasDetail).length, prescriptions: 1 });
    expect(log[0]).toBe("labs");

    // A rerun asks for nothing it already has.
    const before = calls.length;
    const again = await exportAll(client, sink, clock);
    expect(again.problems).toEqual([]);
    expect(calls.slice(before).filter((c) => c.startsWith("getLabResult") || c.startsWith("getLabDocument") || c === "getDocument" || c === "getRecordDocument" || c.startsWith("getHospitalLabResult"))).toEqual([]);
  });

  test("a result the portal offers no PDF for is skipped without a request, on a rerun too, and is not a problem", async () => {
    const { client, calls, labs } = fakeClient({ noDocument: true });
    const withDetail = labs.filter((l) => l.hasDetail).length;
    const sink = new MemorySink();
    const report = await exportAll(client, sink, clock);
    expect(report.problems).toEqual([]);
    expect(report.withoutDocument).toBe(withDetail);
    expect(calls.filter((c) => c === "getLabDocument")).toEqual([]); // the detail already said so
    expect([...sink.files.keys()].filter((n) => n.startsWith("labs/files/"))).toEqual([]);
    expect([...sink.files.keys()].filter((n) => n.startsWith("labs/details/"))).toHaveLength(withDetail);
    expect(sink.json("export-errors.json")).toEqual([]);
    const readme = sink.files.get("README.md") as string;
    expect(readme).toContain(`(${withDetail} results have none)`);
    expect(readme).toContain("Nothing: every request was answered.");

    // A rerun has the details on disk, so it asks the reader, which answers NO_DOCUMENT: still not a problem.
    const again = await exportAll(client, sink, clock);
    expect(again.problems).toEqual([]);
    expect(again.withoutDocument).toBe(withDetail);
    expect(calls.filter((c) => c === "getLabDocument")).toHaveLength(withDetail);
  });

  test("files a document that fails to download as a problem and goes on; nothing from the record is in the problem", async () => {
    const { client, labs } = fakeClient({ failDocument: true });
    const sink = new MemorySink();
    const report = await exportAll(client, sink, clock);
    expect(report.withoutDocument).toBe(0);
    // Every lab PDF and the one visit summary fail; the lists and details are still written.
    expect(report.problems).toHaveLength(labs.filter((l) => l.hasDetail).length + 2);
    expect(report.problems.at(-2)!.where).toMatch(/^documents\/visit_summaries\/files\/.*\.pdf$/);
    expect(report.problems.at(-1)!.where).toMatch(/^records\/imaging_clinics\/files\/.*\.pdf$/);
    expect(report.problems[0]).toMatchObject({ what: "The Clalit request could not be completed (network error).", at: "2026-10-14T10:00:00.000Z" });
    expect(report.problems[0]!.where).toMatch(/^labs\/files\/.*\.pdf$/);
    expect([...sink.files.keys()].filter((n) => n.startsWith("labs/details/"))).toHaveLength(labs.filter((l) => l.hasDetail).length);
    expect(sink.files.get("README.md")).toMatch(/## What this export failed to collect\n\nA list named here was not read.*\n\n- `labs\/files\//);
  });

  test.each([
    ["LAB_DETAIL_SHAPE", new ParseError("LAB_DETAIL_SHAPE", "The lab result page was not recognised."), true],
    ["a temporary fault", new UpstreamError("PORTAL_TEMPORARY_FAULT", 200), false],
  ])("a result page that fails with %s is recorded, and the PDF is tried only when the page was unrecognised", async (_, error, pdf) => {
    const { client, calls, labs } = fakeClient();
    const count = labs.filter((l) => l.hasDetail).length;
    const sink = new MemorySink();
    const failing: ExportClient = { ...client, getLabResult: () => Promise.reject(error) };
    const report = await exportAll(failing, sink, { ...clock, only: ["labs"] });
    const files = [...sink.files.keys()];
    expect(report.problems).toHaveLength(count); // every row was processed
    expect(report.problems[0]).toMatchObject({ what: error.message });
    expect(files.filter((n) => n.startsWith("labs/details/"))).toEqual([]);
    expect(files.filter((n) => n.startsWith("labs/files/"))).toHaveLength(pdf ? count : 0);
    expect(calls.filter((c) => c === "getLabDocument")).toHaveLength(pdf ? count : 0);
  });

  test("an ended session stops the export, keeps what was collected, and says so in the root files", async () => {
    const { client } = fakeClient({ endSessionAt: 4 });
    const sink = new MemorySink();
    const report = await exportAll(client, sink, clock);
    expect(report.stopped).toBe(true);
    expect(sink.files.has("labs/list.json")).toBe(true);
    expect(sink.files.has("prescriptions/list.json")).toBe(false);
    expect(report.problems.at(-1)).toMatchObject({ where: "session" });
    expect(sink.files.get("README.md")).toContain("cut short");
    expect(sink.files.get("README.md")).toContain("`prescriptions/`");
  });

  test("an empty answer never replaces a list that had rows, and --only reruns one section", async () => {
    const { client } = fakeClient();
    client.listRecords = async (_id, options) => {
      options?.onUnconfirmedEmpty?.();
      return [];
    };
    const sink = new MemorySink();
    await sink.putJson("records/diagnoses/list.json", { data: [{ fields: { x: "1" } }, { fields: { x: "2" } }, { fields: { x: "3" } }] });
    const report = await exportAll(client, sink, { ...clock, only: ["diagnoses"] });
    expect(sink.files.has("labs/list.json")).toBe(false);
    expect(sink.files.has("records/sensitivities/list.json")).toBe(false);
    expect(sink.json("records/diagnoses/list.json").data).toHaveLength(3);
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]).toMatchObject({ where: "records/diagnoses/list.json" });
    expect(report.problems[0]!.what).toContain("previous run had 3");
  });

  test("a list that could not be read, labs included, is named and the rest are written", async () => {
    const { client, calls } = fakeClient();
    const sink = new MemorySink();
    await exportAll(client, sink, clock);
    const earlier = ["labs/list.json", "records/diagnoses/list.json", "documents/form17/list.json"].map((rel) => [rel, sink.files.get(rel)] as const);
    const down = () => Promise.reject(new UpstreamError("UPSTREAM_ERROR", 500, "Clalit answered with HTTP 500."));
    const failing: ExportClient = {
      ...client,
      listLabs: down,
      listRecords: (id, options) => (id === "diagnoses" ? down() : client.listRecords(id, options)),
      listDocuments: (id) => (id === "form17" ? down() : client.listDocuments(id)),
    };

    // A rerun into the same folder keeps what the earlier run read.
    const report = await exportAll(failing, sink, clock);
    expect(report.problems.map((p) => p.where).sort()).toEqual(earlier.map(([rel]) => rel).sort());
    expect(report.stopped).toBe(false);
    for (const [rel, content] of earlier) expect(sink.files.get(rel)).toBe(content);

    calls.length = 0;
    const fresh = new MemorySink();
    await exportAll(failing, fresh, clock);
    expect(fresh.json("export-errors.json").map((p: { where: string }) => p.where)).toContain("labs/list.json");
    expect(fresh.files.has("labs/list.json")).toBe(false);
    for (const rel of ["prescriptions/list.json", "lab-orders/list.json", "documents/visit_summaries/list.json", "records/sensitivities/list.json"]) {
      expect(fresh.files.has(rel)).toBe(true);
    }
    const readme = fresh.files.get("README.md") as string;
    expect(readme).toContain("- `labs/list.json`: Clalit answered with HTTP 500.");
    expect(readme).toContain("does not mean there is nothing on record");
    expect(readme).toContain("`labs/` (collecting it failed");
  });

  test("an ended session at the labs list still stops the export", async () => {
    const { client, calls } = fakeClient();
    const report = await exportAll({ ...client, listLabs: () => Promise.reject(new ReauthenticationRequired()) }, new MemorySink(), clock);
    expect(report.stopped).toBe(true);
    expect(calls).toEqual([]);
  });

  test("names", () => {
    expect(exportName(Date.parse("2026-10-14T23:30:00Z"))).toBe("clalit-export-2026-10-15"); // Israel is ahead of UTC
    expect(exportName(Date.parse("2026-10-14T23:30:00Z"), "../Kid A")).toBe("clalit-export-Kid-A-2026-10-15");
    expect(isoDate("15/03/2025")).toBe("2025-03-15");
    expect(isoDate("15.03.2025")).toBe("2025-03-15");
    expect(isoDate("20250315")).toBe("2025-03-15");
    expect(isoDate(undefined)).toBe("undated");
    expect(safeTitle("ספירת דם (CBC) / מלאה")).toBe("ספירת-דם-CBC-מלאה");
    expect(shortHash("a", "b")).toMatch(/^[0-9a-f]{8}$/);
    expect(shortHash("a", "b")).toBe(shortHash("a", "b"));
  });
});

describe("exportAll with lists cut at the page limit", () => {
  /** The fixture client, saying labs, prescriptions and the imaging list were cut. */
  function cutClient(): ExportClient {
    const { client } = fakeClient();
    return {
      ...client,
      listLabs: (options) => {
        options?.onTruncated?.({ oldestDateRead: "05.03.2019" });
        return client.listLabs(options);
      },
      listPrescriptions: (options) => {
        options?.onTruncated?.({});
        return client.listPrescriptions(options);
      },
      listRecords: (id, options) => {
        if (id === "imaging_clinics") options?.onTruncated?.({ oldestDateRead: "17.05.2026" });
        return client.listRecords(id, options);
      },
    };
  }

  test("finishes, marks the lists and names them in the README with a command; a complete rerun removes both", async () => {
    const sink = new MemorySink();
    const report = await exportAll(cutClient(), sink, clock);
    expect(report.stopped).toBe(false);
    expect(report.problems).toEqual([]);
    expect(report.truncated).toEqual([
      { where: "labs/list.json", oldestDateRead: "05.03.2019" },
      { where: "prescriptions/list.json" },
      { where: "records/imaging_clinics/list.json", oldestDateRead: "17.05.2026" },
    ]);
    expect(sink.json("labs/list.json")).toMatchObject({ truncated: true, oldestDateRead: "05.03.2019" });
    expect(sink.json("prescriptions/list.json").truncated).toBe(true);
    expect(sink.json("records/imaging_clinics/list.json").truncated).toBe(true);
    expect(sink.json("records/diagnoses/list.json")).not.toHaveProperty("truncated");
    expect(sink.files.has("lab-orders/list.json")).toBe(true);
    const readme = sink.files.get("README.md") as string;
    expect(readme).toContain("## Lists that are not complete");
    expect(readme).toContain("`npx tsx packages/cli/src/main.ts export --only labs --to 05.03.2019 --out ~/clalit-older-results-05.03.2019`");
    expect(readme).toContain("`npx tsx packages/cli/src/main.ts prescriptions --include-expired --json`");
    expect(readme).toContain("`npx tsx packages/cli/src/main.ts records --source imaging_clinics --to 17.05.2026 --json`");

    expect(readme).toContain("complete back to about 05.03.2019; older entries may be missing");
    expect(readme).not.toContain("every row of the results list");

    const whole = await exportAll(fakeClient().client, sink, clock);
    expect(whole.truncated).toEqual([]);
    expect(sink.json("labs/list.json")).not.toHaveProperty("truncated");
    expect(sink.files.get("README.md")).not.toContain("Lists that are not complete");
    expect(sink.files.get("README.md")).toContain("every row of the results list");
  });

  test("an older export that is cut too goes to another folder", async () => {
    const command = async (oldestDateRead: string) => {
      const { client } = fakeClient();
      const sink = new MemorySink();
      await exportAll(
        { ...client, listLabs: (options) => (options?.onTruncated?.({ oldestDateRead }), client.listLabs(options)) },
        sink,
        { ...clock, only: ["labs"] },
      );
      return /--out (\S+?)`/.exec(sink.files.get("README.md") as string)?.[1];
    };
    expect(await command("05.03.2019")).toBe("~/clalit-older-results-05.03.2019");
    expect(await command("11.07.2012")).toBe("~/clalit-older-results-11.07.2012");
  });

  test("a prescription list's oldest start date is not how far back it was read", async () => {
    const { client } = fakeClient();
    const sink = new MemorySink();
    const lines: string[] = [];
    await exportAll(
      { ...client, listPrescriptions: (options) => (options?.onTruncated?.({ oldestDateRead: "01.01.2012" }), client.listPrescriptions(options)) },
      sink,
      { ...clock, only: ["prescriptions"], log: (line) => lines.push(line) },
    );
    const readme = sink.files.get("README.md") as string;
    for (const text of [readme, lines.join("\n")]) {
      expect(text).toContain("01.01.2012 is only the oldest medicine start date seen, not how far back the read reached");
      expect(text).toContain("narrower date ranges that overlap, dropping repeated prescriptions by prescriptionNo");
      expect(text).not.toContain("complete back to");
    }
    expect(readme).toContain("`npx tsx packages/cli/src/main.ts prescriptions --include-expired --json`");
    expect(readme).not.toContain("--to 01.01.2012");
  });

  test("the commands read for the same family member", async () => {
    const sink = new MemorySink();
    await exportAll(cutClient(), sink, { ...clock, member: "Kid" });
    const lines = (sink.files.get("README.md") as string).split("\n").filter((l) => l.includes("packages/cli/src/main.ts"));
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(line).toContain("--member Kid`");
  });

  test("a member name a shell would split or open a quote on is quoted", async () => {
    const sink = new MemorySink();
    await exportAll(cutClient(), sink, { ...clock, member: "Ki'd" });
    expect(sink.files.get("README.md")).toContain(`--member "Ki'd"\``);
  });
});

describe("exportAll with hospitals that could not be read", () => {
  const REL = "records/hospital_visits/list.json";
  const row = (hospital: string, text: string) => ({
    source: "hospital_visits",
    fields: { תיאור: text },
    cells: [`בית חולים ${hospital}`, text],
    context: { select: "x", value: hospital },
  });
  /** The fixture client, with `hospital_visits` answering these rows and, when given, a failed hospital "2". */
  function visits(rows: ReturnType<typeof row>[], failed: boolean): ExportClient {
    const { client } = fakeClient();
    return {
      ...client,
      listRecords: async (id, options) => {
        if (id !== "hospital_visits") return client.listRecords(id, options);
        if (failed) options?.onFailedHospitals?.([{ value: "2", name: "בית חולים 2" }]);
        return rows;
      },
    };
  }

  test("marks the list, and names the hospital in the report, README and log", async () => {
    for (const rows of [[row("1", "a")], []]) {
      const sink = new MemorySink();
      const log: string[] = [];
      const report = await exportAll(visits(rows, true), sink, { ...clock, log: (l) => log.push(l) });
      expect(sink.json(REL)).toMatchObject({ incomplete: true, failedHospitals: ["בית חולים 2"], data: rows });
      expect(report.incomplete).toEqual([{ where: REL, failedHospitals: ["בית חולים 2"] }]);
      expect(report.problems).toMatchObject([{ where: REL, what: expect.stringContaining("בית חולים 2") }]);
      expect(log).toContain("  not complete: could not read בית חולים 2");
      const readme = sink.files.get("README.md") as string;
      expect(readme).toContain("## Lists that are not complete");
      expect(readme).toContain(`- \`${REL}\`: these hospitals could not be read in full: בית חולים 2.`);
      expect(readme).not.toContain("every request was answered");
      expect(readme).not.toContain("page limit");
    }
  });

  test("a rerun keeps the failed hospital's earlier rows, once each", async () => {
    const sink = new MemorySink();
    await exportAll(visits([row("1", "a"), row("2", "b"), row("2", "c")], false), sink, clock);
    expect(sink.json(REL)).not.toHaveProperty("incomplete");
    await exportAll(visits([row("1", "new"), row("2", "c")], true), sink, clock);
    expect(sink.json(REL).data).toEqual([row("1", "new"), row("2", "c"), row("2", "b")]);
  });

  test("a rerun keeps a failed hospital's row that another hospital also has", async () => {
    const sink = new MemorySink();
    const same = (hospital: string) => ({ ...row(hospital, "a"), cells: ["a"] });
    await exportAll(visits([same("1"), same("2")], false), sink, clock);
    await exportAll(visits([same("1")], true), sink, clock);
    expect(sink.json(REL).data).toEqual([same("1"), same("2")]);
  });

  test("a rerun with no rows keeps the previous data, marks the list and names the hospital", async () => {
    const sink = new MemorySink();
    await exportAll(visits([row("1", "a"), row("2", "b")], false), sink, clock);
    const earlier = sink.json(REL);
    const report = await exportAll(visits([], true), sink, clock);
    expect(sink.json(REL)).toEqual({ ...earlier, incomplete: true, failedHospitals: ["בית חולים 2"] });
    expect(report.incomplete).toEqual([{ where: REL, failedHospitals: ["בית חולים 2"] }]);
  });
});

describe("exportAll with document lists that are not complete", () => {
  const REL = "documents/hospital_summaries/list.json";
  const doc = (hospital: string, id: number) => {
    const ref = { source: "hospital_summaries", actionUrl: `/OnlineWeb/api/SummaryLetterPdf/DoesPdfExists/2/1?docId=${id}` };
    return { source: "hospital_summaries", date: "03.05.2024", details: [`בית חולים ${hospital}`, "סיכום"], ref, refToken: encodeDocumentRef(ref) };
  };
  const saved = (...docs: ReturnType<typeof doc>[]) => docs.map(({ refToken: _token, ...row }) => row);
  /** The fixture client, with hospital summaries answering these rows and, when given, a failed hospital "2". */
  function summaries(rows: ReturnType<typeof doc>[], failed: boolean): ExportClient {
    const { client } = fakeClient();
    return {
      ...client,
      listDocuments: async (id, options) => {
        if (id !== "hospital_summaries") return client.listDocuments(id, options);
        if (failed) options?.onFailedHospitals?.([{ value: "2", name: "בית חולים 2" }]);
        return rows;
      },
    };
  }

  test("marks the list and names the hospital in the report, README and problems", async () => {
    const sink = new MemorySink();
    const report = await exportAll(summaries([doc("1", 1)], true), sink, clock);
    expect(sink.json(REL)).toMatchObject({ incomplete: true, failedHospitals: ["בית חולים 2"] });
    expect(report.incomplete).toEqual([{ where: REL, failedHospitals: ["בית חולים 2"] }]);
    expect(sink.json("export-errors.json")).toMatchObject([{ where: REL }]);
    expect(sink.files.get("README.md")).toContain(`- \`${REL}\`: these hospitals could not be read in full: בית חולים 2.`);
  });

  test("a rerun keeps the failed hospital's earlier rows, once each", async () => {
    const sink = new MemorySink();
    await exportAll(summaries([doc("1", 1), doc("2", 2), doc("2", 3)], false), sink, clock);
    await exportAll(summaries([doc("1", 4), doc("2", 3)], true), sink, clock);
    expect(sink.json(REL).data).toEqual(saved(doc("1", 4), doc("2", 3), doc("2", 2)));
  });

  test("a rerun with no rows keeps the previous list with the marks", async () => {
    const sink = new MemorySink();
    await exportAll(summaries([doc("1", 1), doc("2", 2)], false), sink, clock);
    const earlier = sink.json(REL);
    const report = await exportAll(summaries([], true), sink, clock);
    expect(sink.json(REL)).toEqual({ ...earlier, incomplete: true, failedHospitals: ["בית חולים 2"] });
    expect(report.incomplete).toHaveLength(1);
  });

  test("a full page is marked and explained, with no command to run; no document is not a problem", async () => {
    const { client } = fakeClient();
    const sink = new MemorySink();
    const log: string[] = [];
    const report = await exportAll(
      {
        ...client,
        listDocuments: (id, options) => {
          if (id === "visit_summaries") options?.onTruncated?.({ fullPage: true, fullDays: ["03.05.2024"] });
          if (id === "form17") options?.onTruncated?.({ fullPage: true });
          return client.listDocuments(id, options);
        },
        getDocument: () => Promise.reject(new UpstreamError("NO_DOCUMENT", 200)),
      },
      sink,
      { ...clock, log: (l) => log.push(l) },
    );
    expect(report.problems).toEqual([]);
    expect(report.truncated).toEqual([
      { where: "documents/visit_summaries/list.json", fullPage: true, fullDays: ["03.05.2024"] },
      { where: "documents/form17/list.json", fullPage: true },
    ]);
    expect(sink.json("documents/visit_summaries/list.json")).toMatchObject({ truncated: true, fullPage: true, fullDays: ["03.05.2024"] });
    expect(log).toContain("  not complete: may be more: a full page of 10 rows on 03.05.2024");
    const readme = sink.files.get("README.md") as string;
    expect(readme).toContain("- `documents/visit_summaries/list.json`: may be more: a full page of 10 rows on 03.05.2024.");
    expect(readme).toContain("- `documents/form17/list.json`: may be more: a full page of 10 rows.");
    expect(readme).toContain("Check Clalit Online.");
    expect(readme).not.toContain("page limit");
    expect(readme).not.toContain("packages/cli/src/main.ts");
  });
});

describe("exportAll with lists that are empty without confirmation", () => {
  /** The fixture client, with these lists answering no rows that nothing confirms. */
  function unconfirmed(): ExportClient {
    const { client } = fakeClient();
    const none = async (options?: { onUnconfirmedEmpty?: () => void }) => {
      options?.onUnconfirmedEmpty?.();
      return [];
    };
    return {
      ...client,
      listLabs: none,
      listLabOrders: none,
      listRecords: (_id, options) => none(options),
      listDocuments: (_id, options) => none(options),
    };
  }
  const LISTS = ["labs/list.json", "lab-orders/list.json", "records/diagnoses/list.json", "documents/form17/list.json"];

  test("a first run writes the flag, and names the lists in the report and README", async () => {
    const sink = new MemorySink();
    const report = await exportAll(unconfirmed(), sink, clock);
    for (const rel of LISTS) {
      expect(sink.json(rel)).toMatchObject({ emptyUnconfirmed: true, data: [] });
      expect(report.unconfirmed).toContain(rel);
    }
    expect(sink.files.get("README.md")).toContain("## Lists that came back empty without confirmation");
  });

  test("a rerun keeps the older list, and a later good run removes the flag", async () => {
    const sink = new MemorySink();
    await exportAll(fakeClient().client, sink, clock);
    const earlier = LISTS.map((rel) => sink.json(rel).data);
    const report = await exportAll(unconfirmed(), sink, clock);
    LISTS.forEach((rel, i) => {
      expect(sink.json(rel).data).toEqual(earlier[i]);
      if (earlier[i].length) expect(sink.json(rel)).not.toHaveProperty("emptyUnconfirmed");
      expect(report.unconfirmed).toContain(rel);
    });
    const fresh = new MemorySink();
    await exportAll(unconfirmed(), fresh, clock);
    await exportAll(fakeClient().client, fresh, clock);
    for (const rel of LISTS) expect(fresh.json(rel)).not.toHaveProperty("emptyUnconfirmed");
  });

  test("a current-only export says the expired prescriptions were left out", async () => {
    const sink = new MemorySink();
    await exportAll(fakeClient().client, sink, { ...clock, includeExpired: false });
    expect(sink.json("prescriptions/list.json")).toMatchObject({ expiredLeftOut: true });
  });
});

describe("exportAll: when an empty list replaces an earlier one", () => {
  const RX = "prescriptions/list.json";
  const LABS = "labs/list.json";
  const ORDERS = "lab-orders/list.json";
  const DOCS = "documents/visit_summaries/list.json";
  const RECORDS = "records/imaging_clinics/list.json";

  /** The fixture client, every list answering empty and confirmed. */
  function none(): ExportClient {
    const { client } = fakeClient();
    const empty = async () => [];
    return { ...client, listLabs: empty, listPrescriptions: empty, listLabOrders: empty, listDocuments: empty, listRecords: empty };
  }

  async function withData() {
    const sink = new MemorySink();
    await exportAll(fakeClient().client, sink, clock);
    for (const rel of [LABS, RX, ORDERS, DOCS, RECORDS]) expect(sink.json(rel).data.length).toBeGreaterThan(0);
    return sink;
  }

  test("a confirmed empty list replaces the earlier one when nothing was narrowed", async () => {
    const sink = await withData();
    const report = await exportAll(none(), sink, clock);
    for (const rel of [LABS, RX, ORDERS, DOCS, RECORDS]) expect(sink.json(rel).data).toEqual([]);
    expect(report.problems).toEqual([]);
  });

  test("unconfirmed empty labs and lab orders, and a prescriptions page that was not understood, change nothing", async () => {
    const sink = await withData();
    const before = [LABS, RX, ORDERS].map((rel) => sink.files.get(rel));
    const unsure = async (options?: { onUnconfirmedEmpty?: () => void }) => {
      options?.onUnconfirmedEmpty?.();
      return [];
    };
    const shape = () => Promise.reject(new ParseError("PRESCRIPTIONS_LIST_SHAPE"));
    const report = await exportAll({ ...none(), listLabs: unsure, listLabOrders: unsure, listPrescriptions: shape }, sink, clock);
    expect([LABS, RX, ORDERS].map((rel) => sink.files.get(rel))).toEqual(before);
    expect(report.problems.map((p) => p.where).sort()).toEqual([LABS, ORDERS, RX].sort());
  });

  test.each([{ fromDate: "01.01.2026" }, { toDate: "01.01.2026" }])("a narrowed run (%j) keeps labs, documents and records, and says why", async (range) => {
    const sink = await withData();
    const before = [LABS, DOCS, RECORDS].map((rel) => sink.files.get(rel));
    const had = sink.json(DOCS).data.length;
    const report = await exportAll(none(), sink, { ...clock, ...range });
    expect([LABS, DOCS, RECORDS].map((rel) => sink.files.get(rel))).toEqual(before);
    expect(report.problems.map((p) => p.where).sort()).toEqual([DOCS, LABS, "records/hospital_labs/list.json", RECORDS].sort());
    expect(report.problems.find((p) => p.where === DOCS)!.what).toBe(`not replaced: a narrower range was asked for (--from/--to), so finding no rows does not cover the previous list of ${had} rows; it is kept`);
    expect(report.unconfirmed).toEqual([]);
    expect(sink.json(DOCS)).not.toHaveProperty("emptyUnconfirmed");
    // Lab orders have no range.
    expect(sink.json(ORDERS).data).toEqual([]);
    expect(sink.files.get("README.md")).toContain("`list.json` is from an earlier export");
    expect(sink.files.get("README.md")).not.toContain("laboratory results from");
  });

  test("a current-only run keeps the earlier prescriptions, and the README does not say they leave expired ones out", async () => {
    const sink = await withData();
    const before = sink.files.get(RX);
    const report = await exportAll(none(), sink, { ...clock, includeExpired: false, only: ["prescriptions"] });
    expect(sink.files.get(RX)).toBe(before);
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]!.what).toContain("--current-only");
    const readme = sink.files.get("README.md") as string;
    expect(readme).not.toContain("expired ones left out (");
    expect(readme).toContain("is from that export");
  });

  test("narrowed and unconfirmed keeps the list for the unconfirmed reason; narrowed with no earlier file writes the empty list", async () => {
    const sink = await withData();
    const unsure = async (_id: string, options?: { onUnconfirmedEmpty?: () => void }) => {
      options?.onUnconfirmedEmpty?.();
      return [];
    };
    const report = await exportAll({ ...none(), listRecords: unsure }, sink, { ...clock, fromDate: "01.01.2026", only: ["imaging_clinics"] });
    expect(report.problems[0]!.what).toContain("the previous list is kept");
    expect(report.unconfirmed).toEqual([RECORDS]);

    const fresh = new MemorySink();
    const first = await exportAll(none(), fresh, { ...clock, fromDate: "01.01.2026", includeExpired: false });
    for (const rel of [LABS, RX, DOCS, RECORDS]) expect(fresh.json(rel).data).toEqual([]);
    expect(first.problems).toEqual([]);
    await exportAll(fakeClient().client, fresh, clock);
    expect(fresh.json(RX).data.length).toBeGreaterThan(0);
  });

  test("a lab order that cannot be read is filed and the export goes on", async () => {
    const { client } = fakeClient();
    const sink = new MemorySink();
    const report = await exportAll({ ...client, getLabOrder: () => Promise.reject(new ParseError("LIST_PART_MISSING")) }, sink, clock);
    expect(report.problems.every((p) => p.where.startsWith("lab-orders/details/"))).toBe(true);
    expect(report.problems.length).toBeGreaterThan(0);
    expect(sink.files.has(RECORDS)).toBe(true);
  });
});
