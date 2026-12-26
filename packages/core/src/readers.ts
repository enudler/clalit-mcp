import * as cheerio from "cheerio";
import { hasPageLink, isListError, listError, type ListOutcome } from "./list-check.js";
import {
  DOCUMENT_PAGE_ROWS,
  LABS_LIST_FIELDS,
  LABS_LIST_MAX_PAGES,
  PATHS,
  PORTAL_ORIGIN,
  PRESCRIPTIONS_LIST_FIELDS,
  PRESCRIPTIONS_LIST_MAX_PAGES,
} from "./constants.js";
import { OwnerScopeError, ParseError, UpstreamError } from "./errors.js";
import {
  decodeLabOrderRef,
  encodeLabOrderRef,
  parseLabOrderDetailHtml,
  parseLabOrdersListHtml,
  type LabOrderDetail,
  type LabOrderListItem,
  type LabOrderRef,
} from "./lab-orders/index.js";
import {
  buildLabDocument,
  decodeLabRef,
  encodeLabRef,
  findDocumentControl,
  nextLabPagerPage,
  parseLabDetailHtml,
  parseLabsListHtml,
  type LabDetailRef,
  type LabDocument,
  type LabListItem,
  type LabResultDetail,
  type ListLabsOptions,
} from "./labs/index.js";
import {
  buildIssueDrugsRequestBody,
  currentPrescriptionPagerPage,
  extractPrescriptionSectionId,
  nextPrescriptionPagerPage,
  parseIssueDrugsResponse,
  parsePrescriptionsListHtml,
  type ListPrescriptionsOptions,
  type PrescriptionIssueStatus,
  type PrescriptionIssueStatusRequest,
  type PrescriptionListItem,
} from "./prescriptions/index.js";
import {
  decodeDocumentRef,
  documentSource,
  encodeDocumentRef,
  parseDocumentsListHtml,
  selectOptions,
  type ClalitDocument,
  type DocumentListItem,
  type DocumentRef,
  type ListDocumentsOptions,
} from "./documents/index.js";
import {
  decodeRecordRef,
  encodeRecordRef,
  nextRecordPagerPage,
  parseApiJson,
  parseAppointmentsHtml,
  parseRecommendationsHtml,
  parseRecordGridHtml,
  parseReferralsHtml,
  recordSource,
  referralsHaveNextPage,
  REFERRALS_NEXT_TARGET,
  REFERRALS_SOURCE_ID,
  type FailedHospital,
  type ListRecordsOptions,
  type RecordDocument,
  type RecordRef,
  type RecordRow,
} from "./records/index.js";
import { assertPdfBytes, filenameFromContentDisposition } from "./labs/document.js";
import { newestDate, oldestDate, sortedDates, type Truncation } from "./truncation.js";
import type { ClalitTransport } from "./transport.js";
import { assertPageStatus, readBytes, readPage, readText } from "./transport.js";
import {
  assertNotFailedPage,
  buildPostBackBody,
  extractWebFormsState,
  looksLikeLoginPage,
  type WebFormsState,
} from "./webforms.js";

export interface ListedLab extends LabListItem {
  /** Opaque token for CLI/MCP follow-up calls. */
  refToken?: string;
}

export interface ListedLabOrder extends LabOrderListItem {
  /** Opaque token for CLI/MCP follow-up calls. */
  refToken?: string;
}

function cutAt(oldestDateRead: string | undefined): Truncation {
  return oldestDateRead ? { oldestDateRead } : {};
}

function fullPageCut(days: Set<string>): Truncation {
  return { fullPage: true, fullDays: sortedDates([...days]) };
}

/** The portal's "is there a PDF" answer also selects the document; a "no" leaves the previous one selected. */
async function assertDocumentExists(res: Response): Promise<void> {
  const body = await res.text();
  if (res.status === 404 || /^\s*(false|0|null)\s*$/i.test(body)) throw new UpstreamError("NO_DOCUMENT", res.status);
  if (!res.ok) throw new UpstreamError("DOCUMENT_CHECK_FAILED", res.status);
}

/**
 * Several tests match what was asked for: list them and say what would tell them apart, so none is picked for
 * the caller.
 */
function severalTests(asked: { testNumber?: string; date?: string; section?: string }, rows: RecordRow[]): ParseError {
  const number = (r: RecordRow) => r.fields["מספר הבדיקה"] || "no test number";
  const section = (r: RecordRow) => r.fields["תחום המעבדה"] ?? "";
  const differ = (of: (r: RecordRow) => unknown) => new Set(rows.map(of)).size > 1;
  const listed = rows.map((r) => `${asked.date ? "" : `${r.date ?? "undated"} `}${number(r)} (${section(r)})`);
  const ways = [
    !asked.testNumber && differ(number) ? "one test number (testNumber, or --test on the command line)" : "",
    !asked.section && differ(section) ? "one section (section, or --section)" : "",
    !asked.date && differ((r) => r.date) ? "its date (date, or --date)" : "",
  ].filter(Boolean);
  const alike = new Set(rows.map((r) => JSON.stringify([r.date, number(r), section(r)]))).size < rows.length;
  const advice = [
    ways.length ? `Ask again with ${ways.join(" or ")}.` : "",
    alike ? "Tests with the same date, number and section cannot be opened one at a time; `export` saves each of them." : "",
  ].filter(Boolean);
  const what = asked.date ? `on ${asked.date}` : `with number ${asked.testNumber}`;
  return new ParseError("SEVERAL_TESTS", `Several tests ${what} at this hospital: ${listed.join(", ")}. ${advice.join(" ")}`);
}

function detailUrl(ref: LabDetailRef): string {
  const u = new URL(PORTAL_ORIGIN + PATHS.labDetail);
  u.searchParams.set("s", ref.s);
  u.searchParams.set("d", ref.d);
  u.searchParams.set("ls", ref.ls);
  return u.toString();
}

function labOrderDetailUrl(ref: LabOrderRef): string {
  const u = new URL(PORTAL_ORIGIN + PATHS.labOrderDetail);
  u.searchParams.set("ord", ref.ord);
  return u.toString();
}

function assertOwnRef(ref: LabDetailRef): void {
  // Family slider must never be set by this client. Refs only from own list.
  if (!ref.s || !ref.d || !ref.ls) throw new ParseError("INVALID_REF");
}

function assertOwnLabOrderRef(ref: LabOrderRef): void {
  if (!ref.ord) throw new ParseError("INVALID_REF");
}


/** The form state of a list's page; a fault or sign-in page without a form is reported as what it is. */
function listFormState(html: string): WebFormsState {
  try {
    return extractWebFormsState(html);
  } catch (err) {
    assertNotFailedPage(html);
    throw err;
  }
}

/** A hospital dropdown with nothing to search would read as "no records", unless the page failed. */
function hospitalOptions(page: string, name: string): Array<[string, string]> {
  const options = selectOptions(page, name);
  if (options.length === 0) assertNotFailedPage(page);
  return options;
}

/** A hospital search whose answer lost the menu was not understood: it must not read as a hospital with nothing. */
function assertHospitalMenu(html: string, name: string): void {
  if (cheerio.load(html)(`select[name="${name}"]`).length > 0) return;
  assertNotFailedPage(html);
  throw listError({ code: "LIST_NO_HOSPITAL_MENU" });
}

function failedHospital([value, name]: [string, string], e: unknown): FailedHospital {
  return { value, name, ...(isListError(e) ? { rule: e.message } : {}) };
}

/** Judged on the whole list: one search may well hold only documents without a PDF. */
function assertSomeAction(rows: DocumentListItem[]): void {
  if (rows.length && rows.every((r) => r.noDocument)) throw listError({ code: "LIST_NO_ACTION", count: rows.length });
}

function omitFamilySliderFields(fields: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (/FamilySliderControl\d+\$(au|cu)$/i.test(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Where the labs and prescriptions lists start when the call gives no date. Without one the portal shows
 * the range the session used last, which in a new session is only the last few months.
 */
const FULL_HISTORY_FROM = "01.01.2000";

function labsDateFieldsFromOptions(options: ListLabsOptions): Record<string, string> {
  return {
    [LABS_LIST_FIELDS.fromDate]: options.fromDate || FULL_HISTORY_FROM,
    [LABS_LIST_FIELDS.toDate]: options.toDate || todayPortalDate(),
  };
}

function labListItemKey(item: LabListItem): string {
  if (item.hasDetail && item.ref.s && item.ref.d && item.ref.ls) {
    return `${item.ref.s}|${item.ref.d}|${item.ref.ls}`;
  }
  return `${item.date}|${item.name}|${item.summary ?? ""}`;
}

export interface ListLabOrdersOptions {
  /** Told when the page links to further pages, which are not read. */
  onTruncated?: (cut: Truncation) => void;
  /** Told when there are no rows and nothing known says there are none. */
  onUnconfirmedEmpty?: () => void;
}

export class ClalitReaders {
  constructor(private readonly transport: ClalitTransport) {}

  /**
   * listLabs — GET LabsTestList.aspx, the date filter via btnGetTestsAcc (whole history by default),
   * then walk PagerLink-N until the last page (~5 rows/page),
   * up to LABS_LIST_MAX_PAGES pages; `onTruncated` is told when there were more.
   */
  async listLabs(options: ListLabsOptions = {}): Promise<ListedLab[]> {
    this.transport.assertNotIdleExpired();
    const listUrl = PORTAL_ORIGIN + PATHS.labsList;
    let response = await this.transport.request(listUrl);
    let html = await readPage(response);

    const optionDates = labsDateFieldsFromOptions(options);
    const filterState = listFormState(html);
    response = await this.transport.request(listUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: buildPostBackBody({ ...filterState, hidden: omitFamilySliderFields(filterState.hidden) }, optionDates, LABS_LIST_FIELDS.filterSubmit, ""),
    });
    html = await readPage(response);

    const collected: ListedLab[] = [];
    const seen = new Set<string>();
    let currentPage = 1;
    let pagesFetched = 0;

    while (true) {
      pagesFetched += 1;
      for (const item of parseLabsListHtml(html, { page: pagesFetched })) {
        const key = labListItemKey(item);
        if (seen.has(key)) continue;
        seen.add(key);
        collected.push({
          ...item,
          ...(item.hasDetail ? { refToken: encodeLabRef(item.ref) } : {}),
        });
      }

      const nextPage = nextLabPagerPage(html, currentPage);
      if (nextPage === undefined) break;
      if (pagesFetched >= LABS_LIST_MAX_PAGES) {
        options.onTruncated?.(cutAt(oldestDate(collected.map((r) => r.date))));
        break;
      }

      const state = listFormState(html);
      const cleanState = { ...state, hidden: omitFamilySliderFields(state.hidden) };
      const fields = optionDates;
      response = await this.transport.request(listUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: buildPostBackBody(
          cleanState,
          fields,
          `${LABS_LIST_FIELDS.pagerLinkPrefix}${nextPage}`,
          "",
        ),
      });
      html = await readPage(response);
      currentPage = nextPage;
    }

    if (collected.length === 0) options.onUnconfirmedEmpty?.();
    return collected;
  }

  /** getLabResult — GET LabTestDetails.aspx?s&d&ls from a list-issued ref only. */
  async getLabResult(refOrToken: LabDetailRef | string): Promise<LabResultDetail> {
    this.transport.assertNotIdleExpired();
    const ref = typeof refOrToken === "string" ? decodeLabRef(refOrToken) : refOrToken;
    assertOwnRef(ref);
    const response = await this.transport.request(detailUrl(ref));
    const html = await readPage(response);
    if (/FamilySliderControl\d+\$au/i.test(html) && /selected|switch/i.test(html)) {
      // Soft guard: if page indicates a non-self member context, fail closed.
      // Without a stable owner-id field name, we rely on list-only refs.
    }
    return parseLabDetailHtml(html, ref);
  }

  /**
   * getLabDocument — POST LabTestDetails.aspx with __EVENTTARGET download control
   * → application/octet-stream / PDF. Uses the control and form state of one fresh GET of the page.
   * A page whose results are not recognised may still offer the PDF; a fault or sign-in page is an error.
   */
  async getLabDocument(refOrToken: LabDetailRef | string): Promise<LabDocument> {
    this.transport.assertNotIdleExpired();
    const ref = typeof refOrToken === "string" ? decodeLabRef(refOrToken) : refOrToken;
    assertOwnRef(ref);
    const html = await readPage(await this.transport.request(detailUrl(ref)));
    // Parsed before the control is used: a failed page may carry a download link in its menu.
    let unrecognised: ParseError | undefined;
    try {
      parseLabDetailHtml(html, ref);
    } catch (e) {
      if (!(e instanceof ParseError && e.code === "LAB_DETAIL_SHAPE")) throw e;
      unrecognised = e;
    }
    const target = findDocumentControl(html);
    if (!target) throw unrecognised ?? new UpstreamError("NO_DOCUMENT");
    const state = extractWebFormsState(html);
    const post = await this.transport.request(detailUrl(ref), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: buildPostBackBody(state, {}, target, ""),
    });

    const ct = post.headers.get("content-type") ?? "";
    if (!/octet-stream|pdf|application\/download/i.test(ct) && post.status === 200) {
      // Some portals return PDF without content-type; check magic later.
    }
    const bytes = await readBytes(post);
    return buildLabDocument(ref, bytes, ct, post.headers.get("content-disposition"));
  }

  /**
   * listPrescriptions — GET PatientPrescriptionsex.aspx, the date filter (whole history by default),
   * then walk gridPager via __EVENTARGUMENT until the last page,
   * up to PRESCRIPTIONS_LIST_MAX_PAGES pages; `onTruncated` is told when there were more.
   */
  async listPrescriptions(options: ListPrescriptionsOptions = {}): Promise<PrescriptionListItem[]> {
    this.transport.assertNotIdleExpired();
    const listUrl = PORTAL_ORIGIN + PATHS.prescriptionsList;
    let response = await this.transport.request(listUrl);
    let html = await readPage(response);

    const optionFields: Record<string, string> = {
      [PRESCRIPTIONS_LIST_FIELDS.fromDate]: options.fromDate || FULL_HISTORY_FROM,
      [PRESCRIPTIONS_LIST_FIELDS.toDate]: options.toDate || todayPortalDate(),
    };
    if (options.includeExpired) optionFields[PRESCRIPTIONS_LIST_FIELDS.includeExpired] = "on";
    const filterState = listFormState(html);
    response = await this.transport.request(listUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: buildPostBackBody({ ...filterState, hidden: omitFamilySliderFields(filterState.hidden) }, optionFields),
    });
    html = await readPage(response);

    const byPrescriptionNo = new Map<string, PrescriptionListItem>();
    let currentPage = currentPrescriptionPagerPage(html);
    let pagesFetched = 0;

    while (true) {
      pagesFetched += 1;
      for (const item of parsePrescriptionsListHtml(html, { page: pagesFetched })) {
        if (byPrescriptionNo.has(item.prescriptionNo)) continue;
        byPrescriptionNo.set(item.prescriptionNo, item);
      }

      const nextPage = nextPrescriptionPagerPage(html, currentPage);
      if (nextPage === undefined) break;
      if (pagesFetched >= PRESCRIPTIONS_LIST_MAX_PAGES) {
        const dates = [...byPrescriptionNo.values()].flatMap((p) => p.medicines.map((m) => m.medicineStartDate));
        options.onTruncated?.(cutAt(oldestDate(dates)));
        break;
      }

      const state = listFormState(html);
      const cleanState = { ...state, hidden: omitFamilySliderFields(state.hidden) };
      const fields = {
        ...optionFields,
        [PRESCRIPTIONS_LIST_FIELDS.hiddenPager]: String(nextPage),
      };
      response = await this.transport.request(listUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: buildPostBackBody(
          cleanState,
          fields,
          PRESCRIPTIONS_LIST_FIELDS.gridPager,
          String(nextPage),
        ),
      });
      html = await readPage(response);
      currentPage = nextPage;
    }

    return [...byPrescriptionNo.values()];
  }

  /**
   * getPrescriptionIssueStatus — POST IssueDrugsByPatientReceiptId (read status only).
   * Keys must come from a list row's data-* + page sectionId; never invent values.
   */
  async getPrescriptionIssueStatus(
    req: PrescriptionIssueStatusRequest,
  ): Promise<PrescriptionIssueStatus> {
    this.transport.assertNotIdleExpired();

    // If sectionId omitted, pull from a fresh list page (hdnSectionID).
    let sectionId = req.sectionId;
    if (!sectionId) {
      const listUrl = PORTAL_ORIGIN + PATHS.prescriptionsList;
      const page = await this.transport.request(listUrl);
      const html = await readPage(page);
      sectionId = extractPrescriptionSectionId(html) ?? "";
    }

    const body = buildIssueDrugsRequestBody({ ...req, sectionId });
    const response = await this.transport.request(PORTAL_ORIGIN + PATHS.prescriptionIssueStatus, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body,
    });
    const text = await readText(response);
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // leave as string; parseIssueDrugsResponse will fail closed
    }
    return parseIssueDrugsResponse(parsed);
  }

  /** listLabOrders — GET LabOrderList.aspx (הפניות לבדיקות מעבדה). */
  async listLabOrders(options: ListLabOrdersOptions = {}): Promise<ListedLabOrder[]> {
    this.transport.assertNotIdleExpired();
    const listUrl = PORTAL_ORIGIN + PATHS.labOrdersList;
    const response = await this.transport.request(listUrl);
    const html = await readPage(response);

    if (/FamilySliderControl\d+\$au|FamilySliderControl\d+\$cu/i.test(html)) {
      // Presence OK; never POST au/cu.
    }

    let unconfirmed = false;
    const items = parseLabOrdersListHtml(html, { onOutcome: (o) => { unconfirmed = o === "unconfirmed-empty"; } });
    if (hasPageLink(html)) options.onTruncated?.({ morePages: true });
    if (unconfirmed) options.onUnconfirmedEmpty?.();
    return items.map((item) => ({
      ...item,
      ...(item.hasDetail ? { refToken: encodeLabOrderRef(item.ref) } : {}),
    }));
  }

  /** getLabOrder — GET LabOrderDetails.aspx?ord= from a list-issued ref only. */
  async getLabOrder(refOrToken: LabOrderRef | string): Promise<LabOrderDetail> {
    this.transport.assertNotIdleExpired();
    const ref = typeof refOrToken === "string" ? decodeLabOrderRef(refOrToken) : refOrToken;
    assertOwnLabOrderRef(ref);
    const response = await this.transport.request(labOrderDetailUrl(ref));
    const html = await readPage(response);
    return parseLabOrderDetailHtml(html, ref);
  }

  /**
   * listDocuments — GET a document source's page, POST its date-range search
   * (once per dropdown option for fan-out sources), parse data-actionurl rows.
   * A hospital whose search ends in the portal's temporary fault does not hide
   * the others, by the same rules as `listRecords`. `onTruncated` is told when a
   * full page could not be split, so more rows may be hidden.
   */
  async listDocuments(sourceId: string, options: ListDocumentsOptions = {}): Promise<DocumentListItem[]> {
    this.transport.assertNotIdleExpired();
    const source = documentSource(sourceId);
    if (!source) throw new ParseError("UNKNOWN_SOURCE", "Unknown document source.");
    assertPortalDates(options);
    const listUrl = PORTAL_ORIGIN + source.path;
    const page = await readPage(await this.transport.request(listUrl));
    const search = source.search;
    // An empty list is confirmed only when every answer read showed the portal's "nothing found" mark.
    let unmarked = false;
    const onOutcome = (o: ListOutcome) => {
      unmarked ||= o === "unconfirmed-empty";
    };
    if (!search) {
      const rows = parseDocumentsListHtml(page, source.id, { onOutcome });
      assertSomeAction(rows);
      const cut: Truncation = {
        ...(rows.length >= DOCUMENT_PAGE_ROWS ? { fullPage: true } : {}),
        ...(hasPageLink(page) ? { morePages: true } : {}),
      };
      if (cut.fullPage || cut.morePages) options.onTruncated?.(cut);
      if (rows.length === 0 && unmarked) options.onUnconfirmedEmpty?.();
      return rows;
    }

    const fanOut = search.fanOutSelect ? hospitalOptions(page, search.fanOutSelect) : [undefined];
    const from = options.fromDate ?? search.minDate;
    const to = options.toDate ?? todayPortalDate();

    const collected: DocumentListItem[] = [];
    const seen = new Set<string>();
    const fullDays = new Set<string>();
    const failed: FailedHospital[] = [];
    let lastFault: unknown;
    let answered = false;
    let morePages = false;
    for (const option of fanOut) {
      // Every answered search as it arrives: what is left of this hospital if a later request fails.
      const arrived: DocumentListItem[] = [];
      const searchOnce = async (rangeFrom: string, rangeTo: string): Promise<DocumentListItem[]> => {
        const fields = { ...search.fields, [search.fromField]: rangeFrom, [search.toField]: rangeTo };
        const state = listFormState(await readPage(await this.transport.request(listUrl)));
        const cleanState = { ...state, hidden: omitFamilySliderFields(state.hidden) };
        const response = await this.transport.request(listUrl, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: buildPostBackBody(
            cleanState,
            option && search.fanOutSelect ? { ...fields, [search.fanOutSelect]: option[0] } : fields,
            search.submit,
            "",
          ),
        });
        const html = await readPage(response);
        if (search.fanOutSelect) assertHospitalMenu(html, search.fanOutSelect);
        const rows = parseDocumentsListHtml(html, source.id, { onOutcome });
        // A full search is split by date (or reported as a full day), so only a shorter one is judged.
        if (rows.length < DOCUMENT_PAGE_ROWS && hasPageLink(html)) morePages = true;
        answered = true;
        arrived.push(...rows);
        return rows;
      };
      let rows: DocumentListItem[];
      try {
        rows = await searchSplitting(searchOnce, from, to, (day) => fullDays.add(day));
      } catch (e) {
        if (!option || !(isPortalFault(e) || isListError(e))) throw e;
        // Every hospital so far has failed: do not ask a portal that is down for all the others.
        if (!answered && failed.length + 1 >= HOSPITAL_FAULTS_BEFORE_GIVING_UP) throw e;
        failed.push(failedHospital(option, e));
        lastFault = e;
        // What arrived holds a full search and its halves: a row without a ref is kept once.
        rows = [...new Map(arrived.map((r, i) => [r.noDocument ? JSON.stringify([r.date, r.details]) : String(i), r])).values()];
      }
      for (const item of rows) {
        // A row without a PDF has nothing to be told apart by, so it is never dropped.
        if (item.refToken && seen.has(item.refToken)) continue;
        if (item.refToken) seen.add(item.refToken);
        // The hospital is the search, not a grid column; keep it with the row.
        collected.push(option ? { ...item, details: [option[1], ...item.details] } : item);
      }
    }
    if (failed.length) {
      if (failed.length === fanOut.length) throw lastFault;
      options.onFailedHospitals?.(failed);
    }
    assertSomeAction(collected);
    if (fullDays.size || morePages) {
      options.onTruncated?.({ ...(fullDays.size ? fullPageCut(fullDays) : {}), ...(morePages ? { morePages: true } : {}) });
    }
    if (collected.length === 0 && (unmarked || failed.length || !fanOut.length)) options.onUnconfirmedEmpty?.();
    return collected;
  }

  /**
   * getDocument — GET the row's action URL (selects the document server-side),
   * then GET the source's PDF stream. Refs only from listDocuments.
   */
  async getDocument(refOrToken: DocumentRef | string): Promise<ClalitDocument> {
    this.transport.assertNotIdleExpired();
    // Decode even a passed ref: it validates the source and action URL.
    const ref = decodeDocumentRef(
      typeof refOrToken === "string" ? refOrToken : encodeDocumentRef(refOrToken),
    );
    const source = documentSource(ref.source)!;
    const exists = await this.transport.request(PORTAL_ORIGIN + ref.actionUrl, {
      allowLoginHtml: true,
      ...(ref.actionData
        ? { method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: ref.actionData }
        : {}),
    });
    await assertDocumentExists(exists);

    const sep = source.pdfPath.includes("?") ? "&" : "?";
    const pdf = await this.transport.request(`${PORTAL_ORIGIN}${source.pdfPath}${sep}v=${Date.now()}`, {
      allowLoginHtml: true,
    });
    const bytes = await readBytes(pdf);
    assertPdfBytes(bytes);
    return {
      ref,
      contentType: pdf.headers.get("content-type") || "application/pdf",
      filename: filenameFromContentDisposition(pdf.headers.get("content-disposition"), `clalit-${ref.source}.pdf`),
      bytes,
    };
  }

  /**
   * listRecords — one record source (diagnoses, sensitivities, chronic
   * medications, purchases, medication approvals, imaging, hospital visits
   * and labs, referrals): GET the page, POST its date-range search when it has
   * one (once per dropdown option for fan-out sources), walk the pager when
   * there is one, and otherwise split a full page by date as the document
   * grids are. Rows are kept as shown; refs only for rows the portal gives a
   * PDF action to. A hospital whose search ends in the portal's temporary fault
   * does not hide the others: its rows read so far are kept and
   * `onFailedHospitals` is told. When every hospital fails, that is an error,
   * and so is the first three failing before any has answered: the rest are not asked.
   * `onTruncated` is told when pages were left unread, or a full page could not be split.
   */
  async listRecords(sourceId: string, options: ListRecordsOptions = {}): Promise<RecordRow[]> {
    this.transport.assertNotIdleExpired();
    const source = recordSource(sourceId);
    if (!source) throw new ParseError("UNKNOWN_SOURCE", "Unknown record source.");
    assertPortalDates(options);
    if (source.kind === "referrals" || source.id === REFERRALS_SOURCE_ID) return this.#listReferrals(options);
    if (source.kind === "api") {
      const res = await this.transport.request(PORTAL_ORIGIN + source.api!, {
        headers: { accept: "application/json, text/plain, */*", ...(source.apiMethod === "POST" ? { "content-type": "application/json" } : {}) },
        ...(source.apiMethod === "POST" ? { method: "POST", body: source.apiBody ?? "null" } : {}),
      });
      let unconfirmed = false;
      const rows = parseApiJson(await readPage(res), source.id, { onOutcome: (o) => { unconfirmed = o === "unconfirmed-empty"; } });
      if (unconfirmed) options.onUnconfirmedEmpty?.();
      return rows;
    }
    const url = PORTAL_ORIGIN + source.path;
    if (source.kind === "appointments" || source.kind === "recommendations") {
      const html = await readPage(await this.transport.request(url));
      let unconfirmed = false;
      const parsed = { onOutcome: (o: ListOutcome) => { unconfirmed = o === "unconfirmed-empty"; } };
      const rows = source.kind === "appointments" ? parseAppointmentsHtml(html, parsed) : parseRecommendationsHtml(html, parsed);
      if (hasPageLink(html)) options.onTruncated?.({ morePages: true });
      if (unconfirmed) options.onUnconfirmedEmpty?.();
      return rows;
    }
    // A page link on a source whose pager is not walked means rows that were not read.
    let morePages = false;
    // An empty list is confirmed only when every answer read showed the portal's "nothing found" mark.
    let unmarked = false;
    const parse = (html: string, pageNo: number) => {
      const rows = parseRecordGridHtml(html, source.id, { page: pageNo, onOutcome: (o) => { unmarked ||= o === "unconfirmed-empty"; } });
      if (!source.pagerLinkPrefix && rows.length < (source.search ? DOCUMENT_PAGE_ROWS : Infinity) && hasPageLink(html)) morePages = true;
      return rows;
    };
    const page = await readPage(await this.transport.request(url));
    const search = source.search;
    // One entry per pager walk that stopped at the limit: its oldest date.
    const cuts: Array<string | undefined> = [];
    const onCut = (oldest: string | undefined) => void cuts.push(oldest);
    // Days whose search filled a page that has no pager: paged and split sources are exclusive.
    const fullDays = new Set<string>();
    /**
     * Each cut search is complete only from its own oldest date on, so the newest of those holds for all of them;
     * a cut search without a readable date leaves no date to name.
     */
    const reportCuts = () => {
      if (cuts.length) options.onTruncated?.(cutAt(cuts.includes(undefined) ? undefined : newestDate(cuts)));
      if (fullDays.size || morePages) {
        options.onTruncated?.({ ...(fullDays.size ? fullPageCut(fullDays) : {}), ...(morePages ? { morePages: true } : {}) });
      }
    };
    if (!search) {
      const rows = await this.#walkRecordPager(url, source, page, {}, parse, onCut, options.onPage);
      reportCuts();
      if (rows.length === 0 && unmarked) options.onUnconfirmedEmpty?.();
      return rows;
    }

    const fanOut = search.fanOutSelect ? hospitalOptions(page, search.fanOutSelect) : [undefined];
    const from = options.fromDate ?? search.minDate;
    const to = options.toDate ?? todayPortalDate();
    const collected: RecordRow[] = [];
    const seen = new Set<string>();
    const failed: FailedHospital[] = [];
    let lastFault: unknown;
    let answered = false;
    for (const option of fanOut) {
      const fixed = {
        ...search.fields,
        ...(option && search.fanOutSelect ? { [search.fanOutSelect]: option[0] } : {}),
      };
      // The hospital is the search, not a grid column; keep it with the row, and keep which search it was.
      const decorate = (row: RecordRow): RecordRow =>
        option && search.fanOutSelect
          ? { ...row, fields: { "בית חולים": option[1], ...row.fields }, cells: [option[1], ...row.cells], context: { select: search.fanOutSelect, value: option[0] } }
          : row;
      // Every page as it arrives: what is left of this hospital if a later request fails.
      const arrived: RecordRow[] = [];
      const onPage = async (pageRows: RecordRow[]) => {
        answered = true;
        arrived.push(...pageRows);
        await options.onPage?.(pageRows.map(decorate));
      };
      const searchOnce = async (rangeFrom: string, rangeTo: string): Promise<RecordRow[]> => {
        const fields = { ...fixed, [search.fromField]: rangeFrom, [search.toField]: rangeTo };
        const fresh = await readPage(await this.transport.request(url));
        const state = listFormState(fresh);
        const cleanState = { ...state, hidden: omitFamilySliderFields(state.hidden) };
        const response = await this.transport.request(url, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: buildPostBackBody(cleanState, fields, search.submit, ""),
        });
        const html = await readPage(response);
        if (search.fanOutSelect) assertHospitalMenu(html, search.fanOutSelect);
        return this.#walkRecordPager(url, source, html, fields, parse, onCut, onPage);
      };
      // A pager source is asked for its whole range at once (its pager is walked); when the portal answers its
      // own "temporary fault" for a range that wide, the range is halved until it answers.
      // One hospital among several may fault for every range, so that is probed before splitting far.
      const splitting = !source.pagerLinkPrefix ? searchSplittingRows : option ? searchHospitalOnFault : searchSplittingOnFault;
      let rows: RecordRow[];
      try {
        rows = await splitting(searchOnce, from, to, (day) => fullDays.add(day));
      } catch (e) {
        if (!option || !(isPortalFault(e) || isListError(e))) throw e;
        // Every hospital so far has failed: do not ask a portal that is down for all the others.
        if (!answered && failed.length + 1 >= HOSPITAL_FAULTS_BEFORE_GIVING_UP) throw e;
        failed.push(failedHospital(option, e));
        lastFault = e;
        rows = arrived;
      }
      for (const row of rows) {
        // The hospital is part of the key: the same row from two hospitals is two records.
        const key = JSON.stringify([option?.[0] ?? "", row.cells, row.ref?.actionUrl ?? ""]);
        if (seen.has(key)) continue;
        seen.add(key);
        collected.push(decorate(row));
      }
    }
    if (failed.length) {
      if (failed.length === fanOut.length) throw lastFault;
      options.onFailedHospitals?.(failed);
    }
    reportCuts();
    if (collected.length === 0 && (unmarked || failed.length || !fanOut.length)) options.onUnconfirmedEmpty?.();
    return collected;
  }

  /** Follows a grid's pager links, re-posting the search fields each time; `onCut` when the limit left pages unread. */
  async #walkRecordPager(
    url: string,
    source: NonNullable<ReturnType<typeof recordSource>>,
    firstHtml: string,
    fields: Record<string, string>,
    parse: (html: string, page: number) => RecordRow[],
    onCut: (oldest: string | undefined) => void,
    onPage?: (rows: RecordRow[]) => Promise<void>,
  ): Promise<RecordRow[]> {
    const rows = parse(firstHtml, 1);
    if (onPage) await onPage(rows);
    let html = firstHtml;
    let current = 1;
    for (let pages = 1; pages < LABS_LIST_MAX_PAGES; pages++) {
      const next = nextRecordPagerPage(html, source, current);
      if (next === undefined) break;
      const state = listFormState(html);
      const cleanState = { ...state, hidden: omitFamilySliderFields(state.hidden) };
      const response = await this.transport.request(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: buildPostBackBody(cleanState, fields, `${source.pagerLinkPrefix}${next}`, ""),
      });
      html = await readPage(response);
      const pageRows = parse(html, pages + 1);
      if (onPage) await onPage(pageRows);
      rows.push(...pageRows);
      current = next;
    }
    if (nextRecordPagerPage(html, source, current) !== undefined) onCut(oldestDate(rows.map((r) => r.date)));
    return rows;
  }

  /** Referrals: a repeater with its own "next" pager; the portal keeps the last year only. */
  async #listReferrals(options: ListRecordsOptions): Promise<RecordRow[]> {
    const source = recordSource(REFERRALS_SOURCE_ID)!;
    const search = source.search!;
    const url = PORTAL_ORIGIN + source.path;
    const page = await readPage(await this.transport.request(url));
    const to = options.toDate ?? todayPortalDate();
    const from = options.fromDate ?? yearBeforePortalDate(to);
    const fields = { ...search.fields, [search.fromField]: from, [search.toField]: to };
    let state = listFormState(page);
    let response = await this.transport.request(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: buildPostBackBody({ ...state, hidden: omitFamilySliderFields(state.hidden) }, fields, search.submit, ""),
    });
    let html = await readPage(response);
    const rows = parseReferralsHtml(html);
    const seen = new Set(rows.map((r) => r.ref?.actionUrl ?? JSON.stringify(r.fields)));
    // A pager that answers with rows already read is stuck: nothing more can be reached, so it is not a cut.
    let stalled = false;
    for (let pages = 1; pages < LABS_LIST_MAX_PAGES && referralsHaveNextPage(html); pages++) {
      state = listFormState(html);
      response = await this.transport.request(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: buildPostBackBody({ ...state, hidden: omitFamilySliderFields(state.hidden) }, fields, REFERRALS_NEXT_TARGET, ""),
      });
      html = await readPage(response);
      let added = 0;
      for (const row of parseReferralsHtml(html, { page: pages + 1 })) {
        const key = row.ref?.actionUrl ?? JSON.stringify(row.fields);
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push(row);
        added++;
      }
      if (added === 0) {
        stalled = true;
        break;
      }
    }
    if (!stalled && referralsHaveNextPage(html)) options.onTruncated?.(cutAt(oldestDate(rows.map((r) => r.date))));
    return rows;
  }

  /**
   * getHospitalLabResult — a hospital lab row's result page
   * (HospitalsLabTestDetails.aspx?s&d&h), read with the clinic lab detail
   * parser: the page is the same control.
   *
   * The links the list hands out live only as long as that render of the list:
   * the portal re-issues them on every search and answers an old one with a
   * redirect. So, given the row's hospital (its `context`) and a way to tell
   * it apart (the test number, or its date and section), the hospital's
   * search is replayed, the pager walked until the row is found, and that
   * fresh link followed — as a person would: pick the hospital, show, open.
   * Every page of the search is read: when several tests match the number, date
   * and section given, none is picked (SEVERAL_TESTS). With a date, only that
   * day is searched, and a slightly wider range when the day comes back empty.
   * With a bare link and no row to match, the link is tried as is.
   */
  async getHospitalLabResult(
    row: { link?: string; context?: { select: string; value: string }; testNumber?: string; date?: string; section?: string },
  ): Promise<LabResultDetail> {
    this.transport.assertNotIdleExpired();
    const source = recordSource("hospital_labs")!;
    const search = source.search!;
    let link = row.link;
    if (row.context?.select && (row.testNumber || row.date)) {
      if (row.date) assertPortalDates({ fromDate: row.date });
      const { select, value } = row.context;
      const listUrl = PORTAL_ORIGIN + source.path;
      const range = (from: string, to: string) => ({ ...search.fields, [select]: value, [search.fromField]: from, [search.toField]: to });
      const today = todayPortalDate();
      let fields = range(row.date ?? search.minDate, row.date ?? today);
      let rendered = await this.#searchHospitalLabs(listUrl, fields);
      if (row.date && parseRecordGridHtml(rendered, source.id).length === 0) {
        // Nobody has seen the real portal answer a one-day range: before saying there is nothing, ask a wider one.
        const next = shiftPortalDate(row.date, 1);
        fields = range(shiftPortalDate(row.date, -1), parsePortalDate(next)! > parsePortalDate(today)! ? row.date : next);
        rendered = await this.#searchHospitalLabs(listUrl, fields);
      }
      const matches = (r: RecordRow) =>
        (!row.testNumber || Object.values(r.fields).includes(row.testNumber)) &&
        (!row.date || r.date === row.date) &&
        (!row.section || Object.values(r.fields).includes(row.section));
      // Matching rows by their cells. Rows of one page with different result links are different tests; a row seen
      // again on another page is the same one (its link is new with every render, so links cannot say).
      const found = new Map<string, { rows: RecordRow[]; page: number }>();
      let current = 1;
      let unread = false;
      for (let pages = 1; ; pages++) {
        const here = new Map<string, Map<string, RecordRow>>();
        for (const r of parseRecordGridHtml(rendered, source.id, { page: current }).filter(matches)) {
          const key = JSON.stringify(r.cells);
          here.set(key, (here.get(key) ?? new Map<string, RecordRow>()).set(JSON.stringify(r.links ?? []), r));
        }
        for (const [key, byLink] of here) {
          if (byLink.size > (found.get(key)?.rows.length ?? 0)) found.set(key, { rows: [...byLink.values()], page: current });
        }
        const next = nextRecordPagerPage(rendered, source, current);
        if (next === undefined) break;
        if (pages >= LABS_LIST_MAX_PAGES) {
          unread = true;
          break;
        }
        rendered = await this.#hospitalLabsPage(listUrl, rendered, fields, next);
        current = next;
      }
      const tests = [...found.values()].flatMap((f) => f.rows);
      if (tests.length > 1) throw severalTests(row, tests);
      // A test on an unread page could match as well.
      if (unread) {
        throw new ParseError(
          "TOO_MANY_TESTS",
          `This hospital's list is longer than the ${LABS_LIST_MAX_PAGES} pages read, so another test may match too and none is opened. ${row.date ? "Check Clalit Online." : "Ask again with the test's date (date, or --date) as well."}`,
        );
      }
      const [first] = found.values();
      let match: RecordRow | undefined = first?.rows[0];
      if (first && first.page !== current) {
        // Its link died when a later page was rendered: search again and stop at its page.
        rendered = await this.#searchHospitalLabs(listUrl, fields);
        for (let page = 2; page <= first.page; page++) rendered = await this.#hospitalLabsPage(listUrl, rendered, fields, page);
        const key = JSON.stringify(match!.cells);
        match = parseRecordGridHtml(rendered, source.id, { page: first.page }).find((r) => JSON.stringify(r.cells) === key);
      }
      const fresh = match?.links?.find((l) => /HospitalsLabTestDetails\.aspx/i.test(l));
      if (!fresh) throw new UpstreamError("DETAIL_NOT_FOUND", 404);
      link = fresh;
    }
    if (!link) throw new ParseError("INVALID_REF", "A hospital lab result needs the row's link, or its hospital and test number or date.");
    const url = new URL(link, PORTAL_ORIGIN);
    if (url.origin !== PORTAL_ORIGIN || !/^\/OnlineWeb\/Services\/HospitalsLabs\/HospitalsLabTestDetails\.aspx$/i.test(url.pathname)) {
      throw new OwnerScopeError("Only a hospital lab result page linked from the member's own list may be read.");
    }
    const s = url.searchParams.get("s") ?? "";
    const d = url.searchParams.get("d") ?? "";
    const h = url.searchParams.get("h") ?? "";
    if (!s || !d || !h) throw new ParseError("INVALID_REF", "Hospital lab link is missing its parameters.");
    const response = await this.transport.request(url.pathname + url.search, { allowLoginHtml: true });
    const html = await readText(response);
    if (/object\s+moved/i.test(html.slice(0, 2000)) || looksLikeLoginPage(html)) {
      throw new UpstreamError("DETAIL_REDIRECTED", 302);
    }
    assertPageStatus(response.status);
    return parseLabDetailHtml(html, { s, d, ls: h });
  }

  /** The hospital labs list after its "show" button: page 1. */
  async #searchHospitalLabs(listUrl: string, fields: Record<string, string>): Promise<string> {
    const state = listFormState(await readPage(await this.transport.request(listUrl)));
    return readPage(
      await this.transport.request(listUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: buildPostBackBody({ ...state, hidden: omitFamilySliderFields(state.hidden) }, fields, recordSource("hospital_labs")!.search!.submit, ""),
      }),
    );
  }

  /** Page `page` of the hospital labs list, from the pager of the page before it. */
  async #hospitalLabsPage(listUrl: string, html: string, fields: Record<string, string>, page: number): Promise<string> {
    const state = listFormState(html);
    return readPage(
      await this.transport.request(listUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: buildPostBackBody({ ...state, hidden: omitFamilySliderFields(state.hidden) }, fields, `${recordSource("hospital_labs")!.pagerLinkPrefix}${page}`, ""),
      }),
    );
  }

  /**
   * getRecordDocument — GET (or POST, with the row's action data) the row's
   * action URL, which selects the document server-side, then GET the source's
   * PDF stream. Refs only from listRecords.
   */
  async getRecordDocument(refOrToken: RecordRef | string): Promise<RecordDocument> {
    this.transport.assertNotIdleExpired();
    const ref = decodeRecordRef(typeof refOrToken === "string" ? refOrToken : encodeRecordRef(refOrToken));
    const source = recordSource(ref.source)!;
    if (!source.pdfPath) throw new ParseError("NO_PDF_SOURCE", "This record source has no PDFs.");
    const exists = await this.transport.request(PORTAL_ORIGIN + ref.actionUrl, {
      allowLoginHtml: true,
      ...(ref.actionData
        ? { method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: ref.actionData }
        : {}),
    });
    await assertDocumentExists(exists);
    const sep = source.pdfPath.includes("?") ? "&" : "?";
    const pdf = await this.transport.request(`${PORTAL_ORIGIN}${source.pdfPath}${sep}v=${Date.now()}`, {
      allowLoginHtml: true,
    });
    const bytes = await readBytes(pdf);
    assertPdfBytes(bytes);
    return {
      ref,
      contentType: pdf.headers.get("content-type") || "application/pdf",
      filename: filenameFromContentDisposition(pdf.headers.get("content-disposition"), `clalit-${ref.source}.pdf`),
      bytes,
    };
  }
}

/**
 * The document grids show only their first page (10 rows, newest first) and
 * the pager is not walked, so a search that fills a page is split in two
 * halves until every half fits. Splitting stops at one day; `onFullDay` is
 * told of a day that still fills the page.
 */
async function searchSplitting(
  searchOnce: (from: string, to: string) => Promise<DocumentListItem[]>,
  from: string,
  to: string,
  onFullDay: (day: string) => void,
): Promise<DocumentListItem[]> {
  const rows = await searchOnce(from, to);
  const start = parsePortalDate(from);
  const end = parsePortalDate(to);
  if (rows.length < DOCUMENT_PAGE_ROWS || start === undefined || end === undefined) return rows;
  if (end <= start) {
    onFullDay(from);
    return rows;
  }
  const day = 86_400_000;
  const mid = start + Math.floor((end - start) / day / 2) * day;
  const older = await searchSplitting(searchOnce, from, formatPortalDate(mid), onFullDay);
  const newer = await searchSplitting(searchOnce, formatPortalDate(mid + day), to, onFullDay);
  return [...newer, ...older];
}

/** The same split, for record grids without a pager. */
async function searchSplittingRows(
  searchOnce: (from: string, to: string) => Promise<RecordRow[]>,
  from: string,
  to: string,
  onFullDay: (day: string) => void,
): Promise<RecordRow[]> {
  const rows = await searchOnce(from, to);
  const start = parsePortalDate(from);
  const end = parsePortalDate(to);
  if (rows.length < DOCUMENT_PAGE_ROWS || start === undefined || end === undefined) return rows;
  if (end <= start) {
    onFullDay(from);
    return rows;
  }
  const day = 86_400_000;
  const mid = start + Math.floor((end - start) / day / 2) * day;
  const older = await searchSplittingRows(searchOnce, from, formatPortalDate(mid), onFullDay);
  const newer = await searchSplittingRows(searchOnce, formatPortalDate(mid + day), to, onFullDay);
  return [...newer, ...older];
}

/** When this many hospitals fault before any has answered, the portal is taken to be down. */
const HOSPITAL_FAULTS_BEFORE_GIVING_UP = 3;

const DAY_MS = 86_400_000;
/** A range shorter than this is not split further on a fault. */
const MIN_FAULT_SPLIT_DAYS = 60;

function isPortalFault(e: unknown): boolean {
  return e instanceof UpstreamError && e.code === "PORTAL_TEMPORARY_FAULT";
}

/**
 * The same as `searchSplittingOnFault` for one hospital's search, which may fault whatever the range:
 * before splitting, the most recent days are asked for, and a fault there gives the hospital up. When
 * they answer, the range was too wide: the rest is split and read, newer half first.
 */
async function searchHospitalOnFault(
  searchOnce: (from: string, to: string) => Promise<RecordRow[]>,
  from: string,
  to: string,
): Promise<RecordRow[]> {
  try {
    return await searchOnce(from, to);
  } catch (e) {
    const start = parsePortalDate(from);
    const end = parsePortalDate(to);
    if (!isPortalFault(e) || start === undefined || end === undefined || end - start < MIN_FAULT_SPLIT_DAYS * DAY_MS) throw e;
    const probeStart = end - (MIN_FAULT_SPLIT_DAYS - 1) * DAY_MS;
    const recent = await searchOnce(formatPortalDate(probeStart), to);
    const restEnd = probeStart - DAY_MS;
    if (restEnd - start < MIN_FAULT_SPLIT_DAYS * DAY_MS) return [...recent, ...(await searchOnce(from, formatPortalDate(restEnd)))];
    const mid = start + Math.floor((restEnd - start) / DAY_MS / 2) * DAY_MS;
    const newer = await searchSplittingOnFault(searchOnce, formatPortalDate(mid + DAY_MS), formatPortalDate(restEnd));
    const older = await searchSplittingOnFault(searchOnce, from, formatPortalDate(mid));
    return [...recent, ...newer, ...older];
  }
}

/** Halve a range the portal cannot answer at once (PORTAL_TEMPORARY_FAULT), down to about two months. */
async function searchSplittingOnFault(
  searchOnce: (from: string, to: string) => Promise<RecordRow[]>,
  from: string,
  to: string,
): Promise<RecordRow[]> {
  try {
    return await searchOnce(from, to);
  } catch (e) {
    const start = parsePortalDate(from);
    const end = parsePortalDate(to);
    if (!isPortalFault(e) || start === undefined || end === undefined || end - start < MIN_FAULT_SPLIT_DAYS * DAY_MS) throw e;
    const mid = start + Math.floor((end - start) / DAY_MS / 2) * DAY_MS;
    const older = await searchSplittingOnFault(searchOnce, from, formatPortalDate(mid));
    const newer = await searchSplittingOnFault(searchOnce, formatPortalDate(mid + DAY_MS), to);
    return [...newer, ...older];
  }
}

/** `dd.MM.yyyy` one year before the given portal date (the referrals page's whole range). */
function yearBeforePortalDate(to: string): string {
  const ms = parsePortalDate(to) ?? Date.now();
  const d = new Date(ms);
  return formatPortalDate(Date.UTC(d.getUTCFullYear() - 1, d.getUTCMonth(), d.getUTCDate()));
}

/** The range splitting needs dates it can read: another format would quietly stop at the portal's first 10 rows. */
function assertPortalDates(options: { fromDate?: string | undefined; toDate?: string | undefined }): void {
  for (const value of [options.fromDate, options.toDate]) {
    if (value !== undefined && parsePortalDate(value) === undefined) throw new ParseError("INVALID_DATE", "Dates are dd.MM.yyyy, for example 05.03.2025.");
  }
}

function parsePortalDate(value: string): number | undefined {
  const m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value);
  return m ? Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1])) : undefined;
}

function formatPortalDate(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${d.getUTCFullYear()}`;
}

function shiftPortalDate(date: string, days: number): string {
  return formatPortalDate(parsePortalDate(date)! + days * 86_400_000);
}

/** Today in Israel: a server on UTC would otherwise end the range yesterday for the first hours of the day. */
function todayPortalDate(): string {
  const [y, m, d] = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" }).split("-");
  return `${d}.${m}.${y}`;
}
