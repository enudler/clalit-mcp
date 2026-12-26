import { AsyncLocalStorage } from "node:async_hooks";
import { connect, ALL_RECORD_SOURCES, DOCUMENT_SOURCE_IDS, DOCUMENT_SOURCES, RECORD_SOURCE_IDS, expiredFields, failedHospitalFields, truncationFields, unconfirmedFields, type ClalitClient, type ClalitGateway, type FailedHospital, type Truncation } from "@clalit/core";
import { loadSession } from "@clalit/cli/store";
import { z } from "zod";

export const TOOL_NAMES = [
  "list_labs",
  "get_lab_result",
  "get_lab_document",
  "list_prescriptions",
  "get_prescription_issue_status",
  "list_lab_orders",
  "get_lab_order",
  "list_documents",
  "get_document",
  "list_records",
  "get_record_document",
  "get_hospital_lab_result",
] as const;

/**
 * Where the tools get their signed-in client. The default opens the saved
 * session file on every call; the stdio server swaps in its one live,
 * kept-alive client (session.ts).
 */
let clientSource: () => Promise<ClalitClient> = clientFromSessionFile;

export function setClientSource(source: () => Promise<ClalitClient>): void {
  clientSource = source;
}

/**
 * The headless app-gateway, when a trusted device is set up. The stdio server supplies a runner that
 * opens and keeps the gateway session (gateway-session.ts); off by default, so ported readers fall back
 * to the WebForms client. `undefined` means no gateway is wired at all.
 */
let gatewayRunner: (<T>(fn: (gateway: ClalitGateway) => Promise<T>) => Promise<T>) | undefined;

export function setGatewaySource(runner: (<T>(fn: (gateway: ClalitGateway) => Promise<T>) => Promise<T>) | undefined): void {
  gatewayRunner = runner;
}

/**
 * Reopens the WebForms session headlessly from the trusted device after a read hit the portal's daily
 * expiry, so the tool can be retried once without a human sign-in. The stdio server wires this in.
 */
let reauthRecovery: (() => Promise<boolean>) | undefined;

export function setReauthRecovery(fn: (() => Promise<boolean>) | undefined): void {
  reauthRecovery = fn;
}

export function recoverFromReauth(): Promise<boolean> {
  return reauthRecovery ? reauthRecovery() : Promise.resolve(false);
}

/**
 * Runs `fn` through the headless gateway, or returns undefined to fall back to the WebForms client:
 * no gateway wired, no trusted device, a lapsed session, or any gateway/network error. A ported
 * reader calls this and falls back when it gets undefined.
 */
export async function tryGateway<T>(fn: (gateway: ClalitGateway) => Promise<T>): Promise<T | undefined> {
  if (!gatewayRunner) return undefined;
  try {
    return await gatewayRunner(fn);
  } catch (err) {
    console.error(`[clalit-mcp] gateway read failed, using WebForms: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

const selectedClient = new AsyncLocalStorage<ClalitClient>();

/** Runs `fn` with `client` as what `getClient` answers: a new sign-in midway must not move a call to a session with another member selected. */
export function withClient<T>(client: ClalitClient, fn: () => Promise<T>): Promise<T> {
  return selectedClient.run(client, fn);
}

export function getClient(): Promise<ClalitClient> {
  const selected = selectedClient.getStore();
  return selected ? Promise.resolve(selected) : clientSource();
}

async function clientFromSessionFile(): Promise<ClalitClient> {
  const session = await loadSession();
  if (!session) {
    throw new Error(
      "Not signed in. On your computer run: npx tsx packages/cli/src/main.ts login (browser CAPTCHA + SMS OTP). Cloud/datacenter IPs are blocked by Imperva.",
    );
  }
  return connect(session);
}

export const listLabsSchema = z.object({
  fromDate: z.string().optional().describe("Optional from-date (dd.MM.yyyy). Defaults to 01.01.2000."),
  toDate: z.string().optional().describe("Optional to-date (dd.MM.yyyy). Defaults to today."),
});

export const refSchema = z.object({
  ref: z
    .string()
    .describe("Opaque refToken from list_labs. Never invent s/d/ls query values."),
});

export const documentSchema = refSchema.extend({
  // MCP returns base64; agents may write to disk themselves.
});

export const listPrescriptionsSchema = z.object({
  fromDate: z.string().optional().describe("Optional from-date (dd.MM.yyyy). Defaults to 01.01.2000."),
  toDate: z.string().optional().describe("Optional to-date (dd.MM.yyyy). Defaults to today."),
  includeExpired: z
    .boolean()
    .optional()
    .describe("When true, include expired prescriptions; by default only current ones are listed."),
});

export const prescriptionIssueStatusSchema = z.object({
  ref: z.string().describe("Opaque ref of one medicine row, from list_prescriptions."),
});

const medicineRowSchema = z.object({
  prescriptionNo: z.string().min(1),
  medicationID: z.string().min(1),
  medicationFormName: z.string().min(1),
  medicationStartDate: z.string().min(1),
});

export const labOrderRefSchema = z.object({
  ref: z
    .string()
    .describe("Opaque refToken from list_lab_orders. Never invent ord query values."),
});

export async function listLabsTool(args: z.infer<typeof listLabsSchema>) {
  const client = await getClient();
  let cut: Truncation | undefined;
  let unconfirmed = false;
  const data = await client.listLabs({
    fromDate: args.fromDate,
    toDate: args.toDate,
    onTruncated: (c) => { cut = c; },
    onUnconfirmedEmpty: () => { unconfirmed = true; },
  });
  return {
    ...truncationFields(cut),
    ...unconfirmedFields(unconfirmed),
    data: data.map((row) => ({
      date: row.date,
      name: row.name,
      summary: row.summary,
      hasDetail: row.hasDetail,
      ref: row.refToken,
      next: row.refToken
        ? [
            { tool: "get_lab_result", arguments: { ref: row.refToken } },
            { tool: "get_lab_document", arguments: { ref: row.refToken } },
          ]
        : [],
    })),
    guidance:
      "Lab list of the member the call names. Preserve Hebrew labels, dates, and values. Do not invent refs.",
  };
}

export async function getLabResultTool(args: z.infer<typeof refSchema>) {
  const client = await getClient();
  const data = await client.getLabResult(args.ref);
  return {
    data: {
      title: data.title,
      date: data.date,
      analytes: data.analytes,
      notes: data.notes,
      hasDocument: data.hasDocument,
      ref: args.ref,
      next: data.hasDocument
        ? [{ tool: "get_lab_document", arguments: { ref: args.ref } }]
        : [],
    },
  };
}

export async function getLabDocumentTool(args: z.infer<typeof documentSchema>) {
  const client = await getClient();
  const doc = await client.getLabDocument(args.ref);
  return {
    data: {
      filename: doc.filename,
      contentType: doc.contentType,
      byteLength: doc.bytes.byteLength,
      pdfBase64: Buffer.from(doc.bytes).toString("base64"),
    },
    guidance: "Original PDF bytes (base64). Not extracted text. Handle as medical PHI.",
  };
}

export async function listPrescriptionsTool(args: z.infer<typeof listPrescriptionsSchema>) {
  const client = await getClient();
  let cut: Truncation | undefined;
  const data = await client.listPrescriptions({
    fromDate: args.fromDate,
    toDate: args.toDate,
    includeExpired: args.includeExpired,
    onTruncated: (c) => { cut = c; },
  });
  return {
    ...truncationFields(cut, "prescriptions"),
    ...expiredFields(args.includeExpired),
    data: data.map((row) => ({
      prescriptionNo: row.prescriptionNo,
      prescriptionDisplayNo: row.prescriptionDisplayNo,
      prescriptionType: row.prescriptionType,
      prescriberName: row.prescriberName,
      medicines: row.medicines,
      next: row.medicines.map((m) => ({
        tool: "get_prescription_issue_status",
        medicine: m.medicineName ?? m.medicineId,
        arguments: {
          ref: JSON.stringify({
            prescriptionNo: row.prescriptionNo,
            medicationID: m.medicineId,
            medicationFormName: m.medicineFormName,
            medicationStartDate: m.medicineStartDate,
          } satisfies z.infer<typeof medicineRowSchema>),
        },
      })),
    })),
    guidance:
      "Prescriptions (מרשמים) of the member the call names. Preserve Hebrew labels. Issue status is read-only — not a purchase. No PDF/print.",
  };
}

export async function getPrescriptionIssueStatusTool(
  args: z.infer<typeof prescriptionIssueStatusSchema>,
) {
  let row: z.infer<typeof medicineRowSchema>;
  try {
    row = medicineRowSchema.parse(JSON.parse(args.ref));
  } catch {
    throw new Error("This ref is not a medicine row from list_prescriptions.");
  }
  const client = await getClient();
  // An empty sectionId makes the reader take it from the member's own list page.
  const data = await client.getPrescriptionIssueStatus({ ...row, sectionId: "", currStatusValue: "" });
  return {
    data,
    guidance: "Read-only pharmacy issue status. Do not treat as a purchase confirmation write.",
  };
}

export async function listLabOrdersTool() {
  const client = await getClient();
  let cut: Truncation | undefined;
  let unconfirmed = false;
  const data = await client.listLabOrders({ onTruncated: (c) => { cut = c; }, onUnconfirmedEmpty: () => { unconfirmed = true; } });
  return {
    ...truncationFields(cut),
    ...unconfirmedFields(unconfirmed),
    data: data.map((row) => ({
      issuanceDate: row.issuanceDate,
      referer: row.referer,
      validTo: row.validTo,
      section: row.section,
      hasDetail: row.hasDetail,
      ref: row.refToken,
      next: row.refToken
        ? [{ tool: "get_lab_order", arguments: { ref: row.refToken } }]
        : [],
    })),
    guidance:
      "Lab orders (הפניות לבדיקות מעבדה) only — not MedicalReferrals.aspx. Preserve Hebrew labels. Do not invent ord refs. No PDF/print.",
  };
}

export async function getLabOrderTool(args: z.infer<typeof labOrderRefSchema>) {
  const client = await getClient();
  const data = await client.getLabOrder(args.ref);
  return {
    data: {
      title: data.title,
      validFrom: data.validFrom,
      validTo: data.validTo,
      labOrderId: data.labOrderId,
      items: data.items,
      ref: args.ref,
    },
    guidance: "Lab-order detail HTML only. Print/PDF/email download is not fetched.",
  };
}

export const listDocumentsSchema = z.object({
  source: z
    .enum(DOCUMENT_SOURCE_IDS as [string, ...string[]])
    .describe(DOCUMENT_SOURCES.map((s) => `${s.id}: ${s.description}`).join(" ")),
  fromDate: z.string().optional().describe("Optional from-date (dd.MM.yyyy). Defaults to the earliest the portal allows."),
  toDate: z.string().optional().describe("Optional to-date (dd.MM.yyyy). Defaults to today."),
});

export const documentRefSchema = z.object({
  ref: z.string().describe("Opaque refToken from list_documents. Never invent action URLs."),
});

export async function listDocumentsTool(args: z.infer<typeof listDocumentsSchema>) {
  const client = await getClient();
  let cut: Truncation | undefined;
  let failed: FailedHospital[] | undefined;
  let unconfirmed = false;
  const data = await client.listDocuments(args.source, { fromDate: args.fromDate, toDate: args.toDate, onUnconfirmedEmpty: () => { unconfirmed = true; }, onTruncated: (c) => { cut = c; }, onFailedHospitals: (f) => { failed = f; } });
  return {
    ...truncationFields(cut),
    ...failedHospitalFields(failed),
    ...unconfirmedFields(unconfirmed),
    data: data.map((row) => ({
      source: row.source,
      date: row.date,
      details: row.details,
      ...(row.noDocument
        ? { noDocument: true }
        : { ref: row.refToken, next: [{ tool: "get_document", arguments: { ref: row.refToken } }] }),
    })),
    guidance:
      "Documents of the member the call names. Preserve Hebrew labels and dates. Do not invent refs.",
  };
}

export async function getDocumentTool(args: z.infer<typeof documentRefSchema>) {
  const client = await getClient();
  const doc = await client.getDocument(args.ref);
  return {
    data: {
      source: doc.ref.source,
      filename: doc.filename,
      contentType: doc.contentType,
      byteLength: doc.bytes.byteLength,
      pdfBase64: Buffer.from(doc.bytes).toString("base64"),
    },
    guidance: "Original PDF bytes (base64). Not extracted text. Handle as medical PHI.",
  };
}

export const listRecordsSchema = z.object({
  source: z
    .enum(RECORD_SOURCE_IDS as [string, ...string[]])
    .describe(ALL_RECORD_SOURCES.map((s) => `${s.id}: ${s.description}`).join(" ")),
  fromDate: z.string().optional().describe("Optional from-date (dd.MM.yyyy). Defaults to the earliest the portal allows."),
  toDate: z.string().optional().describe("Optional to-date (dd.MM.yyyy). Defaults to today."),
});

export const recordRefSchema = z.object({
  ref: z.string().describe("Opaque refToken from list_records. Never invent action URLs."),
});

export async function listRecordsTool(args: z.infer<typeof listRecordsSchema>) {
  const client = await getClient();
  let cut: Truncation | undefined;
  let failed: FailedHospital[] | undefined;
  let unconfirmed = false;
  const data = await client.listRecords(args.source, { fromDate: args.fromDate, toDate: args.toDate, onUnconfirmedEmpty: () => { unconfirmed = true; }, onTruncated: (c) => { cut = c; }, onFailedHospitals: (f) => { failed = f; } });
  return {
    ...truncationFields(cut),
    ...failedHospitalFields(failed),
    ...unconfirmedFields(unconfirmed),
    data: data.map((row) => ({
      source: row.source,
      date: row.date,
      fields: row.fields,
      ...(row.items ? { items: row.items } : {}),
      ...(row.links ? { links: row.links } : {}),
      ...(row.context ? { context: row.context } : {}),
      ...(row.refToken ? { ref: row.refToken, next: [{ tool: "get_record_document", arguments: { ref: row.refToken } }] } : {}),
    })),
    guidance:
      "Rows as the portal shows them; keys are the portal's Hebrew column headers. Do not invent refs.",
  };
}

export async function getRecordDocumentTool(args: z.infer<typeof recordRefSchema>) {
  const client = await getClient();
  const doc = await client.getRecordDocument(args.ref);
  return {
    data: {
      source: doc.ref.source,
      filename: doc.filename,
      contentType: doc.contentType,
      byteLength: doc.bytes.byteLength,
      pdfBase64: Buffer.from(doc.bytes).toString("base64"),
    },
    guidance: "Original PDF bytes (base64). Not extracted text. Handle as medical PHI.",
  };
}

export const hospitalLabLinkSchema = z.object({
  link: z.string().optional().describe("One of a hospital_labs row's `links` from list_records, passed as it is. Never invent one."),
  hospital: z.string().optional().describe("The row's context.value from list_records (the hospital option). With testNumber or date, the search is replayed and the row's fresh link followed — links expire with each render of the list."),
  testNumber: z.string().optional().describe("The row's מספר הבדיקה field from list_records."),
  date: z.string().optional().describe("The row's date (dd.MM.yyyy): when there is no test number, or to tell apart tests that share one."),
  section: z.string().optional().describe("The row's תחום המעבדה field: tells apart tests of one date or test number. When several tests match, none is opened and the message lists them."),
});

export async function getHospitalLabResultTool(args: z.infer<typeof hospitalLabLinkSchema>) {
  const client = await getClient();
  const data = await client.getHospitalLabResult({
    link: args.link,
    ...(args.hospital ? { context: { select: "ctl00$ctl00$cphBody$bodyContent$LabsHistory1$ddlHospitalName", value: args.hospital } } : {}),
    testNumber: args.testNumber,
    date: args.date,
    section: args.section,
  });
  return { data, guidance: "Hospital lab result as parsed from the portal page. Preserve Hebrew names, units and ranges." };
}
