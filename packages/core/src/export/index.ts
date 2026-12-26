/**
 * Export everything this client can read into one folder, so a member keeps a copy of their records
 * and can hand it whole to an assistant, a spreadsheet, or a database — instead of asking the MCP for
 * one record at a time while the session lasts.
 *
 * The folder's layout is modeled on the one Health Records Export for Maccabi writes
 * (https://github.com/RoniRachmani/health-records-export-for-maccabi): a folder per section,
 * `list.json` for the list, one file per record under `details/`, documents under `files/`, and at
 * the root a `README.md` that is the export's own data dictionary, `export-errors.json` for what
 * failed, and `CLAUDE.md` / `AGENTS.md` pointing at the README. Every record is wrapped with where it came from and when.
 *
 * Reads only through the readers, so the owner-scope rules hold: refs come from the owner's own lists.
 * Requests are paced; an item that fails is filed and the export goes on; an ended session stops it,
 * and what was collected stays. A rerun into the same folder writes nothing it already has.
 */
import { createHash } from "node:crypto";
import { ClalitError, ReauthenticationRequired } from "../errors.js";
import { DOCUMENT_SOURCES } from "../documents/sources.js";
import type { ClalitDocument, DocumentListItem } from "../documents/types.js";
import { ALL_RECORD_SOURCES } from "../records/sources.js";
import type { FailedHospital, RecordDocument, RecordRow } from "../records/types.js";
import type { LabDocument, LabResultDetail } from "../labs/types.js";
import type { LabOrderDetail } from "../lab-orders/types.js";
import type { PrescriptionListItem } from "../prescriptions/types.js";
import type { ListedLab, ListedLabOrder } from "../readers.js";
import { cutNote, cutSummary, expiredFields, unconfirmedFields, type Truncation } from "../truncation.js";
import { PACKAGE_VERSION } from "../version.js";

/** What the export reads: the readers' list and detail calls, nothing that writes. */
export interface ExportClient {
  listLabs(options?: { fromDate?: string; toDate?: string; onTruncated?: (cut: Truncation) => void; onUnconfirmedEmpty?: () => void }): Promise<ListedLab[]>;
  getLabResult(refOrToken: string): Promise<LabResultDetail>;
  getLabDocument(refOrToken: string): Promise<LabDocument>;
  listPrescriptions(options?: { includeExpired?: boolean; onTruncated?: (cut: Truncation) => void }): Promise<PrescriptionListItem[]>;
  listLabOrders(options?: { onTruncated?: (cut: Truncation) => void; onUnconfirmedEmpty?: () => void }): Promise<ListedLabOrder[]>;
  getLabOrder(refOrToken: string): Promise<LabOrderDetail>;
  listDocuments(sourceId: string, options?: { fromDate?: string; toDate?: string; onTruncated?: (cut: Truncation) => void; onFailedHospitals?: (failed: FailedHospital[]) => void; onUnconfirmedEmpty?: () => void }): Promise<DocumentListItem[]>;
  getDocument(refOrToken: string): Promise<ClalitDocument>;
  listRecords(sourceId: string, options?: { fromDate?: string; toDate?: string; onPage?: (rows: RecordRow[]) => Promise<void>; onTruncated?: (cut: Truncation) => void; onFailedHospitals?: (failed: FailedHospital[]) => void; onUnconfirmedEmpty?: () => void }): Promise<RecordRow[]>;
  getRecordDocument(refOrToken: string): Promise<RecordDocument>;
  getHospitalLabResult(row: { link?: string; context?: { select: string; value: string }; testNumber?: string; date?: string; section?: string }): Promise<LabResultDetail>;
}

/** Where the files go. The CLI gives a folder; tests give memory. */
export interface ExportSink {
  exists(rel: string): Promise<boolean>;
  /** A JSON file written earlier, when the sink can read it back (so an empty answer never replaces a list that had rows). */
  readJson?(rel: string): Promise<unknown>;
  putJson(rel: string, value: unknown): Promise<void>;
  putBytes(rel: string, bytes: Uint8Array): Promise<void>;
  putText(rel: string, text: string): Promise<void>;
}

export interface ExportOptions {
  /** Labs list range, `dd.MM.yyyy`; the portal's default range is short, so the export asks for a wide one. */
  fromDate?: string;
  toDate?: string;
  /** Download the PDFs: each lab result's, and every document of the document sources (default true). The lists are written either way. */
  documents?: boolean;
  /** Expired prescriptions too (default true: an archive keeps history). */
  includeExpired?: boolean;
  /** Milliseconds between requests (default 300). */
  paceMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** The family member the client reads for, named in the README. Omitted for the signed-in person. */
  member?: string;
  /** Progress lines: section names, counts; never a value. */
  log?: (line: string) => void;
  /**
   * Only these sections: `labs`, `prescriptions`, `lab-orders`, a document source id, a record source id.
   * Everything else is left as it is on disk. Default: everything.
   */
  only?: string[];
}

export interface ExportProblem {
  where: string;
  what: string;
  at: string;
}

/** A list that stopped at the page limit, or filled a page that cannot be split: not a failure, but maybe not the whole history. */
export interface ExportTruncation extends Truncation {
  where: string;
}

/** A list without all the rows of some hospitals, because their search failed. */
export interface ExportIncomplete {
  where: string;
  failedHospitals: string[];
}

export interface ExportReport {
  /** Files written or kept, per top folder. */
  folders: Record<string, number>;
  problems: ExportProblem[];
  /** Lists that are, or may be, not complete: stopped at the page limit, or a full page that cannot be split. */
  truncated: ExportTruncation[];
  /** Lists that are not complete: some hospitals could not be read. Also in `problems`. */
  incomplete: ExportIncomplete[];
  /** Lists that came back empty with nothing to confirm it (the list's path), an earlier list kept or not. */
  unconfirmed: string[];
  /** Lab results the portal offers no PDF for: skipped, not failures. */
  withoutDocument: number;
  /** True when the session ended before the export finished; what was collected is kept. */
  stopped: boolean;
}

export const EXPORT_LAYOUT = 1;
export const DEFAULT_FROM_DATE = "01.01.1990";

/** The name of the export folder for a run on this day, in Israel's calendar. */
export function exportName(now: number, member?: string): string {
  return ["clalit-export", safeTitle(member), israelDate(now)].filter(Boolean).join("-");
}

export function israelDate(now: number): string {
  return new Date(now).toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" });
}

/** `15/03/2025`, `15.03.2025` or `20250315` → `2025-03-15`; anything else is kept as given. */
export function isoDate(s: string | undefined): string {
  if (!s) return "undated";
  const dmy = s.match(/^(\d{2})[./](\d{2})[./](\d{4})/);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  const ymd = s.match(/^(\d{4})-?(\d{2})-?(\d{2})$/);
  if (ymd) return `${ymd[1]}-${ymd[2]}-${ymd[3]}`;
  return s.replace(/[^\w.-]+/g, "-");
}

/** A title fit for a file name: letters of any script, digits, `.` and `-`; everything else becomes `-`. */
export function safeTitle(s: string | undefined, max = 60): string {
  if (!s) return "";
  const t = s
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}.-]+/gu, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return t.length > max ? t.slice(0, max).replace(/[-.]+$/, "") : t;
}

/** First 8 hex of sha256 over the parts: a stable, short id for a record the site names only by an opaque ref. */
export function shortHash(...parts: string[]): string {
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 8);
}

/** refToken is a session token for `--ref`; it is dead once the session ends, so the archive keeps only `ref`. */
function withoutToken<T extends { refToken?: string }>({ refToken: _token, ...row }: T): Omit<T, "refToken"> {
  return row;
}

function stem(...parts: (string | undefined)[]): string {
  return parts.filter(Boolean).join("_");
}

/** What a result says, without what the portal issues anew on each render (its ref, the history link's query). */
function resultContent(detail: Partial<LabResultDetail> | undefined): string {
  if (!detail) return "";
  const { title, date, time, testNumber, analytes, notes } = detail;
  return JSON.stringify([title, date, time, testNumber, analytes?.map(({ compare: _compare, ...a }) => a), notes]);
}

export async function exportAll(client: ExportClient, sink: ExportSink, options: ExportOptions = {}): Promise<ExportReport> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pace = options.paceMs ?? 300;
  const log = options.log ?? (() => undefined);
  const documents = options.documents ?? true;
  const folders: Record<string, number> = {};
  const problems: ExportProblem[] = [];
  const truncated: ExportTruncation[] = [];
  const incomplete: ExportIncomplete[] = [];
  const unconfirmed: string[] = [];
  /** What a fresh `list.json` carries when nothing confirms it is empty. */
  const noteEmpty = (where: string, flag: boolean) => {
    if (!flag) return;
    unconfirmed.push(where);
    log("  empty, but not confirmed: this does not mean there are none");
  };
  const startedAt = new Date(now()).toISOString();
  const fromDate = options.fromDate ?? DEFAULT_FROM_DATE;
  const toDate = options.toDate ?? israelDate(now()).split("-").reverse().join(".");

  const wrap = (kind: string, data: unknown, extra: Record<string, unknown> = {}) => ({
    source: "clalit-mcp",
    kind,
    ...extra,
    fetched_at: new Date(now()).toISOString(),
    data,
  });
  const count = (rel: string) => {
    const top = rel.split("/")[0]!;
    folders[top] = (folders[top] ?? 0) + 1;
  };
  const problem = (where: string, e: unknown) => {
    problems.push({ where, what: (e instanceof Error ? e.message : String(e)).slice(0, 300), at: new Date(now()).toISOString() });
  };
  /** The fields a cut list's `list.json` carries. */
  const marked = (cut: Truncation | undefined) => (cut ? { truncated: true, ...cut } : {});
  /** Called once the list is on disk. */
  const noteCut = (where: string, cut: Truncation | undefined) => {
    if (!cut) return;
    truncated.push({ where, ...cut });
    log(`  not complete: ${cutSummary(cut, listKind(where))}`);
  };
  /** Called also when the previous list was kept: the hospitals were not read either way. */
  const noteFailed = (where: string, failed: FailedHospital[]) => {
    if (!failed.length) return;
    const names = failed.map((h) => h.name);
    incomplete.push({ where, failedHospitals: names });
    problem(where, `not complete: could not read these hospitals: ${names.join(", ")}`);
    log(`  not complete: could not read ${names.join(", ")}`);
  };
  /**
   * The rows plus those an earlier run read from the hospitals that failed now: a rerun must not drop them.
   * `key` tells rows apart; `ofFailed` says whether an earlier row is one of a failed hospital's.
   */
  const withEarlierRows = async <T>(rel: string, rows: T[], failed: FailedHospital[], key: (row: T) => string, ofFailed: (row: T) => boolean): Promise<T[]> => {
    if (!failed.length || !sink.readJson || !(await sink.exists(rel))) return rows;
    const previous = (await sink.readJson(rel).catch(() => undefined)) as { data?: unknown } | undefined;
    if (!Array.isArray(previous?.data)) return rows;
    const read = new Set(rows.map(key));
    const earlier = (previous.data as Array<T | null>).filter((row): row is T => !!row && ofFailed(row) && !read.has(key(row)));
    return [...rows, ...earlier];
  };
  /** What a list's `list.json` says about hospitals that could not be read. */
  const unreadMarks = (failed: FailedHospital[]) => (failed.length ? { incomplete: true, failedHospitals: failed.map((h) => h.name) } : undefined);
  const putJson = async (rel: string, value: unknown) => {
    await sink.putJson(rel, value);
    count(rel);
  };
  let stopped = false;
  let withoutDocument = 0;
  const wanted = (id: string) => !options.only || options.only.includes(id);
  // Asked of `options`: the local dates are always filled.
  const dateRange = options.fromDate !== undefined || options.toDate !== undefined ? "--from/--to" : undefined;
  /** Lists kept from an earlier run because this one asked for less: the README must not describe them with this run's options. */
  const keptNarrower = new Set<string>();
  /**
   * Writes a list, unless it came back empty where an earlier run had rows and either nothing confirms "none"
   * (`unconfirmed`, or `marks`: what this run could not read) or this run asked for less (`narrower`, the option
   * that did): a portal hiccup or a narrow question must not erase an archive. A kept list gets the marks too.
   */
  const putList = async (rel: string, rows: unknown[], value: unknown, { marks, unconfirmed: unsure, narrower }: { marks?: Record<string, unknown> | undefined; unconfirmed?: boolean; narrower?: string | undefined }): Promise<boolean> => {
    if (rows.length === 0 && (marks || unsure || narrower) && sink.readJson && (await sink.exists(rel))) {
      const previous = (await sink.readJson(rel).catch(() => undefined)) as { data?: unknown[] } | undefined;
      if (Array.isArray(previous?.data) && previous.data.length > 0) {
        if (marks) await sink.putJson(rel, { ...previous, ...marks });
        count(rel);
        const had = previous.data.length;
        if (marks || unsure) problem(rel, `the portal answered with no rows where the previous run had ${had}; the previous list is kept`);
        else {
          keptNarrower.add(rel);
          problem(rel, `not replaced: a narrower range was asked for (${narrower}), so finding no rows does not cover the previous list of ${had} rows; it is kept`);
        }
        return false;
      }
    }
    await putJson(rel, value);
    return true;
  };

  try {
    // ---- labs ----
    if (!wanted("labs")) log("labs: skipped (--only)");
    else {
    log("labs");
    let labs: ListedLab[] = [];
    let archived: Omit<ListedLab, "refToken">[] = [];
    try {
      let cut: Truncation | undefined;
      let empty = false;
      labs = await client.listLabs({ fromDate, toDate, onTruncated: (c) => { cut = c; }, onUnconfirmedEmpty: () => { empty = true; } });
      archived = labs.map(withoutToken);
      noteEmpty("labs/list.json", empty);
      if (await putList("labs/list.json", archived, wrap("lab-list", archived, { range: { fromDate, toDate }, ...marked(cut), ...unconfirmedFields(empty) }), { unconfirmed: empty, narrower: dateRange })) {
        log(`  ${labs.length} results listed (${fromDate} – ${toDate})`);
        noteCut("labs/list.json", cut);
      }
    } catch (e) {
      if (e instanceof ReauthenticationRequired) throw e;
      problem("labs/list.json", e);
      labs = [];
    }
    const seen = new Set<string>();
    for (let i = 0; i < labs.length; i++) {
      const item = labs[i]!;
      if (!item.hasDetail || !item.refToken) continue;
      const id = shortHash(item.ref.s, item.ref.d, item.ref.ls);
      let name = stem(isoDate(item.date), id, safeTitle(item.name));
      if (seen.has(name)) name += "-" + i;
      seen.add(name);
      const rel = `labs/details/${name}.json`;
      let detail: LabResultDetail | undefined;
      if (await sink.exists(rel)) {
        count(rel);
      } else {
        try {
          await sleep(pace);
          detail = await client.getLabResult(item.refToken);
          await putJson(rel, wrap("lab-result", detail, { list: archived[i] }));
        } catch (e) {
          if (e instanceof ReauthenticationRequired) throw e;
          problem(rel, e);
          // A page that is not recognised may still offer the PDF, then the only way to read the result.
          if (!(e instanceof ClalitError && e.code === "LAB_DETAIL_SHAPE")) continue;
        }
      }
      if (documents) {
        const pdf = `labs/files/${name}.pdf`;
        if (await sink.exists(pdf)) {
          count(pdf);
        } else if (detail && !detail.hasDocument) {
          // The portal offers no PDF for this result: nothing to fetch, and not a failure.
          withoutDocument += 1;
        } else {
          try {
            await sleep(pace);
            const doc = await client.getLabDocument(item.refToken);
            await sink.putBytes(pdf, doc.bytes);
            count(pdf);
          } catch (e) {
            if (e instanceof ReauthenticationRequired) throw e;
            // On a rerun the detail is on disk and was not read again; the reader says there is no PDF.
            if (e instanceof ClalitError && e.code === "NO_DOCUMENT") withoutDocument += 1;
            else problem(pdf, e);
          }
        }
      }
      if ((i + 1) % 10 === 0 || i === labs.length - 1) log(`  ${i + 1}/${labs.length}`);
    }
    if (withoutDocument) log(`  ${withoutDocument} ${withoutDocument === 1 ? "result has" : "results have"} no PDF on the portal (not an error)`);
    }

    // ---- prescriptions ----
    if (wanted("prescriptions")) {
    log("prescriptions");
    try {
      await sleep(pace);
      let cut: Truncation | undefined;
      const includeExpired = options.includeExpired ?? true;
      const rx = await client.listPrescriptions({ includeExpired, onTruncated: (c) => { cut = c; } });
      // The reader throws for an empty list without the portal's mark, so an empty one here is confirmed.
      const narrower = includeExpired ? undefined : "--current-only leaves expired prescriptions out";
      if (await putList("prescriptions/list.json", rx, wrap("prescription-list", rx, { ...marked(cut), ...expiredFields(includeExpired) }), { narrower })) {
        log(`  ${rx.length} prescriptions`);
        noteCut("prescriptions/list.json", cut);
      }
    } catch (e) {
      if (e instanceof ReauthenticationRequired) throw e;
      problem("prescriptions/list.json", e);
    }
    }

    // ---- lab orders ----
    if (wanted("lab-orders")) {
    log("lab-orders");
    try {
      await sleep(pace);
      let cut: Truncation | undefined;
      let empty = false;
      const orders = await client.listLabOrders({ onTruncated: (c) => { cut = c; }, onUnconfirmedEmpty: () => { empty = true; } });
      const listed = orders.map(withoutToken);
      noteEmpty("lab-orders/list.json", empty);
      if (await putList("lab-orders/list.json", listed, wrap("lab-order-list", listed, { ...marked(cut), ...unconfirmedFields(empty) }), { unconfirmed: empty })) {
        log(`  ${orders.length} lab orders`);
        noteCut("lab-orders/list.json", cut);
      }
      for (const order of orders) {
        if (!order.hasDetail || !order.refToken) continue;
        const rel = `lab-orders/details/${stem(isoDate(order.issuanceDate), safeTitle(order.ref.ord, 40) || shortHash(order.ref.ord))}.json`;
        if (await sink.exists(rel)) {
          count(rel);
          continue;
        }
        try {
          await sleep(pace);
          await putJson(rel, wrap("lab-order", await client.getLabOrder(order.refToken), { list: withoutToken(order) }));
        } catch (e) {
          if (e instanceof ReauthenticationRequired) throw e;
          problem(rel, e);
        }
      }
    } catch (e) {
      if (e instanceof ReauthenticationRequired) throw e;
      problem("lab-orders/list.json", e);
    }
    }

    // ---- documents: visit summaries, hospital summaries, medical approvals, Form 17 ----
    for (const source of DOCUMENT_SOURCES) {
      if (!wanted(source.id)) continue;
      const folder = `documents/${source.id}`;
      log(source.id);
      let rows: DocumentListItem[];
      try {
        await sleep(pace);
        // Each source is searched over the whole range the portal allows; --from/--to filter labs only.
        let cut: Truncation | undefined;
        let failed: FailedHospital[] = [];
        let empty = false;
        rows = await client.listDocuments(source.id, { onTruncated: (c) => { cut = c; }, onFailedHospitals: (f) => { failed = f; }, onUnconfirmedEmpty: () => { empty = true; } });
        noteEmpty(`${folder}/list.json`, empty);
        // A document row has no `context`: its hospital is its first detail.
        const names = new Set(failed.map((h) => h.name));
        const listed = await withEarlierRows(
          `${folder}/list.json`,
          rows.map(withoutToken),
          failed,
          (row) => JSON.stringify(row.ref ? [row.ref.actionUrl, row.ref.actionData ?? ""] : [row.date ?? "", row.details]),
          (row) => names.has(row.details?.[0] ?? ""),
        );
        const unread = unreadMarks(failed);
        // Emptiness is judged on this run's rows: earlier rows of one hospital must not replace the others'.
        const written = await putList(`${folder}/list.json`, rows, wrap("document-list", listed, { title: source.title, ...marked(cut), ...unread, ...unconfirmedFields(empty) }), { marks: unread, unconfirmed: empty, narrower: dateRange });
        noteFailed(`${folder}/list.json`, failed);
        if (!written) continue;
        log(`  ${rows.length} ${rows.length === 1 ? "document" : "documents"}`);
        noteCut(`${folder}/list.json`, cut);
      } catch (e) {
        if (e instanceof ReauthenticationRequired) throw e;
        problem(`${folder}/list.json`, e);
        continue;
      }
      if (!documents) continue;
      const noPdf = rows.filter((r) => r.noDocument).length;
      if (noPdf) log(`  ${noPdf} documents have no PDF`);
      const seenDocs = new Set<string>();
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        if (!row.ref || !row.refToken) continue;
        let name = stem(isoDate(row.date), shortHash(row.ref.actionUrl, row.ref.actionData ?? ""), safeTitle(row.details.join("-")));
        if (seenDocs.has(name)) name += "-" + i;
        seenDocs.add(name);
        const pdf = `${folder}/files/${name}.pdf`;
        if (await sink.exists(pdf)) {
          count(pdf);
          continue;
        }
        try {
          await sleep(pace);
          const doc = await client.getDocument(row.refToken);
          await sink.putBytes(pdf, doc.bytes);
          count(pdf);
        } catch (e) {
          if (e instanceof ReauthenticationRequired) throw e;
          if (e instanceof ClalitError && e.code === "NO_DOCUMENT") withoutDocument += 1;
          else problem(pdf, e);
        }
        if ((i + 1) % 10 === 0 || i === rows.length - 1) log(`  ${i + 1}/${rows.length}`);
      }
    }

    // ---- records: diagnoses, sensitivities, medications, imaging, hospital visits and labs, referrals ----
    for (const source of ALL_RECORD_SOURCES) {
      if (!wanted(source.id)) continue;
      const folder = `records/${source.id}`;
      log(source.id);
      let rows: RecordRow[];
      // Rows that link to a result page (hospital labs) are read as each page of the list is rendered:
      // the portal re-issues those links on every render, so they are good only right then.
      let detailsDone = 0;
      // Every result name of this source so far: a name can repeat on a later page.
      const names = new Set<string>();
      const onPage =
        source.detail === "hospital_lab"
          ? async (pageRows: RecordRow[]) => {
              const linked = pageRows.flatMap((row) => {
                const link = row.links?.find((l) => /HospitalsLabTestDetails\.aspx/i.test(l));
                if (!link) return [];
                const testNumber = row.fields["מספר הבדיקה"] ?? "";
                const name = stem(isoDate(row.date), shortHash(row.context?.value ?? "", row.date ?? "", testNumber, row.fields["תחום המעבדה"] ?? ""), safeTitle(Object.values(row.fields).slice(0, 3).join("-")));
                return [{ row, link, testNumber, name }];
              });
              for (const { row, link, testNumber, name } of linked) {
                const base = `${folder}/details/${name}.json`;
                const saved = await sink.exists(base);
                // The name may stand for another test than the one saved under it: a row without a number (on any
                // page, in any run), a name already met on any page, or a second row of this page with its own
                // link. Only reading it can tell.
                const repeated = names.has(name);
                names.add(name);
                const shared = !testNumber || repeated || linked.some((o) => o.name === name && o.link !== link);
                if (saved && !shared) {
                  count(base);
                  continue;
                }
                try {
                  await sleep(pace);
                  const detail = await client.getHospitalLabResult({ link });
                  let rel = base;
                  if (saved) {
                    // The first of a name keeps it; a different result gets its content's hash, the same on every run.
                    const previous = (await sink.readJson?.(base).catch(() => undefined)) as { data?: LabResultDetail } | undefined;
                    const content = resultContent(detail);
                    if (resultContent(previous?.data) !== content) rel = `${folder}/details/${name}_${shortHash(content)}.json`;
                    if (rel === base || (await sink.exists(rel))) {
                      count(rel);
                      continue;
                    }
                  }
                  await putJson(rel, wrap("hospital-lab-result", detail, { list: withoutToken(row) }));
                  detailsDone++;
                } catch (e) {
                  if (e instanceof ReauthenticationRequired) throw e;
                  problem(base, saved ? `a result with this name is saved, but another test may share it and could not be read: ${e instanceof Error ? e.message : String(e)}` : e);
                }
              }
              if (detailsDone) log(`  ${detailsDone} results read so far`);
            }
          : undefined;
      try {
        await sleep(pace);
        let cut: Truncation | undefined;
        let failed: FailedHospital[] = [];
        let empty = false;
        rows = await client.listRecords(source.id, { ...(onPage ? { onPage } : {}), onTruncated: (c) => { cut = c; }, onFailedHospitals: (f) => { failed = f; }, onUnconfirmedEmpty: () => { empty = true; } });
        noteEmpty(`${folder}/list.json`, empty);
        const values = new Set(failed.map((h) => h.value));
        const listed = await withEarlierRows(
          `${folder}/list.json`,
          rows.map(withoutToken),
          failed,
          (row) => JSON.stringify([row.context?.value ?? "", row.cells, row.ref?.actionUrl ?? ""]),
          (row) => !!row.context && values.has(row.context.value),
        );
        const unread = unreadMarks(failed);
        const marks = { ...marked(cut), ...unread };
        // Emptiness is judged on this run's rows: earlier rows of one hospital must not replace the others'.
        const written = await putList(`${folder}/list.json`, rows, wrap("record-list", listed, { title: source.title, ...(source.notes ? { notes: source.notes } : {}), ...marks, ...unconfirmedFields(empty) }), { marks: unread, unconfirmed: empty, narrower: dateRange });
        noteFailed(`${folder}/list.json`, failed);
        if (!written) continue;
        log(`  ${rows.length} ${rows.length === 1 ? "row" : "rows"}`);
        noteCut(`${folder}/list.json`, cut);
      } catch (e) {
        if (e instanceof ReauthenticationRequired) throw e;
        problem(`${folder}/list.json`, e);
        continue;
      }
      if (!documents) continue;
      const seenPdfs = new Set<string>();
      const withPdf = rows.filter((r) => r.refToken && r.ref);
      for (let i = 0; i < withPdf.length; i++) {
        const row = withPdf[i]!;
        let name = stem(isoDate(row.date), shortHash(row.ref!.actionUrl, row.ref!.actionData ?? ""), safeTitle(Object.values(row.fields).slice(0, 3).join("-")));
        if (seenPdfs.has(name)) name += "-" + i;
        seenPdfs.add(name);
        const pdf = `${folder}/files/${name}.pdf`;
        if (await sink.exists(pdf)) {
          count(pdf);
          continue;
        }
        try {
          await sleep(pace);
          const doc = await client.getRecordDocument(row.refToken!);
          await sink.putBytes(pdf, doc.bytes);
          count(pdf);
        } catch (e) {
          if (e instanceof ReauthenticationRequired) throw e;
          if (e instanceof ClalitError && e.code === "NO_DOCUMENT") withoutDocument += 1;
          else problem(pdf, e);
        }
        if ((i + 1) % 10 === 0 || i === withPdf.length - 1) log(`  ${i + 1}/${withPdf.length} PDFs`);
      }
    }
  } catch (e) {
    if (!(e instanceof ReauthenticationRequired)) throw e;
    stopped = true;
    problem("session", "the Clalit session ended; what was collected is kept. Sign in again and rerun into the same folder.");
  }

  await sink.putJson("export-errors.json", problems);
  await sink.putText("README.md", readme({ member: options.member, startedAt, folders, problems, truncated, incomplete, unconfirmed, includeExpired: options.includeExpired ?? true, stopped, fromDate, toDate, documents, withoutDocument, keptNarrower }));
  await sink.putText("CLAUDE.md", "This folder's instructions are in README.md, beside this file:\n\n@README.md\n");
  await sink.putText("AGENTS.md", "Read README.md, beside this file, before anything else, and follow it: it is this folder's\ninstructions — what the export holds, what it lacks and how its records are shaped.\n");
  return { folders, problems, truncated, incomplete, unconfirmed, stopped, withoutDocument };
}

/** The kind of a cut list, for the wording: a prescription list's date is not how far back it was read. */
export function listKind(where: string): "prescriptions" | undefined {
  return where.startsWith("prescriptions/") ? "prescriptions" : undefined;
}

/** The command that reads a cut list's older rows: `--from`/`--to` of `export` reach labs only. */
function olderRowsCommand({ where, oldestDateRead }: ExportTruncation, member: string | undefined): string {
  // A prescription list's date is no `--to`: the reader of the README picks the ranges.
  const range = oldestDateRead && !listKind(where) ? ` --to ${oldestDateRead}` : "";
  // Dated, so that the next older export does not write over this one.
  const folder = `~/clalit-older-results${oldestDateRead ? `-${oldestDateRead}` : ""}`;
  const [section, source] = where.split("/");
  const command =
    section === "labs"
      ? `export --only labs${range} --out ${folder}`
      : section === "prescriptions"
        ? `prescriptions --include-expired${range} --json`
        : `records --source ${source}${range} --json`;
  // Quoted unless plainly one word: a name may hold a space or an apostrophe.
  const who = member ? ` --member ${/^[\p{L}\p{N}_-]+$/u.test(member) ? member : JSON.stringify(member)}` : "";
  return `npx tsx packages/cli/src/main.ts ${command}${who}`;
}

function incompleteSection(truncated: ExportTruncation[], incomplete: ExportIncomplete[], member: string | undefined): string {
  if (truncated.length === 0 && incomplete.length === 0) return "";
  const lines = truncated.filter((t) => !t.fullPage && !t.morePages).map((t) => {
    const command = `\`${olderRowsCommand(t, member)}\``;
    if (listKind(t.where)) return `- \`${t.where}\`: cut; ${cutNote(t.oldestDateRead, "prescriptions")}. Add \`--from\` and \`--to\` (dd.MM.yyyy) for each range to: ${command}`;
    if (!t.oldestDateRead) return `- \`${t.where}\`: no date could be read. Add \`--from\` and \`--to\` (dd.MM.yyyy) with a narrower range to: ${command}`;
    return `- \`${t.where}\`: ${cutNote(t.oldestDateRead)}. Older rows: ${command}`;
  });
  const fullLines = truncated.filter((t) => t.fullPage && !t.morePages).map((t) => `- \`${t.where}\`: ${cutSummary(t)}.`);
  const linkLines = truncated.filter((t) => t.morePages).map((t) => `- \`${t.where}\`: ${cutSummary(t)}. Check Clalit Online.`);
  const failedLines = incomplete.map(
    (i) => `- \`${i.where}\`: these hospitals could not be read in full: ${i.failedHospitals.join(", ")}. This is not "no records" there. Rows of theirs, if any, are only part or from an earlier export. Rerun the export later.`,
  );
  const cutText = lines.length
    ? `Reading stopped at the page limit while the portal had more pages. Do not present these lists as the whole history.
Run the commands below in the clalit-mcp folder (the client's own, not this export).

${lines.join("\n")}
`
    : "";
  const fullText = fullLines.length
    ? `The portal shows at most 10 rows per search, and these lists filled a page that cannot be split. They may have more
rows, which this export cannot read and a narrower range will not reach. Check Clalit Online.

${fullLines.join("\n")}
`
    : "";
  const failedText = failedLines.length
    ? `Some hospitals could not be read: a temporary fault or a page that was not understood. Do not present these lists as complete.

${failedLines.join("\n")}
`
    : "";
  return `
## Lists that are not complete

${[cutText, fullText, linkLines.length ? `These pages link to further pages that were not read.\n\n${linkLines.join("\n")}\n` : "", failedText].filter(Boolean).join("\n")}`;
}

function readme(r: { member: string | undefined; startedAt: string; folders: Record<string, number>; problems: ExportProblem[]; truncated: ExportTruncation[]; incomplete: ExportIncomplete[]; unconfirmed: string[]; includeExpired: boolean; stopped: boolean; fromDate: string; toDate: string; documents: boolean; withoutDocument: number; keptNarrower: Set<string> }): string {
  const has = (f: string) => (r.folders[f] ?? 0) > 0;
  const failedIn = new Set(r.problems.map((p) => p.where.split("/")[0]));
  const missing = ["labs", "prescriptions", "lab-orders", "documents", "records"].filter((f) => !has(f));
  const files = (n: number | undefined) => `${n ?? 0} ${n === 1 ? "file" : "files"}`;
  const absent = missing.map((f) => `\`${f}/\`` + (failedIn.has(f) ? " (collecting it failed — see export-errors.json)" : " (nothing was listed, or not reached)")).join(", ");
  return `# Clalit health records export

> **Member:** this folder is a copy of ${r.member ? `${r.member}'s records` : "your own records"} from Clalit Online (e-services.clalit.co.il), made by
> clalit-mcp. Open the whole folder in an AI assistant to ask about it; keep it somewhere safe — it is not encrypted.
> Anything you open in an AI assistant is sent to its provider and handled under that provider's privacy terms.

Exported ${israelDate(Date.parse(r.startedAt))} by clalit-mcp ${PACKAGE_VERSION}, export layout ${EXPORT_LAYOUT}; everything here is the record of ${r.member ? `the family member ${r.member}` : "the person who signed in"}.
${r.stopped ? "\n**This export was cut short**: the session ended before it finished. What is here is complete for the files it holds; the rest was not collected.\n" : ""}${incompleteSection(r.truncated, r.incomplete, r.member)}${r.unconfirmed.length ? `
## Lists that came back empty without confirmation

No rows were found, and no "no results" mark that is known. This does not mean there are none; check Clalit Online. A
\`list.json\` with rows under one of these names is from an earlier export.

${r.unconfirmed.map((w) => `- \`${w}\``).join("\n")}
` : ""}
## How to read this export

- Every JSON file is a record as this client parsed it from the portal's page, wrapped with \`source\`, \`kind\`,
  \`fetched_at\` (UTC) and \`data\`. \`result\`, \`referenceRange\` and \`notes\` are the portal's text; \`value\`,
  \`units\`, \`rangeMin\`, \`rangeMax\` and \`flag\` are parsed from it.
- Dates in the records are \`dd.MM.yyyy\`, as the portal shows them; file names use \`yyyy-mm-dd\`.
- Cite the file a fact comes from. Say plainly when something needs a doctor; this is a copy of records, not advice.

## What is here
${has("labs") ? `
**\`labs/\`** · ${files(r.folders.labs)} — laboratory results${r.keptNarrower.has("labs/list.json") ? `. \`list.json\` is from an earlier export: this run asked for a
narrower range and found no rows. It is the results list` : ` from ${r.fromDate} to ${r.toDate} (the range asked of the
portal; the portal's own default is far shorter). \`list.json\` is ${r.truncated.some((t) => t.where === "labs/list.json") ? 'the results list as far as it was read, not every row (see "Lists that are not complete")' : "every row of the results list"}`} (\`data[]\`: \`date\`,
\`name\` (the lab section), \`doctor\`, \`testNumber\`, \`summary\`, \`hasDetail\`, \`ref\`).
\`details/<date>_<id>_<name>.json\` is one result:
\`data.analytes[]\` with \`name\`, \`result\` (the text as shown, unit included: \`113 %\`, \`0.52 Negative\`, \`FEW\`),
\`value\` (its leading number), \`units\`, \`qualifier\` when present, \`referenceRange\`, \`rangeMin\`/\`rangeMax\` (numbers),
\`flag\` (\`L\` or \`H\` only; a range can have one side, \`≤5\` or \`≥3\`, with only \`rangeMax\` or \`rangeMin\`;
\`value\` and \`flag\` are absent when the number is ambiguous, such as \`1,023\`: read \`result\`, and do not take a missing
flag to mean normal), and \`turnaround\`, \`explanation\`, \`compare\` when the page has them; \`data.date\`,
\`data.time\`, \`data.testNumber\` from the header, \`data.notes[]\` the lab's remarks, \`list\` the row it came from.${r.documents ? ` \`files/<same name>.pdf\` is the portal's own PDF of the result where it offers one${r.withoutDocument ? ` (${r.withoutDocument} ${r.withoutDocument === 1 ? "result has" : "results have"} none)` : ""}; a result without one says \`hasDocument: false\` in its detail, and that is not an error.` : ""}` : ""}
${has("prescriptions") ? `
**\`prescriptions/\`** · ${files(r.folders.prescriptions)} — \`list.json\`: prescriptions with their medicines
(\`prescriptionNo\`, \`prescriberName\` when shown, \`medicines[]\` with \`medicineId\`, \`medicineName\`, \`medicineFormName\`,
\`medicineStartDate\`), ${r.keptNarrower.has("prescriptions/list.json") ? "as an earlier export wrote them: \`list.json\` is from that export, as this run asked for current ones only and found none" : r.includeExpired ? "expired ones included" : "expired ones left out (not asked for; export again without --current-only)"}. A prescription says what was prescribed, not what is taken.` : ""}
${has("lab-orders") ? `
**\`lab-orders/\`** · ${files(r.folders["lab-orders"])} — \`list.json\`: referrals for laboratory tests (\`issuanceDate\`,
\`referer\`, \`validTo\`); \`details/\`: the tests each order lists (\`data.items[]\`).` : ""}
${has("documents") ? `
**\`documents/\`** · ${files(r.folders.documents)} — one folder per portal source, each with \`list.json\` (\`data[]\`: \`date\`,
\`details[]\` — the row's cells as shown: doctor, specialty, hospital, type…) and${r.documents ? " \`files/<date>_<id>_<details>.pdf\`, the portal's own PDF of each (a row with \`noDocument: true\` exists, but the page offers no PDF for it)" : " no PDFs (--no-documents)"}:
\`visit_summaries/\` סיכומי ביקור רפואה יועצת (specialist visit summaries), \`hospital_summaries/\` סיכומים מבתי חולים
(hospital discharge and summary letters; the first detail is the hospital), \`medical_approvals/\` אישורים רפואיים
(medical certificates and approvals), \`form17/\` התחייבויות — Form 17 commitments, which the portal keeps for one year only.
The PDFs are the clinical text; \`list.json\` only says which exist.` : ""}
${has("records") ? `
**\`records/\`** · ${files(r.folders.records)} — one folder per portal page, each with \`list.json\` (\`data[]\`: \`date\`, \`fields\` — the
row's cells keyed by the portal's own Hebrew column headers, \`cells\` in column order, \`items\` for a referral's services,
\`links\` when a row points at a detail page) and, where the portal offers one, \`files/<date>_<id>_<fields>.pdf\`:
\`diagnoses/\` האבחנות שלי, \`sensitivities/\` הרגישויות שלי (allergies and reactions), \`chronic_medications/\` תרופות קבועות
(the regular medication list), \`medicines_purchased/\` תרופות שנקנו (pharmacy purchases since 08.2008 — what was actually
dispensed), \`medication_approvals/\` אישורי תרופות, \`imaging_clinics/\` · \`imaging_hospitals/\` · \`imaging_external/\` פענוחי
דימות (imaging reports; the PDF is the radiologist's text), \`hospital_visits/\` ביקורים בבתי החולים של כללית, \`hospital_labs/\`
בדיקות מעבדה מבתי חולים (hospital lab tests, separate from \`labs/\`; \`details/\` holds each draw's analytes in the same shape as
\`labs/details/\`), \`referrals/\` הפניות (the last year only; the PDF is the referral), \`appointments/\` תורים עתידיים (the next
appointments: date, time, doctor or service), \`recommendations/\` המלצות רפואיות (the portal's own preventive-care recommendations
for this member, with their text), \`vaccinations/\` החיסונים שעשיתי and \`blood_type/\` סוג הדם (from the endpoints the portal's
own pages read; keys are the portal's field names).
Each \`list.json\` carries the portal's own \`notes\` on what that page leaves out.` : ""}
${missing.length ? `\nThis export has no ${absent}.\n` : ""}
## What is not here

Family-doctor visit notes (the portal exposes only specialist summaries), the images behind imaging reports (only the
radiologist's report), records from non-Clalit hospitals, and anything the portal marks sensitive or confidential: not here.
An absence here is not an absence in your history.

## What this export failed to collect

${r.problems.length ? `A list named here was not read, or not in full; that does not mean there is nothing on record. A \`list.json\` left from an earlier run is older than this export.

${r.problems.map((p) => `- \`${p.where}\`: ${p.what}`).join("\n")}` : "Nothing: every request was answered."}

\`export-errors.json\` holds the same list.
`;
}
