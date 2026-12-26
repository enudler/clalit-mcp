/**
 * Pharmacy visits ("זימון תור לבית מרקחת"). The appointments application hands
 * the member over to a separate booking application, Q-nomy's MyVisit as run
 * for Clalit, whose API is on Q-nomy's own host.
 *
 * Every call takes a new hand-over and drops the token it buys when it ends.
 * Nothing here hands an id out: a pharmacy is named by its name and city, a
 * visit by its date and time, and both are resolved again inside the call.
 */
import { AppointmentError, unknownOutcome, type ChangeResult, type ClalitAppointments } from "./appointments.js";
import { MYVISIT_API_ORIGIN, MYVISIT_ORIGIN } from "./constants.js";
import { ClalitError, ParseError, ReauthenticationRequired, UpstreamError } from "./errors.js";
import type { FamilyScope } from "./family.js";
import { checkList, listError, type UnreadKind } from "./list-check.js";
import type { ClalitTransport } from "./transport.js";
import { readText } from "./transport.js";

const APP = `${MYVISIT_ORIGIN}/ClalitMyVisit/`;
const API = `${MYVISIT_API_ORIGIN}/CentralAPI`;
const PAGE_SIZE = 100;
/** What the application sends when the browser shares no location. Booking and cancelling answer 404 without a position. */
const POSITION = JSON.stringify({ lat: 32.06660428819492, lng: 34.77832628033142, accuracy: 100 });

export interface Pharmacy {
  name: string;
  address: string;
  city: string;
}

export interface PharmacySearchResult {
  pharmacies: Pharmacy[];
  /** The application lists 100 a page; true when this page is full. */
  more: boolean;
}

/** A pharmacy as `search` lists it. The city is needed when the name is used in several. */
export interface PharmacySelector {
  pharmacy: string;
  city?: string;
}

export interface PharmacySlots {
  pharmacy: Pharmacy;
  /** The day the times are of (dd.MM.yyyy); absent when no day has free times. */
  date?: string;
  /** Days with free times, from today (dd.MM.yyyy). */
  availableDays: string[];
  /** Free times that day (HH:mm). */
  times: string[];
}

export interface PharmacyVisit {
  date: string;
  time: string;
  pharmacy: string;
}

interface Settings {
  name: string;
  key: string;
  organizationId: string;
}

interface LocationRow {
  LocationId: number;
  LocationName: string;
  Address1?: string;
  City?: string;
}

interface VisitRow {
  VisitId: number;
  OrganizationId?: number;
  ReferenceDate?: string;
  LocationName?: string;
  /** False in the visits list whatever the visit; the single-visit call tells. */
  CancellationAllowed?: boolean;
}

type Api = <T>(path: string, params?: Record<string, string | number | boolean>) => Promise<T>;

const clean = (s: string | undefined): string => (s ?? "").replace(/\s+/g, " ").trim();
const same = (a: string | undefined, b: string): boolean => clean(a) !== "" && clean(a) === clean(b);

const DMY = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/;
const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/;

function pad(date: string): string {
  const m = DMY.exec(date.trim());
  if (!m) throw new AppointmentError("Dates are dd.MM.yyyy.");
  return `${m[1]!.padStart(2, "0")}.${m[2]!.padStart(2, "0")}.${m[3]}`;
}
const fromIso = (iso: string): { date: string; time: string } => {
  const m = ISO.exec(iso);
  return m ? { date: `${m[3]}.${m[2]}.${m[1]}`, time: m[4] ? `${m[4]}:${m[5]}` : "" } : { date: "", time: "" };
};
const clock = (minutes: number): string => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
const todayInIsrael = (): string => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" }).format(new Date());

/** A list answer with every row complete: a missing list, or a row without its fields, is not "none". */
async function listed<T>(api: Api, path: string, params: Record<string, string | number | boolean> | undefined, kind: UnreadKind, complete: (row: T) => boolean): Promise<T[]> {
  const rows = await api<unknown>(path, params);
  if (!Array.isArray(rows)) throw listError({ code: "LIST_PART_MISSING", part: "pharmacy results list" });
  const unread = rows.filter((row) => !row || !complete(row as T)).length;
  checkList({ rows: rows.length - unread, unread: [{ code: "LIST_UNREAD_ROWS", count: unread, of: rows.length, kind }] });
  return rows as T[];
}

const toPharmacy = (row: LocationRow): Pharmacy => ({ name: clean(row.LocationName), address: clean(row.Address1), city: clean(row.City) });
const toVisit = (row: VisitRow): PharmacyVisit => ({ ...fromIso(row.ReferenceDate ?? ""), pharmacy: clean(row.LocationName) });

/**
 * A booking or cancelling request, or the list read that checks it. The application's own refusal means nothing
 * changed; any other failure (no answer, an answer that cannot be read) leaves it unknown, and says so.
 */
async function sent<T>(call: Promise<T>, afterWrite = false): Promise<T> {
  try {
    return await call;
  } catch (err) {
    if (!afterWrite && err instanceof AppointmentError) throw err;
    throw unknownOutcome(err, "list_pharmacy_visits");
  }
}

export class ClalitPharmacy {
  /** The application's own name and key, as its script bundle carries them: the API answers no call without them. */
  #app: Promise<Settings> | undefined;

  constructor(
    private readonly transport: ClalitTransport,
    private readonly family: FamilyScope,
    private readonly appointments: ClalitAppointments,
  ) {}

  /** Pharmacies whose name or city has `query` in it. */
  search(member: string | undefined, query: string, page = 1): Promise<PharmacySearchResult> {
    return this.family.run(member, async () => {
      const api = await this.#open(member);
      const rows = await this.#locations(api, query, page);
      return { pharmacies: rows.map(toPharmacy), more: rows.length === PAGE_SIZE };
    });
  }

  slots(member: string | undefined, selector: PharmacySelector, date?: string): Promise<PharmacySlots> {
    return this.family.run(member, async () => {
      const { times, calendarDate: _, serviceId: __, ...found } = await this.#slots(await this.#open(member), selector, date);
      return { ...found, times: times.map((t) => t.time) };
    });
  }

  list(member?: string): Promise<PharmacyVisit[]> {
    return this.family.run(member, async () => (await this.#visits(await this.#open(member))).map(toVisit));
  }

  /**
   * Books one free time. With `execute` false nothing is sent: the answer is what would be booked.
   * `shown` is the summary the user agreed to; a booking that would now read differently is not sent.
   */
  book(member: string | undefined, selector: PharmacySelector, request: { date: string; time: string }, execute: boolean, shown?: string): Promise<ChangeResult> {
    return this.family.run(member, async (selected) => {
      const api = await this.#open(member);
      const date = pad(request.date);
      // First: a booked time leaves the free times, so a retry of a booking that went through would otherwise read as "not free".
      if ((await this.#visits(api)).map(toVisit).some((v) => v.date === date && v.time === request.time)) {
        throw new AppointmentError(`There is already a pharmacy visit on ${date} at ${request.time}.`);
      }
      const found = await this.#slots(api, selector, date);
      const slot = found.times.find((t) => t.time === request.time);
      if (!slot || !found.calendarDate) {
        throw new AppointmentError(`No free time at ${request.time} on ${date} at ${found.pharmacy.name}. Free that day: ${found.times.map((t) => t.time).join(", ") || "none"}.`);
      }
      const summary = [selected ? `for ${selected}` : "", `בית מרקחת ${found.pharmacy.name}`, `${found.pharmacy.address}, ${found.pharmacy.city}`, `${date} ${slot.time}`].filter(Boolean).join(" | ");
      if (!execute) return { done: false, ...(selected ? { member: selected } : {}), summary };
      if (shown !== undefined && shown !== summary) throw new AppointmentError(`The slot changed since the preview. It would now be: ${summary}. Preview again.`);

      const { organizationId } = await this.#settings();
      const booked = await sent(api<{ VisitId?: number } | null>("/AppointmentSet", { ServiceId: found.serviceId, appointmentDate: found.calendarDate, appointmentTime: slot.minutes, position: POSITION }));
      // By date and time, only a visit of Clalit's pharmacies can be the one just booked.
      const isBooked = (row: VisitRow): boolean =>
        booked?.VisitId ? row.VisitId === booked.VisitId : String(row.OrganizationId) === organizationId && toVisit(row).date === date && toVisit(row).time === slot.time;
      if (!(await this.#visitsAfterWrite(api)).some(isBooked)) {
        throw new AppointmentError(
          `The pharmacy booking application accepted the request, but no visit on ${date} at ${slot.time} is in the visits list. Do not book again before checking list_pharmacy_visits or the Clalit site.`,
        );
      }
      return { done: true, ...(selected ? { member: selected } : {}), summary };
    });
  }

  /** Cancels one upcoming pharmacy visit. With `execute` false nothing is sent: the answer is what would be cancelled. */
  cancel(member: string | undefined, selector: { date: string; time: string }, execute: boolean, shown?: string): Promise<ChangeResult> {
    return this.family.run(member, async (selected) => {
      const api = await this.#open(member);
      const date = pad(selector.date);
      const matches = (await this.#visits(api)).filter((row) => toVisit(row).date === date && toVisit(row).time === selector.time);
      if (matches.length !== 1) throw new AppointmentError(`${matches.length || "No"} upcoming pharmacy visit(s) on ${date} at ${selector.time}.`);
      const visit = toVisit(matches[0]!);
      const visitId = matches[0]!.VisitId;
      const detail = await api<VisitRow | null>("/VisitGet", { visitId, url: "/VisitGet", position: POSITION });
      if (detail?.CancellationAllowed !== true) throw new AppointmentError("The pharmacy booking application does not offer cancelling this visit online.");
      const summary = [selected ? `for ${selected}` : "", `בית מרקחת ${visit.pharmacy}`, `${date} ${visit.time}`].filter(Boolean).join(" | ");
      if (!execute) return { done: false, ...(selected ? { member: selected } : {}), summary };
      if (shown !== undefined && shown !== summary) throw new AppointmentError(`The visit changed since the preview. It would now be: ${summary}. Preview again.`);

      await sent(api("/AppointmentCancel", { visitId, url: "/AppointmentCancel", position: POSITION }));
      if ((await this.#visitsAfterWrite(api)).some((row) => row.VisitId === visitId)) {
        throw new AppointmentError("The pharmacy visit is still listed after the request.");
      }
      return { done: true, ...(selected ? { member: selected } : {}), summary };
    });
  }

  /**
   * The visits list after a write. A visit missing from it proves nothing unless every row
   * can be told apart by its id, so no list and a row without one leave the outcome unknown.
   * Unfiltered: a row that lost its organization is still the visit.
   */
  #visitsAfterWrite(api: Api): Promise<VisitRow[]> {
    const read = async (): Promise<VisitRow[]> => {
      const rows = await api<unknown>("/VisitGetFuture");
      if (!Array.isArray(rows) || !rows.every((row) => typeof (row as VisitRow | null)?.VisitId === "number")) {
        throw new ParseError("NOT_THE_LIST", "the answer that came back is not the visits list");
      }
      return rows as VisitRow[];
    };
    return sent(read(), true);
  }

  /** The account's upcoming visits at Clalit's pharmacies: the service can hold visits of other organizations too. */
  async #visits(api: Api): Promise<VisitRow[]> {
    const { organizationId } = await this.#settings();
    const ours = (row: VisitRow): boolean => String(row.OrganizationId) === organizationId;
    // A row with no organization would be filtered out unseen.
    const complete = (row: VisitRow): boolean => {
      if (typeof row.VisitId !== "number" || row.OrganizationId == null) return false;
      const { date, time } = fromIso(String(row.ReferenceDate ?? ""));
      return !ours(row) || (date !== "" && time !== "" && typeof row.LocationName === "string" && clean(row.LocationName) !== "");
    };
    return (await listed<VisitRow>(api, "/VisitGetFuture", undefined, "pharmacy visit", complete)).filter(ours);
  }

  async #locations(api: Api, query: string, page = 1): Promise<LocationRow[]> {
    const phrase = clean(query);
    if (!phrase) throw new AppointmentError("Give a pharmacy name or a city to search for.");
    const { organizationId } = await this.#settings();
    const params = {
      organizationId,
      serviceTypeId: 0,
      isFavorite: false,
      searchPhrase: phrase,
      currentPage: page,
      resultsInPage: PAGE_SIZE,
      orderBy: "Distance",
      src: "clalit",
    };
    const complete = (row: LocationRow): boolean => typeof row.LocationId === "number" && typeof row.LocationName === "string" && clean(row.LocationName) !== "";
    return listed<LocationRow>(api, "/LocationSearch", params, "pharmacy", complete);
  }

  async #slots(api: Api, selector: PharmacySelector, date: string | undefined) {
    const found = await this.#locations(api, selector.pharmacy);
    const matches = found.filter((row) => same(row.LocationName, selector.pharmacy) && (!selector.city || same(row.City, selector.city)));
    if (matches.length !== 1) {
      throw new AppointmentError(
        `${matches.length || "No"} pharmacy(ies) named "${clean(selector.pharmacy)}"${selector.city ? ` in "${clean(selector.city)}"` : ""}. Found: ${found.slice(0, 20).map((row) => `${clean(row.LocationName)} (${clean(row.Address1)}, ${clean(row.City)})`).join("; ") || "none"}.`,
      );
    }
    const location = matches[0]!;
    const services = await listed<{ serviceId: number }>(api, "/LocationGetServices", { locationId: location.LocationId, serviceTypeId: 0 }, "pharmacy service", (row) => typeof row.serviceId === "number");
    if (services.length !== 1) throw new AppointmentError(`This pharmacy offers ${services.length || "no"} bookable services online; this client books only where there is exactly one.`);
    const serviceId = services[0]!.serviceId;

    const days = await listed<{ calendarDate: string; calendarId: number }>(
      api,
      "/SearchAvailableDates",
      { serviceId, startDate: todayInIsrael(), maxResults: 31 },
      "pharmacy day",
      (row) => typeof row.calendarId === "number" && typeof row.calendarDate === "string" && fromIso(row.calendarDate).date !== "",
    );
    const wanted = date ? pad(date) : undefined;
    const day = wanted ? days.find((d) => fromIso(d.calendarDate).date === wanted) : days[0];
    const times = day ? await listed<{ Time: number }>(api, "/SearchAvailableSlots", { ServiceId: serviceId, CalendarId: day.calendarId, dayPart: 0 }, "pharmacy time", (row) => typeof row.Time === "number") : [];
    const shownDate = wanted ?? (day ? fromIso(day.calendarDate).date : undefined);
    return {
      pharmacy: toPharmacy(location),
      ...(shownDate ? { date: shownDate } : {}),
      availableDays: days.map((d) => fromIso(d.calendarDate).date),
      times: times.map((t) => ({ time: clock(t.Time), minutes: t.Time })),
      calendarDate: day?.calendarDate,
      serviceId,
    };
  }

  /** Takes a hand-over for the member the appointments application opened for, and trades it for a token of this call's own. */
  async #open(member: string | undefined): Promise<Api> {
    const handover = new URL(await this.appointments.pharmacyHandover(member));
    const params = new URLSearchParams(handover.hash.slice(handover.hash.indexOf("?") + 1));
    const [organizationGuid, token, s] = [params.get("organizationGuid"), params.get("token"), params.get("s")];
    if (handover.origin + handover.pathname !== APP || !organizationGuid || !token || !s) {
      throw new ParseError("UNEXPECTED_HANDOVER", "The portal's pharmacy hand-over is not the one this client follows.");
    }
    const jwt = await this.#call<string>("", "/DelegateLogin", { organizationGuid, token, s, useCookie: false });
    if (typeof jwt !== "string" || !/^[\w.-]+$/.test(jwt)) {
      this.#app = undefined;
      throw new ParseError("NO_PHARMACY_TOKEN", "The pharmacy booking application did not accept the hand-over.");
    }
    return async <T>(path: string, query: Record<string, string | number | boolean> = {}) => {
      const answer = await this.#call<{ Success?: boolean; Results?: T; ErrorMessage?: string | null; Messages?: string[] | null }>(jwt, path, query);
      if (typeof answer?.Success !== "boolean") throw new ParseError("NO_ANSWER", "The pharmacy booking application did not answer in its usual shape.");
      if (!answer.Success) {
        this.#app = undefined;
        // Another party's words: quoted and cut short, so they do not read as this server's own.
        const said = clean([answer.ErrorMessage, ...(answer.Messages ?? [])].filter(Boolean).join(" ")).slice(0, 200);
        throw new AppointmentError(`The pharmacy booking application refused the request${said ? `. It said: "${said}"` : "."}`);
      }
      return answer.Results as T;
    };
  }

  async #call<T>(jwt: string, path: string, query: Record<string, string | number | boolean>): Promise<T> {
    const app = await this.#settings();
    const url = new URL(API + path);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    const res = await this.#request(url.toString(), {
      accept: "application/json, text/plain, */*",
      "application-name": app.name,
      "application-api-key": app.key,
      origin: MYVISIT_ORIGIN,
      referer: `${MYVISIT_ORIGIN}/`,
      ...(jwt ? { authorization: `JWT ${jwt}` } : {}),
    });
    if (res.status === 429 || res.headers.get("captchakey")) {
      await res.arrayBuffer();
      throw new AppointmentError("The pharmacy booking application asks for a CAPTCHA, which this client does not answer. Use the Clalit site for this one.");
    }
    const raw = await readText(res);
    // Not a refusal: after a booking request, an error like this leaves the outcome unknown.
    if (res.status !== 200) {
      this.#app = undefined;
      throw new UpstreamError("UPSTREAM_ERROR", res.status);
    }
    try {
      return JSON.parse(raw) as T;
    } catch {
      throw new ParseError("NOT_JSON", "The pharmacy booking application did not answer in its usual shape.");
    }
  }

  /** A refusal from these hosts (the transport reads a 401 or 403 as the portal's) is the booking application's, not the end of the Clalit session. */
  async #request(url: string, headers: Record<string, string> = {}): Promise<Response> {
    try {
      return await this.transport.request(url, { headers, allowLoginHtml: true, pharmacyBooking: true });
    } catch (err) {
      if (!(err instanceof ReauthenticationRequired) && !(err instanceof ClalitError && err.code === "BOT_CHALLENGE")) throw err;
      this.#app = undefined;
      throw new AppointmentError("The pharmacy booking application refused the request. Try again.");
    }
  }

  #settings(): Promise<Settings> {
    this.#app ??= this.#readSettings().catch((err: unknown) => {
      this.#app = undefined;
      throw err;
    });
    return this.#app;
  }

  async #readSettings(): Promise<Settings> {
    const page = async (url: string): Promise<string> => readText(await this.#request(url));
    const bundle = /src="([^"]*\/bundles\/plugins\?v=[\w-]+)"/.exec(await page(APP))?.[1];
    const src = bundle ? new URL(bundle, APP) : undefined;
    const script = src?.origin === MYVISIT_ORIGIN ? await page(src.toString()) : "";
    const name = /ApplicationName:'([^']+)'/.exec(script)?.[1];
    const key = /ApplicationAPIKey:'([^']+)'/.exec(script)?.[1];
    const organizationId = /ClalitOrganizationId:(\d+)/.exec(script)?.[1];
    if (!name || !key || !organizationId || !script.includes(`baseUrl:'${API}'`)) {
      throw new ParseError("NO_PHARMACY_SETTINGS", "The pharmacy booking application's settings are not where this client reads them.");
    }
    return { name, key, organizationId };
  }
}
