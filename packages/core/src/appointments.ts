/**
 * The portal's appointments application ("Zimunet"): upcoming visits, free
 * slots (family, specialists, Clalit Smile dental clinics), booking and
 * cancelling. It is a separate application on the portal origin that the
 * portal signs the selected family member into.
 *
 * Slot and visit ids are minted per listing and go stale with the next one, so
 * nothing here hands an id out: a booking or a cancellation names the visit by
 * date, time and doctor and is resolved again inside the same call.
 */
import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";
import { PORTAL_ORIGIN } from "./constants.js";
import { ClalitError, ParseError, ReauthenticationRequired, UpstreamError } from "./errors.js";
import { FamilyError, type FamilyScope } from "./family.js";
import { checkList, listError } from "./list-check.js";
import type { ClalitTransport } from "./transport.js";
import { assertPageStatus, readPage, readText } from "./transport.js";
import { assertNotFailedPage } from "./webforms.js";

const TAMUZ = "/OnlineWeb/Services/Tamuz/TamuzTransfer.aspx";
const TAMUZ_HANDOVER = "/OnlineWeb/Services/Tamuz/TamuzTransferContentByService.aspx?MethodName=TransferWithAuth";
const ZIMUNET_LOGIN = "/Zimunet/Visits/Login";
const ZIMUNET_HOME = "/Zimunet/";
const FAMILY_SLOTS = "/Zimunet/AvailableVisit/Family/Family";
const DIARY = "/Zimunet/Diary";
const SEARCH_DIARIES = "/Zimunet/Diary/SearchDiaries";
const SMILE = "/Zimunet/SmileClinic/Index/ClalitSmile";
const SEARCH_SMILE = "/Zimunet/SmileClinic/SearchSmileClinicsDiaries";
const PHARMACY = "/Zimunet/Pharmacy";
const NO_VISIT = "00000000-0000-0000-0000-000000000000";

/** The only paths that change anything. A link from the portal is followed as a write only when it matches. */
const CREATE_PATH = /^\/Zimunet\/AvailableVisit\/Create(Family)?\/[\w-]+$/;
const CANCEL_PATH = /^\/Zimunet\/Visit\/Cancel\/[\w-]+$/;
const VISIT_TYPE_DIALOG_PATH = /^\/Zimunet\/AvailableVisit\/ShowSelect\w+VisitType$/;
const CANCEL_DIALOG_PATH = /^\/Zimunet\/Visit\/ShowCancelVisit\/[\w-]+$/;
const SLOTS_PAGE_PATH = /^\/Zimunet\/AvailableVisit\/(Index|Smile)\/[\w-]+$/;

const DATE_RE = /\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/;
/** A whole entry of a calendar's `availableDays`. */
const DAY_RE = /^\d{1,2}\.\d{1,2}\.\d{4}$/;

export class AppointmentError extends ClalitError {
  constructor(message: string) {
    super("APPOINTMENT", message);
  }
}

/** A write was sent and nothing proves what came of it: it is not to be sent again before the list is checked. */
export function unknownOutcome(err: unknown, listTool: "list_appointments" | "list_pharmacy_visits"): AppointmentError {
  // A timeout's own text says to try again, which is the one thing not to do here.
  const reason = err instanceof ClalitError && err.code === "TIMEOUT" ? "the request timed out" : err instanceof Error ? err.message : "unknown error";
  return new AppointmentError(`The request was sent, but its outcome is not known (${reason}). It may have gone through: check ${listTool} before trying again.`);
}

export interface Visit {
  date: string;
  time: string;
  doctor: string;
  profession: string;
  clinic: string;
  address?: string;
  phone?: string;
  canCancel: boolean;
}

export interface Slot {
  time: string;
  doctor: string;
  profession?: string;
  clinic?: string;
}

export interface SlotsResult {
  /** What the slots are for, as the portal titles the page (a doctor, or family and pediatric medicine). */
  title: string;
  clinic?: string;
  address?: string;
  phone?: string;
  /** The day the slots are of (dd.MM.yyyy); absent when the portal showed no day. */
  date?: string;
  /** Days with free slots in the month of `date` (dd.MM.yyyy). */
  availableDays: string[];
  slots: Slot[];
  message?: string;
}

export interface Specialization {
  code: string;
  name: string;
}

export interface DoctorResult {
  doctor: string;
  profession: string;
  clinic: string;
  address?: string;
  distance?: string;
  phone?: string;
  nextAvailable?: string;
}

export interface DoctorSearch {
  /** A name or code from `specializations()`. */
  specialization: string;
  /** Defaults to the member's home city. */
  city?: string;
  doctorName?: string;
  /** Include nearby towns (the portal's default). */
  nearby?: boolean;
  /** The portal lists a handful of results a page; 1 when omitted. */
  page?: number;
}

export type SmileClinic = Omit<DoctorResult, "doctor" | "profession">;

export interface SmileSearch {
  /** A name or code from `smileServices()`. */
  service: string;
  /** Defaults to the member's home city; the portal answers with the clinics of its area, nearest first. */
  city?: string;
  page?: number;
}

/** Whose diary: the member's family or pediatric clinic, one specialist found by a search, or one Clalit Smile (dental) clinic. */
export type SlotTarget =
  | { kind: "family" }
  | ({ kind: "specialist"; doctor: string; clinic?: string } & DoctorSearch)
  | ({ kind: "smile"; clinic: string } & SmileSearch);

export type VisitType = "clinic" | "phone" | "video";

export interface BookRequest {
  date: string;
  time: string;
  /** Needed when several doctors (or dental providers) have a slot at that time. */
  doctor?: string;
  visitType?: VisitType;
}

export interface VisitSelector {
  date: string;
  time: string;
  doctor?: string;
}

export interface ChangeResult {
  /** False for a preview: nothing was sent. */
  done: boolean;
  /** The family member the change is for (absent on an account with no linked members). */
  member?: string;
  summary: string;
  /** After a booking, the visit as the portal now lists it. */
  visit?: Visit;
}

const text = (s: string): string => s.replace(/\s+/g, " ").trim();
const afterColon = (s: string): string => text(s.slice(s.indexOf(":") + 1));
const pad = (date: string): string => {
  const m = DATE_RE.exec(date);
  return m ? `${m[1]!.padStart(2, "0")}.${m[2]!.padStart(2, "0")}.${m[3]}` : date;
};
/** The portal cuts long names short in lists, so either may be the start of the other. */
const sameName = (a: string, b: string): boolean => {
  const x = text(a), y = text(b);
  return x !== "" && y !== "" && (x.startsWith(y) || y.startsWith(x));
};

export function parseGreetingName(html: string): string {
  return text(cheerio.load(html)("h2.greeting span").first().text());
}

type LinkedVisit = Visit & { cancelLink?: string };

/** What only a visit holds. The "no visits" row has none of these, and no date. */
const VISIT_PARTS = ".visitDateTime, .doctorName, .professionName, .futureVisitLeftColumn, .clinicDetails, a.cancelVisitButton";
const TIME_RE = /^\d{2}:\d{2}$/;

export function parseVisits(html: string): LinkedVisit[] {
  const $ = cheerio.load(html);
  const section = $("#futureVisitsSection");
  if (!section.length) {
    assertNotFailedPage(html);
    throw listError({ code: "LIST_PART_MISSING", part: "visits section" });
  }
  const holdsVisit = (el: ReturnType<typeof $>): boolean => el.find(VISIT_PARTS).length > 0 || DATE_RE.test(el.text());
  const visits: LinkedVisit[] = [];
  let unread = 0;
  const seen: AnyNode[] = [];
  section.find("li").each((_, li) => {
    const el = $(li);
    // One entry is counted once: what is inside a row read already, or around a visit row, is not another.
    if (el.find("li.visit").length || el.parents("li").toArray().some((p) => seen.includes(p))) return;
    if (!el.hasClass("visit")) {
      if (holdsVisit(el)) {
        unread++;
        seen.push(li);
      }
      return;
    }
    seen.push(li);
    const when = el.find("span.visitDateTime").map((__, s) => text($(s).text())).get();
    const [date = "", time = ""] = when;
    if (!DATE_RE.test(date) || !TIME_RE.test(time)) {
      if (holdsVisit(el)) unread++;
      return;
    }
    const details = el.find(".futureVisitLeftColumn div.clinicDetails").map((__, d) => text($(d).text())).get();
    const address = details.find((d) => d.startsWith("כתובת"));
    const phone = text(el.find(".clinicTelephone").first().text());
    const cancelLink = el.find("a.cancelVisitButton").attr("data-action-link");
    visits.push({
      date: pad(date),
      time,
      doctor: text(el.find(".doctorName").first().text()),
      profession: text(el.find(".professionName").first().text()),
      clinic: text(el.find("a.clinicDetails").first().text()),
      ...(address ? { address: afterColon(address) } : {}),
      ...(phone ? { phone } : {}),
      canCancel: Boolean(cancelLink),
      ...(cancelLink ? { cancelLink } : {}),
    });
  });
  const outside = section.clone();
  outside.find("li").remove();
  if (holdsVisit(outside)) unread++;
  if (unread) assertNotFailedPage(html);
  checkList({ rows: visits.length, unread: [{ code: "LIST_UNREAD_ROWS", count: unread, of: unread + visits.length, kind: "visit" }] });
  return visits;
}

type LinkedSlot = Slot & { link: string; direct: boolean };

/**
 * Slots of one day: the `#queues` block of a slots page, or the fragment the day and month calls answer with.
 * `unread` counts what reads as a slot and could not be listed, of `of`.
 */
export function parseSlots(html: string): { date?: string; slots: LinkedSlot[]; unread: number; of: number } {
  const $ = cheerio.load(html);
  const scope = $("#queues").length ? $("#queues") : $("body");
  const header = DATE_RE.exec(scope.find("header").first().text());
  const rows = scope.find("li[data-doctor-license]");
  const slots = rows
    .map((_, li) => {
      const el = $(li);
      const a = el.find("a[data-action-link]").first();
      const profession = el.attr("data-family-doctor-profession");
      const clinic = el.find(".clinicName").text();
      return {
        time: text(el.children("span").first().text()),
        doctor: text(el.find(".doctorName").text()),
        ...(profession ? { profession } : {}),
        ...(clinic ? { clinic: afterColon(clinic) } : {}),
        link: a.attr("data-action-link") ?? "",
        direct: a.hasClass("createVisitButton"),
      };
    })
    .get()
    .filter((s) => s.time && s.link);
  // With no rows at all, what a row holds tells that they were renamed.
  const stray = rows.length
    ? 0
    : Math.max(...[".doctorName", "a.createVisitButton, a.selectVisitType, a[data-action-link*='AvailableVisit']"].map((s) => scope.find(s).length));
  // Slots under no readable day cannot be told to be of any day.
  const unread = header ? rows.length - slots.length + stray : rows.length + stray;
  return { ...(header ? { date: pad(header[0]) } : {}), slots, unread, of: rows.length + stray };
}

/** Throws for slots that could not be read; the caller has checked for a failed page first. */
function checkSlots({ slots, unread, of }: ReturnType<typeof parseSlots>): void {
  checkList({ rows: slots.length, unread: [{ code: "LIST_UNREAD_ROWS", count: unread, of, kind: "slot" }] });
}

/** A calendar's days as dd.MM.yyyy. One that is not a date is an error: left out, it would read as a day with nothing free. */
function calendarDays(entries: unknown[]): string[] {
  const days = entries.filter((e): e is string => typeof e === "string" && DAY_RE.test(e));
  checkList({ rows: days.length, unread: [{ code: "LIST_UNREAD_ROWS", count: entries.length - days.length, of: entries.length, kind: "calendar day" }] });
  return days.map(pad);
}

interface SlotsContext {
  title: string;
  clinic?: string;
  visitId: string;
  professionType: string;
  availableDays: string[];
  message?: string;
}

export function parseSlotsContext(html: string): SlotsContext {
  const $ = cheerio.load(html);
  const days = /availableDays:\s*\[([^\]]*)\]/.exec(html)?.[1];
  const professionType = /professionType:\s*'(\w+)'/.exec(html)?.[1];
  if (!professionType || !$("#queues").length) {
    throw new ParseError("NO_SLOTS_PAGE", text($("#messagesContainer, #availableVisitsMessage, .content").text()) || "The portal did not open a slots page.");
  }
  if (days === undefined) {
    assertNotFailedPage(html);
    throw listError({ code: "LIST_PART_MISSING", part: "slots calendar" });
  }
  // The entries of the script's array, unquoted; a trailing comma adds none.
  const entries = days.split(",").map((d) => d.trim()).filter(Boolean).map((d) => d.replace(/^(['"])(.*)\1$/, "$2"));
  if (!entries.every((d) => DAY_RE.test(d))) assertNotFailedPage(html);
  const clinic = text($("#availableVisitsClinicDetails").text());
  const message = text($("#availableVisitsMessage").text());
  return {
    title: text($("#diaryName").text()),
    ...(clinic ? { clinic } : {}),
    visitId: /visitId:\s*'([\w-]+)'/.exec(html)?.[1] ?? NO_VISIT,
    professionType,
    availableDays: calendarDays(entries),
    ...(message ? { message } : {}),
  };
}

export function parseSpecializations(html: string): {
  items: Array<Specialization & { group: string }>;
  defaultCity: string;
  /** All the select's options, the placeholder included; 0 when there is no select. */
  options: number;
  /** Options other than the placeholder that have no name. */
  unnamed: number;
} {
  const $ = cheerio.load(html);
  const all = $("#SelectedSpecializationCode option")
    .map((_, o) => {
      const groups = /\d+/.exec($(o).attr("data-groups") ?? "");
      return { code: $(o).attr("value") ?? "", name: text($(o).text()), group: groups?.[0] ?? "0" };
    })
    .get();
  const real = all.filter((s) => s.code !== "0");
  const items = real.filter((s) => s.name);
  return { items, defaultCity: $("#SelectedCityName").attr("value") ?? "", options: all.length, unnamed: real.length - items.length };
}

type LinkedDoctor = DoctorResult & { link?: string };

/** What only a result row holds. */
const RESULT_PARTS = ["a.diaryButton", ".doctorName", ".professionName", ".clinicDetails", ".visitDateTime"];

/** A specialist search lists doctors; a Clalit Smile search lists clinics in the same rows, with no doctor and no `.diaryClinic` wrapper. */
export function parseDoctors(fragment: string): { summary: string; doctors: LinkedDoctor[] } {
  const $ = cheerio.load(fragment);
  const doctors = $("li.diary")
    // The portal puts advertisements between the results: a row with no words and nothing a result holds is not one.
    .filter((_, li) => text($(li).text()) !== "" || $(li).find(RESULT_PARTS.join()).length > 0)
    .map((_, li) => {
      const el = $(li);
      const box = el.find(".diaryClinic").length ? el.find(".diaryClinic") : el;
      const details = box.find("div.clinicDetails").map((__, d) => text($(d).text())).get();
      const address = details.find((d) => d.startsWith("כתובת"));
      const distance = details.find((d) => d.startsWith("מרחק"));
      const phone = text(el.find(".clinicTelephone").first().text());
      const next = DATE_RE.exec(el.find("span.visitDateTime").first().text() || (details.find((d) => d.startsWith("מועד")) ?? ""));
      const link = el.find("a.diaryButton").attr("data-action-link");
      return {
        doctor: text(el.find(".doctorName").first().text()),
        profession: text(el.find(".professionName").first().text()),
        clinic: text(box.find("a.clinicDetails").first().text()),
        ...(address ? { address: afterColon(address) } : {}),
        ...(distance ? { distance: afterColon(distance) } : {}),
        ...(phone ? { phone } : {}),
        ...(next ? { nextAvailable: pad(next[0]) } : {}),
        ...(link ? { link } : {}),
      };
    })
    .get();
  return { summary: text($("h2").first().text()), doctors };
}

interface AjaxAnswer {
  errorType: number;
  data: unknown;
  message?: unknown;
}

/** A message comes as a dialog fragment; its words are in `.content`, beside a close button. */
const htmlText = (value: unknown): string => {
  if (typeof value !== "string") return "";
  const $ = cheerio.load(value);
  return text($(".content").text() || $.root().text());
};
/** What the application said in words, when an answer carries a message in place of a result. */
const said = (answer: AjaxAnswer): string => htmlText(answer.data) || htmlText(answer.message);

/** Called before a read is answered "none": the fragments it came with must not be a failure. */
function assertNotFailedAnswer(answer: AjaxAnswer, ...fragments: unknown[]): void {
  for (const fragment of [answer.data, answer.message, ...fragments]) {
    // Wrapped, so that words sent with no tags of their own are looked at too.
    if (typeof fragment === "string") assertNotFailedPage(`<div>${fragment}</div>`);
  }
}

/** A search answer as rows; an empty result only when its fragment did not fail and was understood. `name` is what every row has. */
function found(answer: AjaxAnswer, name: "doctor" | "clinic"): ReturnType<typeof parseDoctors> {
  if (typeof answer.data !== "string") {
    assertNotFailedAnswer(answer);
    const words = said(answer);
    if (!words) throw listError({ code: "LIST_PART_MISSING", part: "search results" });
    return { summary: words, doctors: [] };
  }
  const result = parseDoctors(answer.data);
  const rows = result.doctors.length;
  const unnamed = result.doctors.filter((d) => !d[name]).length;
  const $ = cheerio.load(answer.data);
  const stray = rows ? 0 : Math.max(...RESULT_PARTS.map((s) => $(s).length));
  const noSummary = !rows && !$("h2").toArray().some((h) => text($(h).text()));
  if (!rows || unnamed) assertNotFailedAnswer(answer);
  if (unnamed || stray) throw listError({ code: "LIST_UNREAD_ROWS", count: unnamed || stray, of: rows || stray, kind: "search result" });
  if (noSummary) throw listError({ code: "LIST_PART_MISSING", part: "search summary" });
  return result;
}

export class ClalitAppointments {
  constructor(
    private readonly transport: ClalitTransport,
    private readonly family: FamilyScope,
  ) {}

  list(member?: string): Promise<Visit[]> {
    return this.family.run(member, async (selected) => this.#visits(await this.#enter(selected)).map(({ cancelLink: _, ...visit }) => visit));
  }

  specializations(member?: string): Promise<Specialization[]> {
    return this.family.run(member, async (selected) => {
      await this.#enter(selected);
      return (await this.#form(DIARY)).items.map(({ code, name }) => ({ code, name }));
    });
  }

  /** One page of the portal's results; narrow with a doctor name or a city, or ask for the next page. */
  searchDoctors(member: string | undefined, query: DoctorSearch): Promise<{ summary: string; doctors: DoctorResult[] }> {
    return this.family.run(member, async (selected) => {
      await this.#enter(selected);
      const found = await this.#search(query);
      return { summary: found.summary, doctors: found.doctors.map(({ link: _, ...doctor }) => doctor) };
    });
  }

  /** The dental services the member can book online at Clalit Smile; they differ by member. */
  smileServices(member?: string): Promise<Specialization[]> {
    return this.family.run(member, async (selected) => {
      await this.#enter(selected);
      return (await this.#form(SMILE)).items.map(({ code, name }) => ({ code, name }));
    });
  }

  searchSmileClinics(member: string | undefined, query: SmileSearch): Promise<{ summary: string; pages: number; clinics: SmileClinic[] }> {
    return this.family.run(member, async (selected) => {
      await this.#enter(selected);
      const found = await this.#searchSmile(query);
      return { ...found, clinics: found.clinics.map(({ link: _, ...clinic }) => clinic) };
    });
  }

  slots(member: string | undefined, target: SlotTarget, date?: string): Promise<SlotsResult> {
    return this.family.run(member, async (selected) => {
      await this.#enter(selected);
      const found = await this.#slots(target, date);
      return { ...found, slots: found.slots.map(({ link: _, direct: __, ...slot }) => slot) };
    });
  }

  /**
   * Books one free slot. With `execute` false nothing is sent: the answer is what would be booked.
   * `shown` is the summary the user agreed to; a booking that would now read differently is not sent.
   */
  book(member: string | undefined, target: SlotTarget, request: BookRequest, execute: boolean, shown?: string): Promise<ChangeResult> {
    return this.family.run(member, async (selected) => {
      const date = pad(request.date);
      const home = await this.#enter(selected);
      const greeted = parseGreetingName(home);
      if (this.#visits(home).some((v) => v.date === date && v.time === request.time)) {
        throw new AppointmentError(`There is already a visit on ${date} at ${request.time}.`);
      }
      const visitType = request.visitType ?? "clinic";
      const found = await this.#slots(target, date);
      const matches = found.slots.filter((s) => s.time === request.time && (!request.doctor || sameName(s.doctor, request.doctor)));
      if (matches.length !== 1) {
        throw new AppointmentError(
          matches.length > 1
            ? `Several doctors have a slot at ${request.time} on ${date}: ${matches.map((s) => s.doctor).join(", ")}. Name the doctor.`
            : `No free slot at ${request.time} on ${date}. Free that day: ${found.slots.map((s) => s.time).join(", ") || "none"}.`,
        );
      }
      const slot = matches[0]!;
      const summary = [
        selected ? `for ${selected}` : "",
        `${slot.doctor || found.title}${slot.profession ? ` (${slot.profession})` : ""}`,
        `${date} ${slot.time}`,
        slot.clinic ?? found.clinic ?? "",
        visitType,
      ].filter(Boolean).join(" | ");
      if (!execute) return { done: false, ...(selected ? { member: selected } : {}), summary };
      if (shown !== undefined && shown !== summary) throw new AppointmentError(`The slot changed since the preview. It would now be: ${summary}. Preview again.`);
      // A link that names an existing visit would move that visit instead of adding one.
      const refuseMove = (link: string): void => {
        const moves = new URL(link, PORTAL_ORIGIN).searchParams.get("currentVisitId");
        if (moves && moves !== NO_VISIT) throw new AppointmentError("The portal offered this slot as a change to an existing visit. Nothing was booked.");
      };
      refuseMove(slot.link);

      let createLink = slot.link;
      if (!slot.direct) {
        const dialog = await this.#ajax(this.#link(slot.link, VISIT_TYPE_DIALOG_PATH));
        const wanted = { clinic: /Regular|Clinic/i, phone: /Phone/i, video: /Video/i }[visitType];
        const $ = cheerio.load(String(dialog.data));
        const options = $("a[id*='VisitType_'][data-action-link]").map((_, a) => ({ id: $(a).attr("id")!, link: $(a).attr("data-action-link")! })).get();
        const option = options.find((o) => wanted.test(o.id.slice(o.id.indexOf("VisitType_"))));
        if (!option) throw new AppointmentError(`This slot is not offered as a ${visitType} visit. Offered: ${options.map((o) => o.id.replace(/^btn\w+?VisitType_/, "")).join(", ") || "none"}.`);
        createLink = option.link;
      } else if (visitType !== "clinic") {
        throw new AppointmentError("This slot is an in-clinic visit only.");
      }
      refuseMove(createLink);
      const answer = await this.#write(createLink, CREATE_PATH);

      const visit = (await this.#visitsAfterWrite(greeted)).find((v) => v.date === date && v.time === slot.time);
      if (!visit) {
        throw new AppointmentError(`No visit on ${date} at ${slot.time} is listed after the request. The portal said: ${said(answer) || "nothing"}. Check the appointments list before trying again.`);
      }
      const { cancelLink: _, ...booked } = visit;
      return { done: true, ...(selected ? { member: selected } : {}), summary, visit: booked };
    });
  }

  /** Cancels one upcoming visit. With `execute` false nothing is sent: the answer is what would be cancelled. */
  cancel(member: string | undefined, selector: VisitSelector, execute: boolean, shown?: string): Promise<ChangeResult> {
    return this.family.run(member, async (selected) => {
      const date = pad(selector.date);
      const home = await this.#enter(selected);
      const greeted = parseGreetingName(home);
      const matches = this.#visits(home).filter(
        (v) => v.date === date && v.time === selector.time && (!selector.doctor || sameName(v.doctor, selector.doctor)),
      );
      if (matches.length !== 1) throw new AppointmentError(`${matches.length || "No"} upcoming visit(s) on ${date} at ${selector.time}.`);
      const visit = matches[0]!;
      if (!visit.cancelLink) throw new AppointmentError("The portal does not offer cancelling this visit online.");
      const dialog = await this.#ajax(this.#link(visit.cancelLink, CANCEL_DIALOG_PATH));
      const $ = cheerio.load(String(dialog.data));
      const summary = [selected ? `for ${selected}` : "", text($("#visitSummary").text())].filter(Boolean).join(" | ");
      const confirm = $("#cancelVisitButtonOk").attr("data-action-link");
      if (!confirm) throw new ParseError("NO_CANCEL_BUTTON", "The portal's cancel dialog has no confirm button.");
      if (!execute) return { done: false, ...(selected ? { member: selected } : {}), summary };
      if (shown !== undefined && shown !== summary) throw new AppointmentError(`The visit changed since the preview. It would now be: ${summary}. Preview again.`);

      const answer = await this.#write(confirm, CANCEL_PATH);
      const still = (await this.#visitsAfterWrite(greeted)).some((v) => v.date === date && v.time === selector.time && v.doctor === visit.doctor);
      if (still) throw new AppointmentError(`The visit is still listed after the request. The portal said: ${said(answer) || "nothing"}.`);
      return { done: true, ...(selected ? { member: selected } : {}), summary };
    });
  }

  /**
   * Where the appointments application sends the member to book a pharmacy visit:
   * another application, with a hand-over for whoever this one opened for.
   */
  pharmacyHandover(member: string | undefined): Promise<string> {
    return this.family.run(member, async (selected) => {
      await this.#enter(selected);
      const res = await this.transport.request(PORTAL_ORIGIN + PHARMACY, { headers: { referer: PORTAL_ORIGIN + ZIMUNET_HOME } });
      const body = await readText(res);
      // A session opened from the app token gets the hand-over as a script redirect, not a 302.
      const location = res.status === 302 ? res.headers.get("location") : /window\.location\.href\s*=\s*'([^']+)'/.exec(body)?.[1];
      if (!location) throw new ParseError("NO_PHARMACY_HANDOVER", "The appointments application did not hand over to pharmacy booking.");
      return location;
    });
  }

  /** The home page's upcoming visits; none only on a page that did not fail, so a cancellation is not "confirmed" by a fault. */
  #visits(home: string): LinkedVisit[] {
    const visits = parseVisits(home);
    if (visits.length === 0) assertNotFailedPage(home);
    return visits;
  }

  /** A search page and what can be picked on it. */
  async #form(path: string): Promise<ReturnType<typeof parseSpecializations>> {
    const page = await this.#page(path);
    const form = parseSpecializations(page);
    if (form.items.length === 0 || form.unnamed) assertNotFailedPage(page);
    if (!form.options) throw listError({ code: "LIST_PART_MISSING", part: "search form" });
    checkList({ rows: form.items.length, unread: [{ code: "LIST_UNREAD_ROWS", count: form.unnamed, of: form.items.length + form.unnamed, kind: "form option" }] });
    return form;
  }

  /**
   * Sends a booking or a cancellation, once. A refusal is passed on as it is; any
   * other failure, or an answer that is not the application's, leaves the outcome unknown.
   */
  async #write(link: string, expected: RegExp): Promise<AjaxAnswer> {
    const path = this.#link(link, expected); // Outside the try: a rejected link means nothing was sent.
    try {
      const answer = await this.#ajax(path);
      if (typeof answer?.errorType !== "number") throw new ParseError("NO_ANSWER", "The appointments application did not answer in its usual shape.");
      return answer;
    } catch (err) {
      // A bot challenge refuses only with 401 or 403: the text it is told by can also sit on an ordinary page.
      const blocked = err instanceof UpstreamError && err.code === "BOT_CHALLENGE" && (err.status === 401 || err.status === 403);
      if (blocked || err instanceof AppointmentError || err instanceof ReauthenticationRequired) throw err;
      throw unknownOutcome(err, "list_appointments");
    }
  }

  /**
   * The visits list after a write. A visit missing from a page proves nothing unless
   * the page is the list: status 200, the same member greeted, the future visits section.
   */
  async #visitsAfterWrite(greeted: string): Promise<LinkedVisit[]> {
    try {
      const res = await this.#request(ZIMUNET_HOME);
      const html = await readText(res);
      if (res.status !== 200 || parseGreetingName(html) !== greeted || !cheerio.load(html)("#futureVisitsSection").length) {
        throw new ParseError("NOT_THE_LIST", "the page that came back is not the member's appointments list");
      }
      return this.#visits(html);
    } catch (err) {
      throw unknownOutcome(err, "list_appointments");
    }
  }

  /**
   * Signs the selected member into Zimunet, as opening "appointments" in the
   * portal does, and returns its landing page. Fails closed when Zimunet greets
   * anyone but the member the call is for.
   */
  async #enter(expected: string | undefined): Promise<string> {
    await readText(await this.transport.request(PORTAL_ORIGIN + TAMUZ));
    const handover = await readText(await this.transport.request(PORTAL_ORIGIN + TAMUZ_HANDOVER));
    const $ = cheerio.load(handover);
    const form = $("form").first();
    if (new URL(form.attr("action") ?? "", PORTAL_ORIGIN).href !== PORTAL_ORIGIN + ZIMUNET_LOGIN) {
      throw new ParseError("NO_HANDOVER", "The portal did not offer the appointments hand-over form.");
    }
    const body = new URLSearchParams();
    form.find("input[name]").each((_, el) => body.set($(el).attr("name")!, $(el).attr("value") ?? ""));
    const res = await this.transport.request(PORTAL_ORIGIN + ZIMUNET_LOGIN, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    await res.arrayBuffer();
    // An error status is refused here; a redirect carries no greeting, which asks to sign in again.
    const landing = await this.#request(ZIMUNET_HOME);
    const home = await readText(landing);
    if (landing.status >= 400) assertPageStatus(landing.status);
    const greeted = parseGreetingName(home);
    if (!greeted) throw new ReauthenticationRequired();
    if (expected !== undefined && greeted !== expected) {
      throw new FamilyError(`The appointments application opened for "${greeted}", not "${expected}". Nothing was done.`);
    }
    return home;
  }

  async #slots(target: SlotTarget, date: string | undefined): Promise<Omit<SlotsResult, "slots"> & { slots: LinkedSlot[] }> {
    let path = FAMILY_SLOTS;
    let place: { address?: string; phone?: string } = {};
    if (target.kind === "smile") {
      // The list is paged with no name filter, so the pages are walked; a clinic's name is matched whole, which is why the first match ends it.
      // ponytail: the page count is the highest the first page's pager links to (3 seen); follow each page's own pager if a search ever outgrows it.
      const wanted = text(target.clinic);
      let found = await this.#searchSmile({ ...target, page: 1 });
      let match = found.clinics.find((c) => c.link && c.clinic === wanted);
      for (let page = 2; !match && page <= found.pages; page++) {
        found = await this.#searchSmile({ ...target, page });
        match = found.clinics.find((c) => c.link && c.clinic === wanted);
      }
      if (!match) throw new AppointmentError(`No Clalit Smile clinic named "${wanted}" in: ${found.summary || "the search"}.`);
      place = match;
      path = this.#link(match.link!, SLOTS_PAGE_PATH);
    } else if (target.kind === "specialist") {
      // The list is paged, so the search is narrowed to the doctor: the first word after the title is what the portal's name filter takes.
      const word = text(target.doctor).split(" ").find((w) => !/["'׳״.]/.test(w));
      const found = await this.#search({ ...target, ...(target.doctorName ?? word ? { doctorName: target.doctorName ?? word! } : {}) });
      const matches = found.doctors.filter((d) => d.link && sameName(d.doctor, target.doctor) && (!target.clinic || sameName(d.clinic, target.clinic)));
      if (matches.length !== 1) {
        throw new AppointmentError(
          `${matches.length || "No"} doctor(s) match "${target.doctor}"${target.clinic ? ` at "${target.clinic}"` : ""}. Found: ${found.doctors.map((d) => `${d.doctor} (${d.clinic})`).join("; ") || "none"}.`,
        );
      }
      place = matches[0]!;
      path = this.#link(matches[0]!.link!, SLOTS_PAGE_PATH);
    }
    const page = await this.#page(path);
    const context = parseSlotsContext(page);
    let shown = parseSlots(page);
    if (shown.slots.length === 0 || shown.unread) assertNotFailedPage(page);
    checkSlots(shown);
    let message = context.message;
    let availableDays = context.availableDays;
    const wanted = date ? pad(date) : undefined;
    if (wanted && wanted !== shown.date) {
      const [, day, month, year] = DATE_RE.exec(wanted) ?? [];
      if (!day) throw new AppointmentError("Dates are dd.MM.yyyy.");
      const query = `id=${context.visitId}&professionType=${context.professionType}&month=${Number(month)}&year=${year}&isUpdateVisit=False`;
      if (!shown.date || shown.date.slice(3) !== wanted.slice(3)) {
        const monthly = await this.#read(`/Zimunet/AvailableVisit/GetMonthlyAvailableVisit?${query}`);
        const days = (monthly.data as { availableDays?: unknown } | null)?.availableDays;
        if (!Array.isArray(days) || days.length === 0 || !days.every((d) => typeof d === "string" && DAY_RE.test(d))) assertNotFailedAnswer(monthly);
        if (Array.isArray(days)) {
          availableDays = calendarDays(days);
        } else {
          // Words in place of the days are the application saying there are none.
          const words = said(monthly);
          if (!words) throw listError({ code: "LIST_PART_MISSING", part: "monthly days" });
          availableDays = [];
          message = words;
        }
      }
      shown = { date: wanted, slots: [], unread: 0, of: 0 };
      if (availableDays.includes(wanted)) {
        const daily = await this.#read(`/Zimunet/AvailableVisit/GetDailyAvailableVisit?${query}&day=${Number(day)}`);
        if (!daily.data) {
          assertNotFailedAnswer(daily);
          throw new ParseError("NO_DAILY_SLOTS", "The appointments application answered with no data for that day, so no slots were read. This does not mean there are none.");
        }
        const { dailyAvailableVisits } = daily.data as { dailyAvailableVisits?: unknown };
        if (typeof dailyAvailableVisits !== "string") {
          assertNotFailedAnswer(daily);
          throw listError({ code: "LIST_PART_MISSING", part: "daily slots" });
        }
        const parsed = parseSlots(dailyAvailableVisits);
        if (parsed.slots.length === 0 || parsed.unread) assertNotFailedAnswer(daily, dailyAvailableVisits);
        checkSlots(parsed);
        if (parsed.date === wanted) shown = parsed;
      }
    }
    return {
      title: context.title,
      ...(context.clinic ? { clinic: context.clinic } : {}),
      ...(place.address ? { address: place.address } : {}),
      ...(place.phone ? { phone: place.phone } : {}),
      ...(shown.date ? { date: shown.date } : {}),
      availableDays,
      slots: shown.slots.map((s) => (s.doctor ? s : { ...s, doctor: context.title })),
      ...(message ? { message } : {}),
    };
  }

  async #search(query: DoctorSearch): Promise<{ summary: string; doctors: LinkedDoctor[] }> {
    const form = await this.#form(DIARY);
    const wanted = text(query.specialization);
    const spec = form.items.find((s) => s.code === wanted || s.name === wanted);
    if (!spec) throw new AppointmentError(`Unknown specialization "${wanted}". Known: ${form.items.map((s) => s.name).join(", ")}.`);
    const body = new URLSearchParams({
      SelectedGroupCode: spec.group,
      SelectedSpecializationCode: spec.code,
      SelectedCityName: query.city ?? form.defaultCity,
      IsSearchDiariesByDistricts: String(query.nearby ?? true),
      SelectedDoctorName: query.doctorName ?? "",
    });
    // The first answer is checked even when a later page is asked for: paging follows the search it came from.
    const first = await this.#read(SEARCH_DIARIES, body);
    const result = found(first, "doctor");
    if (!query.page || query.page <= 1) return result;
    return found(await this.#read(`/Zimunet/Diary/Paging?pageNumber=${Math.trunc(query.page)}`), "doctor");
  }

  async #searchSmile(query: SmileSearch): Promise<{ summary: string; pages: number; clinics: Array<SmileClinic & { link?: string }> }> {
    const form = await this.#form(SMILE);
    const wanted = text(query.service);
    const service = form.items.find((s) => s.code === wanted || s.name === wanted);
    if (!service) throw new AppointmentError(`Unknown Clalit Smile service "${wanted}". Offered to this member: ${form.items.map((s) => s.name).join(", ") || "none"}.`);
    const body = new URLSearchParams({
      SelectedSpecializationCode: service.code,
      SelectedCityName: query.city ?? form.defaultCity,
      IsShowClinicsFromAreaCity: "1",
    });
    const first = await this.#read(SEARCH_SMILE, body);
    let result = found(first, "clinic");
    const pages = Math.max(1, ...[...String(first.data).matchAll(/SmileClinic\/Paging\?pageNumber=(\d+)/g)].map((m) => Number(m[1])));
    if (query.page && query.page > 1) result = found(await this.#read(`/Zimunet/SmileClinic/Paging?pageNumber=${Math.trunc(query.page)}`), "clinic");
    const { summary, doctors } = result;
    return { summary, pages, clinics: doctors.map(({ doctor: _, profession: __, ...clinic }) => clinic) };
  }

  /** A portal-issued link, kept only when it stays on the portal and its path is the one expected. */
  #link(link: string, expected: RegExp): string {
    const url = new URL(link, PORTAL_ORIGIN);
    if (url.origin !== PORTAL_ORIGIN || !expected.test(url.pathname)) {
      throw new ParseError("UNEXPECTED_LINK", "The portal offered a link this client does not follow.");
    }
    return url.pathname + url.search;
  }

  #request(path: string, body?: URLSearchParams): Promise<Response> {
    const url = new URL(path, PORTAL_ORIGIN);
    if (!body) url.searchParams.set("_", String(Date.now()));
    return this.transport.request(url.toString(), {
      ...(body ? { method: "POST", body: body.toString() } : {}),
      headers: {
        "x-requested-with": "XMLHttpRequest",
        accept: "application/json, text/javascript, */*; q=0.01",
        "content-type": body ? "application/x-www-form-urlencoded; charset=UTF-8" : "application/json",
        referer: PORTAL_ORIGIN + ZIMUNET_HOME,
      },
    });
  }

  async #page(path: string): Promise<string> {
    return readPage(await this.#request(path));
  }

  /** The answer to a search or a slot read: like a page, only a 200 is one. */
  async #read(path: string, body?: URLSearchParams): Promise<AjaxAnswer> {
    return this.#answer(await readPage(await this.#request(path, body)));
  }

  /** A dialog, a booking or a cancellation; a change is judged by reading the visits again, not by its status. */
  async #ajax(path: string, body?: URLSearchParams): Promise<AjaxAnswer> {
    return this.#answer(await readText(await this.#request(path, body)));
  }

  #answer(raw: string): AjaxAnswer {
    let answer: AjaxAnswer;
    try {
      answer = JSON.parse(raw) as AjaxAnswer;
    } catch {
      throw new ParseError("NOT_JSON", "The appointments application did not answer in its usual shape.");
    }
    if (answer?.errorType === 2) throw new ReauthenticationRequired();
    if (answer?.errorType === 3) throw new AppointmentError(said(answer) || "The appointments application refused the request.");
    return answer;
  }
}
