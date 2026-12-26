import { randomBytes } from "node:crypto";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ChangeResult, SlotTarget } from "@clalit/core";
import { z } from "zod";
import { getClient, tryGateway } from "./tools.js";

export const MEMBER_PROPERTY = {
  type: "string",
  description:
    "First name of the family member to act for, exactly as list_family_members gives it. Omit for the signed-in person. Refs from a list belong to the member it was listed for: pass the same member with them.",
} as const;

const target = {
  kind: z
    .enum(["family", "specialist", "smile"])
    .describe("family: the member's own family or pediatric clinic. specialist: one doctor found with search_doctors. smile: one Clalit Smile (dental) clinic found with search_smile_clinics."),
  specialization: z.string().optional().describe("specialist only: a name or code from list_specializations."),
  service: z.string().optional().describe("smile only: a name or code from list_smile_services (required)."),
  doctor: z.string().optional().describe("specialist: the doctor's name from search_doctors (required). family, smile: only when several have a slot at the same time."),
  clinic: z.string().optional().describe("specialist: the clinic name, when the doctor works at several. smile: the clinic's name, exactly as search_smile_clinics lists it (required)."),
  city: z.string().optional().describe("specialist, smile: the city searched. Defaults to the member's home city."),
};
const memberField = { member: z.string().optional() };
const date = z.string().regex(/^\d{1,2}\.\d{1,2}\.\d{4}$/, "dd.MM.yyyy");
const time = z.string().regex(/^\d{2}:\d{2}$/, "HH:mm");

const searchSchema = z.object({
  ...memberField,
  specialization: z.string(),
  city: z.string().optional(),
  doctorName: z.string().optional(),
  nearby: z.boolean().optional(),
  page: z.number().int().min(1).optional(),
});
const smileSearchSchema = z.object({ ...memberField, service: z.string(), city: z.string().optional(), page: z.number().int().min(1).optional() });
const slotsSchema = z.object({ ...memberField, ...target, date: date.optional() });
const bookSchema = z.object({
  ...memberField,
  ...target,
  date,
  time,
  visitType: z.enum(["clinic", "phone", "video"]).optional(),
  confirmation: z.string().optional(),
});
const cancelSchema = z.object({ ...memberField, date, time, doctor: z.string().optional(), confirmation: z.string().optional() });

const pharmacyFields = {
  pharmacy: z.string().describe("The pharmacy's name, exactly as search_pharmacies lists it."),
  city: z.string().optional().describe("Its city, when the name is used in more than one."),
};
const pharmacySearchSchema = z.object({ ...memberField, query: z.string(), page: z.number().int().min(1).optional() });
const pharmacySlotsSchema = z.object({ ...memberField, ...pharmacyFields, date: date.optional() });
const pharmacyBookSchema = z.object({ ...memberField, ...pharmacyFields, date, time, confirmation: z.string().optional() });
const pharmacyCancelSchema = z.object({ ...memberField, date, time, confirmation: z.string().optional() });
const pharmacyOf = (args: { pharmacy: string; city?: string | undefined }) => ({ pharmacy: args.pharmacy, ...(args.city ? { city: args.city } : {}) });

function slotTarget(args: z.infer<typeof slotsSchema>): SlotTarget {
  if (args.kind === "family") return { kind: "family" };
  if (args.kind === "smile") {
    if (!args.service || !args.clinic) throw new Error("Clalit Smile needs service and clinic, as list_smile_services and search_smile_clinics list them.");
    return { kind: "smile", service: args.service, clinic: args.clinic, ...(args.city ? { city: args.city } : {}) };
  }
  if (!args.specialization || !args.doctor) throw new Error("A specialist needs specialization and doctor, as search_doctors lists them.");
  return {
    kind: "specialist",
    specialization: args.specialization,
    doctor: args.doctor,
    ...(args.clinic ? { clinic: args.clinic } : {}),
    ...(args.city ? { city: args.city } : {}),
  };
}

const CONFIRM_WINDOW_MS = 10 * 60_000;
const pending = new Map<string, { request: string; summary: string; expires: number }>();

/**
 * A booking or a cancellation takes two calls: the first sends nothing and
 * answers with what would change and a one-time code; the second, with the
 * same arguments and that code, does it, and only if it would still read as
 * the preview did. The code comes back through the model, so this guards
 * against a slip, not against a model set on booking: that takes the host's
 * own approval of these tools (they are marked destructive).
 */
async function twoStep(
  tool: string,
  args: { confirmation?: string | undefined },
  run: (execute: boolean, shown?: string) => Promise<ChangeResult>,
): Promise<unknown> {
  const { confirmation, ...rest } = args;
  const request = JSON.stringify([tool, rest]);
  if (!confirmation) {
    const preview = await run(false);
    const code = randomBytes(8).toString("hex");
    // Only the latest preview can be confirmed.
    pending.clear();
    pending.set(code, { request, summary: preview.summary, expires: Date.now() + CONFIRM_WINDOW_MS });
    return {
      data: preview,
      confirmation: code,
      guidance:
        "Nothing was changed. Show the user this summary (who, doctor or pharmacy, date, time, clinic) and ask. Only after the user agrees, call again with the same arguments plus this confirmation.",
    };
  }
  const entry = pending.get(confirmation);
  pending.delete(confirmation);
  if (!entry || entry.request !== request || entry.expires < Date.now()) {
    throw new Error("That confirmation is unknown, expired, or was given for different arguments. Call without confirmation to preview again.");
  }
  return { data: await run(true, entry.summary) };
}

const targetProperties = {
  kind: { type: "string", enum: ["family", "specialist", "smile"], description: target.kind.description },
  specialization: { type: "string", description: target.specialization.description },
  service: { type: "string", description: target.service.description },
  doctor: { type: "string", description: target.doctor.description },
  clinic: { type: "string", description: target.clinic.description },
  city: { type: "string", description: target.city.description },
};
const confirmationProperty = { type: "string", description: "The one-time code from the preview call, once the user has agreed." };

const pharmacyProperties = {
  pharmacy: { type: "string", description: pharmacyFields.pharmacy.description },
  city: { type: "string", description: pharmacyFields.city.description },
};

const WRITE_TOOLS = new Set(["book_appointment", "cancel_appointment", "book_pharmacy_visit", "cancel_pharmacy_visit"]);
/** Booking and cancelling are off unless the host turns them on. */
export const writesAllowed = (): boolean => process.env.CLALIT_ALLOW_BOOKING === "1";
/** Pharmacy visits sign the member in at a booking service outside Clalit's own hosts, so they are off unless the host turns them on. */
export const pharmacyAllowed = (): boolean => process.env.CLALIT_ALLOW_PHARMACY === "1";
const isPharmacy = (name: string): boolean => name.includes("pharmac");

export function appointmentTools(): Tool[] {
  return ALL_TOOLS.filter((t) => (writesAllowed() || !WRITE_TOOLS.has(t.name)) && (pharmacyAllowed() || !isPharmacy(t.name))).map((t) => ({
    ...t,
    annotations: WRITE_TOOLS.has(t.name) ? { readOnlyHint: false, destructiveHint: true } : { readOnlyHint: true },
  }));
}

const ALL_TOOLS: Tool[] = [
  {
    name: "list_family_members",
    description: "First names of the people this Clalit account can act for (the signed-in person and linked family members, such as children).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_appointments",
    description: "Upcoming appointments of the member, from the appointments application: date, time, doctor, profession, clinic, address, phone.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_specializations",
    description: "The specialist professions the member can book online (name and code), for search_doctors.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "search_doctors",
    description: "Search specialists by profession and city. Returns one page of results (the summary gives the total), each with clinic, address, distance and next free date; narrow with doctorName or city.",
    inputSchema: {
      type: "object",
      properties: {
        specialization: { type: "string", description: "A name or code from list_specializations." },
        city: { type: "string", description: "City, in Hebrew. Defaults to the member's home city." },
        doctorName: { type: "string", description: "Part of the doctor's name, in Hebrew." },
        nearby: { type: "boolean", description: "Include nearby towns (default true)." },
        page: { type: "number", description: "Results page, from 1." },
      },
      required: ["specialization"],
    },
  },
  {
    name: "list_smile_services",
    description: "The Clalit Smile (dental) services the member can book online (name and code), for search_smile_clinics. They differ by member.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "search_smile_clinics",
    description:
      "Clalit Smile (dental) clinics in the area of a city that take one service, nearest first: clinic, address, distance, phone and next free date. One page of results (the summary gives the total, `pages` the page count). The portal refuses when the member already holds a visit of that kind.",
    inputSchema: {
      type: "object",
      properties: {
        service: { type: "string", description: "A name or code from list_smile_services." },
        city: { type: "string", description: "City, in Hebrew. Defaults to the member's home city." },
        page: { type: "number", description: "Results page, from 1." },
      },
      required: ["service"],
    },
  },
  {
    name: "find_appointment_slots",
    description:
      "Free appointment slots. kind=family: the member's family or pediatric clinic. kind=specialist: one doctor from search_doctors. kind=smile: one dental clinic from search_smile_clinics. Without a date, the first day with free slots; with one, that day. Also lists the days with free slots in that month.",
    inputSchema: {
      type: "object",
      properties: { ...targetProperties, date: { type: "string", description: "dd.MM.yyyy" } },
      required: ["kind"],
    },
  },
  {
    name: "book_appointment",
    description:
      "Book one free slot from find_appointment_slots. Two calls: without confirmation it books nothing and returns a summary and a confirmation code; show the summary to the user, and only after they agree call again with the same arguments plus the code.",
    inputSchema: {
      type: "object",
      properties: {
        ...targetProperties,
        date: { type: "string", description: "dd.MM.yyyy" },
        time: { type: "string", description: "HH:mm, exactly as the slot lists it." },
        visitType: { type: "string", enum: ["clinic", "phone", "video"], description: "Default clinic." },
        confirmation: confirmationProperty,
      },
      required: ["kind", "date", "time"],
    },
  },
  {
    name: "cancel_appointment",
    description:
      "Cancel one upcoming appointment from list_appointments, named by its date and time. Two calls, as book_appointment: preview first, then the same arguments plus the confirmation code after the user agrees.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "dd.MM.yyyy" },
        time: { type: "string", description: "HH:mm" },
        doctor: { type: "string", description: "Only when two visits share the date and time." },
        confirmation: confirmationProperty,
      },
      required: ["date", "time"],
    },
  },
  {
    name: "search_pharmacies",
    description: "Clalit pharmacies that take booked visits, by part of a name or a city (in Hebrew): name, address, city.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "Part of the pharmacy's name, or a city, in Hebrew." }, page: { type: "number", description: "Results page, from 1 (100 a page)." } },
      required: ["query"],
    },
  },
  {
    name: "find_pharmacy_slots",
    description: "Free times for a visit at one pharmacy from search_pharmacies. Without a date, the first day with free times; with one, that day. Also lists the days with free times.",
    inputSchema: { type: "object", properties: { ...pharmacyProperties, date: { type: "string", description: "dd.MM.yyyy" } }, required: ["pharmacy"] },
  },
  {
    name: "list_pharmacy_visits",
    description: "Upcoming booked pharmacy visits of the member: date, time, pharmacy. list_appointments does not show them.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "book_pharmacy_visit",
    description:
      "Book one free time from find_pharmacy_slots. Two calls: without confirmation it books nothing and returns a summary and a confirmation code; show the summary to the user, and only after they agree call again with the same arguments plus the code.",
    inputSchema: {
      type: "object",
      properties: {
        ...pharmacyProperties,
        date: { type: "string", description: "dd.MM.yyyy" },
        time: { type: "string", description: "HH:mm, exactly as the slot lists it." },
        confirmation: confirmationProperty,
      },
      required: ["pharmacy", "date", "time"],
    },
  },
  {
    name: "cancel_pharmacy_visit",
    description:
      "Cancel one upcoming pharmacy visit from list_pharmacy_visits, named by its date and time. Two calls, as book_pharmacy_visit: preview first, then the same arguments plus the confirmation code after the user agrees.",
    inputSchema: {
      type: "object",
      properties: { date: { type: "string", description: "dd.MM.yyyy" }, time: { type: "string", description: "HH:mm" }, confirmation: confirmationProperty },
      required: ["date", "time"],
    },
  },
];

const FAMILY_GUIDANCE = "Pass a name as `member` to any other tool to act for that person.";

/**
 * The members of a gateway family answer, or undefined when it was not understood: a failed status or a
 * missing list is not "no family". The log line carries counts only.
 */
export function gatewayFamilyMembers(result: { header?: { statusCode?: unknown }; body?: { family?: unknown } }): Array<{ firstName: string }> | undefined {
  const rejected = (rule: string): undefined => void console.error(`[clalit-mcp] gateway family answer rejected: ${rule}`);
  if (result.header?.statusCode !== 0) return rejected("the status code is not 0");
  const members = result.body?.family;
  if (!Array.isArray(members)) return rejected("there is no family list");
  if (members.length === 0) return rejected("the family list is empty");
  const unnamed = members.filter((m) => typeof m?.firstName !== "string" || !m.firstName.trim()).length;
  if (unnamed) return rejected(`${unnamed} of ${members.length} members have no first name`);
  return members as Array<{ firstName: string }>;
}

/** The family roster through the headless gateway, or undefined to fall back to the WebForms scrape. */
async function familyFromGateway(): Promise<{ data: Array<{ name: string }>; guidance: string } | undefined> {
  const result = await tryGateway((gateway) => gateway.family());
  const members = result && gatewayFamilyMembers(result);
  if (!members) return undefined;
  // Match the WebForms tabs this falls back to: they exist only when the account has linked members,
  // and then include the signed-in person; a solo account has no roster. So drop a lone self.
  const roster = members.length > 1 ? members : [];
  return { data: roster.map((m) => ({ name: m.firstName })), guidance: FAMILY_GUIDANCE };
}

/** Returns the result, or undefined when the name is not one of these tools. */
export async function callAppointmentTool(name: string, raw: Record<string, unknown>): Promise<unknown | undefined> {
  if (!ALL_TOOLS.some((t) => t.name === name)) return undefined;
  if (WRITE_TOOLS.has(name) && !writesAllowed()) throw new Error("Booking and cancelling are turned off on this server (CLALIT_ALLOW_BOOKING=1 turns them on).");
  if (isPharmacy(name) && !pharmacyAllowed()) throw new Error("Pharmacy visits are turned off on this server (CLALIT_ALLOW_PHARMACY=1 turns them on).");
  // The family roster reads headlessly through the app gateway when a trusted device is set up, so it
  // works even after Clalit has ended the WebForms session. Falls back to the WebForms scrape otherwise.
  if (name === "list_family_members") {
    const fromGateway = await familyFromGateway();
    if (fromGateway) return fromGateway;
  }
  const client = await getClient();
  const appointments = client.appointments;
  const member = z.object(memberField).parse(raw).member;
  switch (name) {
    case "list_family_members":
      return { data: (await client.familyMembers()).map(({ name }) => ({ name })), guidance: FAMILY_GUIDANCE };
    case "list_appointments":
      return { data: await appointments.list(member) };
    case "list_specializations":
      return { data: await appointments.specializations(member) };
    case "search_doctors": {
      const { member: _, ...query } = searchSchema.parse(raw);
      return { data: await appointments.searchDoctors(member, query) };
    }
    case "list_smile_services":
      return { data: await appointments.smileServices(member) };
    case "search_smile_clinics": {
      const { member: _, ...query } = smileSearchSchema.parse(raw);
      return { data: await appointments.searchSmileClinics(member, query) };
    }
    case "find_appointment_slots": {
      const args = slotsSchema.parse(raw);
      return { data: await appointments.slots(member, slotTarget(args), args.date) };
    }
    case "book_appointment": {
      const args = bookSchema.parse(raw);
      const request = {
        date: args.date,
        time: args.time,
        ...(args.kind !== "specialist" && args.doctor ? { doctor: args.doctor } : {}),
        ...(args.visitType ? { visitType: args.visitType } : {}),
      };
      return twoStep(name, args, (execute, shown) => appointments.book(member, slotTarget(args), request, execute, shown));
    }
    case "cancel_appointment": {
      const args = cancelSchema.parse(raw);
      const selector = { date: args.date, time: args.time, ...(args.doctor ? { doctor: args.doctor } : {}) };
      return twoStep(name, args, (execute, shown) => appointments.cancel(member, selector, execute, shown));
    }
    case "search_pharmacies": {
      const args = pharmacySearchSchema.parse(raw);
      return { data: await client.pharmacy.search(member, args.query, args.page) };
    }
    case "find_pharmacy_slots": {
      const args = pharmacySlotsSchema.parse(raw);
      return { data: await client.pharmacy.slots(member, pharmacyOf(args), args.date) };
    }
    case "list_pharmacy_visits":
      return { data: await client.pharmacy.list(member) };
    case "book_pharmacy_visit": {
      const args = pharmacyBookSchema.parse(raw);
      return twoStep(name, args, (execute, shown) => client.pharmacy.book(member, pharmacyOf(args), { date: args.date, time: args.time }, execute, shown));
    }
    case "cancel_pharmacy_visit": {
      const args = pharmacyCancelSchema.parse(raw);
      return twoStep(name, args, (execute, shown) => client.pharmacy.cancel(member, { date: args.date, time: args.time }, execute, shown));
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
