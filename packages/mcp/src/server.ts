import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { ALL_RECORD_SOURCES, DOCUMENT_SOURCES, DOCUMENT_SOURCE_IDS, PACKAGE_VERSION, RECORD_SOURCE_IDS, ReauthenticationRequired, openRef, signRef } from "@clalit/core";
import {
  documentRefSchema,
  getDocumentTool,
  getRecordDocumentTool,
  getHospitalLabResultTool,
  hospitalLabLinkSchema,
  listRecordsSchema,
  listRecordsTool,
  recordRefSchema,
  getLabDocumentTool,
  listDocumentsSchema,
  listDocumentsTool,
  getLabOrderTool,
  getLabResultTool,
  getPrescriptionIssueStatusTool,
  listLabsSchema,
  listLabsTool,
  listLabOrdersTool,
  listPrescriptionsSchema,
  listPrescriptionsTool,
  documentSchema,
  labOrderRefSchema,
  prescriptionIssueStatusSchema,
  refSchema,
  getClient,
  withClient,
  recoverFromReauth,
} from "./tools.js";
import { MEMBER_PROPERTY, appointmentTools, callAppointmentTool, pharmacyAllowed, writesAllowed } from "./appointment-tools.js";

const instructions = (): string => [
  `Unofficial Clalit client: reads records${writesAllowed() ? ", and books or cancels appointments," : " and finds appointment slots"} for the signed-in person and their linked family members.`,
  "Unaffiliated with Clalit Health Services.",
  "Tools: list_labs → get_lab_result / get_lab_document; list_prescriptions → get_prescription_issue_status; list_lab_orders → get_lab_order; list_documents → get_document (visit summaries, hospital summaries, …); list_records → get_record_document / get_hospital_lab_result (diagnoses, sensitivities, medications, imaging, hospital visits and labs, referrals, appointments, recommendations, vaccinations, blood type).",
  "When a list says `emptyUnconfirmed`, or ends in an error, never say there are none.",
  "Never invent portal query params. To act for a family member (a child), pass `member` with a first name from list_family_members; omit it for the signed-in person.",
  writesAllowed()
    ? "Appointments: list_appointments; list_specializations → search_doctors → find_appointment_slots → book_appointment; cancel_appointment. Booking and cancelling change a real appointment: preview first, show the user who/doctor/date/time/clinic, and send the confirmation code only after the user agrees in the chat."
    : "Appointments: list_appointments; list_specializations → search_doctors → find_appointment_slots. This server cannot book or cancel.",
  `Dental (Clalit Smile): list_smile_services → search_smile_clinics → find_appointment_slots${writesAllowed() ? " → book_appointment" : ""} with kind=smile; the visit is in list_appointments${writesAllowed() ? " and cancel_appointment cancels it" : ""}.`,
  ...(pharmacyAllowed()
    ? [
        `Pharmacy visits (a booked time at a Clalit pharmacy, not a medicine order): search_pharmacies → find_pharmacy_slots${writesAllowed() ? " → book_pharmacy_visit; list_pharmacy_visits; cancel_pharmacy_visit, under the same preview-then-confirmation rule" : "; list_pharmacy_visits"}. list_appointments does not show them.`,
      ]
    : []),
  "Sign-in is on a page on the user's machine, never in the chat: Permanent makes the machine a trusted device that signs in by itself; Temporary is ID, CAPTCHA and SMS for a length the user picks. Imperva blocks datacenter IPs.",
  "Preserve Hebrew source text, units, ranges, and dates.",
  "Lab PDFs, document PDFs, imaging reports and referrals are original bytes; prescription/lab-order PDFs are out of scope.",
].join(" ");

/** Tools a host adds next to the Clalit readers (e.g. the sign-in and session tools). */
export interface ExtraTools {
  instructions?: string;
  tools: Tool[];
  /** Returns the result, or undefined when the name is not one of these tools. */
  call(name: string, args: Record<string, unknown>): Promise<unknown | undefined>;
}

/** The MCP server with every Clalit tool, not yet connected to a transport. */
export function createMcpServer(extra?: ExtraTools): Server {
  const server = new Server(
    { name: "clalit-mcp", version: PACKAGE_VERSION },
    {
      instructions: [instructions(), extra?.instructions].filter(Boolean).join(" "),
      capabilities: { tools: {} },
    },
  );

  const readerTools: Tool[] = [
      {
        name: "list_labs",
        description:
          "List the member's Clalit laboratory history (LabsTestList.aspx), walking the pager. Up to 40 pages per search; a cut answer says `truncated: true`. When `emptyUnconfirmed` is set, never say there are none.",
        inputSchema: {
          type: "object",
          properties: {
            fromDate: { type: "string", description: "Optional from-date (dd.MM.yyyy). Defaults to 01.01.2000." },
            toDate: { type: "string", description: "Optional to-date (dd.MM.yyyy). Defaults to today." },
          },
        },
      },
      {
        name: "get_lab_result",
        description:
          "Read one lab result detail using a ref token from list_labs (LabTestDetails.aspx).",
        inputSchema: {
          type: "object",
          properties: {
            ref: { type: "string", description: "Opaque refToken from list_labs." },
          },
          required: ["ref"],
        },
      },
      {
        name: "get_lab_document",
        description:
          "Download the original lab PDF for a list_labs ref (POST download control).",
        inputSchema: {
          type: "object",
          properties: {
            ref: { type: "string", description: "Opaque refToken from list_labs." },
          },
          required: ["ref"],
        },
      },
      {
        name: "list_prescriptions",
        description:
          "List the member's prescriptions / מרשמים (PatientPrescriptionsex.aspx). Up to 40 pages per search; a cut answer says `truncated: true`. Never say there are none after an error. `expiredLeftOut: true` means expired prescriptions were not listed: ask with includeExpired before saying a medicine was never prescribed.",
        inputSchema: {
          type: "object",
          properties: {
            fromDate: { type: "string", description: "Optional from-date (dd.MM.yyyy). Defaults to 01.01.2000." },
            toDate: { type: "string", description: "Optional to-date (dd.MM.yyyy). Defaults to today." },
            includeExpired: {
              type: "boolean",
              description: "Include expired prescriptions when true; by default only current ones are listed.",
            },
          },
        },
      },
      {
        name: "get_prescription_issue_status",
        description:
          "Read pharmacy issue status for one medicine row (IssueDrugsByPatientReceiptId); not a purchase write.",
        inputSchema: {
          type: "object",
          properties: {
            ref: { type: "string", description: "The ref of one medicine row, from list_prescriptions." },
          },
          required: ["ref"],
        },
      },
      {
        name: "list_lab_orders",
        description:
          "List the member's lab orders / הפניות לבדיקות מעבדה (LabOrderList.aspx). General referrals are list_records with source referrals. When `emptyUnconfirmed` is set, never say there are none.",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "get_lab_order",
        description:
          "Read one lab-order detail using a ref token from list_lab_orders (LabOrderDetails.aspx?ord=). No PDF.",
        inputSchema: {
          type: "object",
          properties: {
            ref: { type: "string", description: "Opaque refToken from list_lab_orders." },
          },
          required: ["ref"],
        },
      },
      {
        name: "list_documents",
        description:
          "List the member's PDF documents from one portal source, searching its full date range by default. When a single day, or form17, fills the portal's 10-row page, the answer says `truncated: true` with `fullPage` (there may be more); when a hospital could not be read, it says `incomplete: true` and names it in `failedHospitals`. When `emptyUnconfirmed` is set, never say there are none. A row with `noDocument: true` exists but has no PDF here: it has no ref; check Clalit Online for the file.",
        inputSchema: {
          type: "object",
          properties: {
            source: {
              type: "string",
              enum: DOCUMENT_SOURCE_IDS,
              description: DOCUMENT_SOURCES.map((s) => `${s.id}: ${s.description}`).join(" "),
            },
            fromDate: { type: "string", description: "Optional from-date (dd.MM.yyyy)." },
            toDate: { type: "string", description: "Optional to-date (dd.MM.yyyy)." },
          },
          required: ["source"],
        },
      },
      {
        name: "get_document",
        description: "Download the original PDF for a list_documents ref.",
        inputSchema: {
          type: "object",
          properties: {
            ref: { type: "string", description: "Opaque refToken from list_documents." },
          },
          required: ["ref"],
        },
      },
      {
        name: "list_records",
        description:
          "List one record source for the member: diagnoses, sensitivities, chronic medications, purchased medicines, medication approvals, imaging reports (clinics, hospitals, external institutes), hospital visits, hospital labs, referrals. Rows keep the portal's Hebrew column headers as keys. Up to 40 pages per search; a cut answer says `truncated: true`, as does a single day that fills a 10-row page without a pager (`fullPage`: there may be more); when a hospital could not be read, the answer says `incomplete: true` and names it in `failedHospitals`. When `emptyUnconfirmed` is set, never say there are none.",
        inputSchema: {
          type: "object",
          properties: {
            source: {
              type: "string",
              enum: RECORD_SOURCE_IDS,
              description: ALL_RECORD_SOURCES.map((s) => `${s.id}: ${s.description}`).join(" "),
            },
            fromDate: { type: "string", description: "Optional from-date (dd.MM.yyyy)." },
            toDate: { type: "string", description: "Optional to-date (dd.MM.yyyy)." },
          },
          required: ["source"],
        },
      },
      {
        name: "get_hospital_lab_result",
        description: "Read one hospital lab result page using a hospital_labs row's link from list_records (analytes, values, units, ranges, flags). By hospital with testNumber or date, it opens a result only when exactly one test matches; otherwise it lists them: ask again with testNumber, section or date.",
        inputSchema: {
          type: "object",
          properties: {
            link: { type: "string", description: "One of the row's `links`, passed as it is; it expires with the list's render." },
            hospital: { type: "string", description: "The row's context.value (hospital option): with testNumber or date, the search is replayed and the row's fresh link followed." },
            testNumber: { type: "string", description: "The row's מספר הבדיקה." },
            date: { type: "string", description: "The row's date (dd.MM.yyyy): when there is no test number, or to tell apart tests that share one." },
            section: { type: "string", description: "The row's תחום המעבדה: tells apart tests of one date or test number." },
          },
        },
      },
      {
        name: "get_record_document",
        description: "Download the original PDF for a list_records ref (an imaging report, a referral).",
        inputSchema: {
          type: "object",
          properties: {
            ref: { type: "string", description: "Opaque refToken from list_records." },
          },
          required: ["ref"],
        },
      },
  ];
  const forMember = (tool: Tool): Tool =>
    tool.name === "list_family_members"
      ? tool
      : { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, member: MEMBER_PROPERTY } } };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...[...readerTools.map((t) => ({ ...t, annotations: { readOnlyHint: true } })), ...appointmentTools()].map(forMember), ...(extra?.tools ?? [])],
  }));

  const run = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
    (await extra?.call(name, args)) ?? (await callAppointmentTool(name, args)) ?? (await callReaderTool(name, args));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = request.params.arguments ?? {};
    try {
      let result: unknown;
      try {
        result = await run(name, args);
      } catch (err) {
        // The portal ended the session mid-read (the in-memory client the keeper kept is now dead):
        // reopen it from the trusted device and retry once, so the daily expiry is invisible. A
        // SignInRequired means the keeper already tried to heal and gave up, so there is nothing to retry.
        if (err instanceof ReauthenticationRequired && (await recoverFromReauth())) {
          result = await run(name, args);
        } else {
          throw err;
        }
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : "tool failed";
      return {
        isError: true,
        content: [{ type: "text", text: message }],
      };
    }
  });

  return server;
}

/** The record readers, run with the call's family member selected. */
async function callReaderTool(name: string, raw: Record<string, unknown>): Promise<unknown> {
  const { member, ...args } = raw;
  if (member !== undefined && typeof member !== "string") throw new Error("member must be a first name.");
  for (const key of SEALED_ARGS) if (typeof args[key] === "string") args[key] = unsealRef(args[key], member);
  const client = await getClient();
  return withClient(client, () => client.asMember(member, async () => {
    let result: unknown;
    if (name === "list_labs") result = await listLabsTool(listLabsSchema.parse(args));
    else if (name === "get_lab_result") result = await getLabResultTool(refSchema.parse(args));
    else if (name === "get_lab_document")
      result = await getLabDocumentTool(documentSchema.parse(args));
    else if (name === "list_prescriptions")
      result = await listPrescriptionsTool(listPrescriptionsSchema.parse(args));
    else if (name === "get_prescription_issue_status")
      result = await getPrescriptionIssueStatusTool(prescriptionIssueStatusSchema.parse(args));
    else if (name === "list_lab_orders") result = await listLabOrdersTool();
    else if (name === "get_lab_order")
      result = await getLabOrderTool(labOrderRefSchema.parse(args));
    else if (name === "list_documents")
      result = await listDocumentsTool(listDocumentsSchema.parse(args));
    else if (name === "get_document") result = await getDocumentTool(documentRefSchema.parse(args));
    else if (name === "list_records") result = await listRecordsTool(listRecordsSchema.parse(args));
    else if (name === "get_record_document") result = await getRecordDocumentTool(recordRefSchema.parse(args));
    else if (name === "get_hospital_lab_result") result = await getHospitalLabResultTool(hospitalLabLinkSchema.parse(args));
    else throw new Error(`Unknown tool: ${name}`);
    return sealRefs(result, member);
  }));
}

const SEALED_ARGS = ["ref", "link"] as const;

/**
 * A ref or a row link leaves this server sealed with the member it was listed
 * for, and is opened only for a call that names the same member: it is a handle to
 * one person's record, and the portal would otherwise follow it for whoever is selected.
 */
export function sealRefs(value: unknown, member: string | undefined): unknown {
  if (Array.isArray(value)) return value.map((v) => sealRefs(v, member));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => {
      const seal = (handle: string): string => signRef(JSON.stringify([member ?? "", handle]));
      if (k === "ref" && typeof v === "string") return [k, seal(v)];
      if (k === "links" && Array.isArray(v)) return [k, v.map((link) => (typeof link === "string" ? seal(link) : link))];
      return [k, sealRefs(v, member)];
    }),
  );
}

export function unsealRef(sealed: string, member: string | undefined): string {
  const [listedFor, ref] = JSON.parse(openRef(sealed)) as [string, string];
  if (listedFor !== (member ?? "")) {
    throw new Error(`This ref was listed for ${listedFor || "the signed-in person"}. Call again with ${listedFor ? `member "${listedFor}"` : "no member"}.`);
  }
  return ref;
}
