import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { ClalitAppointments } from "../src/appointments.js";
import { MYVISIT_API_ORIGIN, MYVISIT_ORIGIN, PORTAL_ORIGIN } from "../src/constants.js";
import type { FamilyScope } from "../src/family.js";
import { UpstreamError } from "../src/errors.js";
import { ClalitPharmacy } from "../src/pharmacy.js";
import { ClalitTransport } from "../src/transport.js";

const HANDOVER = `${MYVISIT_ORIGIN}/ClalitMyVisit/#!/home/provider/94?organizationGuid=g&token=t&s=k`;
const BUNDLE = `globalParams={ClalitOrganizationId:94,ApplicationName:'app',ApplicationAPIKey:'key',baseUrl:'${MYVISIT_API_ORIGIN}/CentralAPI'};`;

function booking(options: { handover?: string; visit?: boolean; bookTakes?: boolean; cancelTakes?: boolean; captcha?: boolean; cancellable?: boolean; answerLost?: boolean; serverError?: boolean; noVisitId?: boolean; listAfterWrite?: () => Response; writeTimesOut?: boolean } = {}) {
  let visit = options.visit ?? false;
  const requests: string[] = [];
  const ok = (Results: unknown) => new Response(JSON.stringify({ Success: true, Results }), { headers: { "content-type": "application/json" } });
  const transport = {
    async request(input: string, init: { headers?: Record<string, string> } = {}): Promise<Response> {
      const url = new URL(input);
      if (url.origin === MYVISIT_ORIGIN) return new Response(url.pathname.includes("bundles") ? BUNDLE : `<script src="/ClalitMyVisit/bundles/plugins?v=1"></script>`);
      const path = url.pathname.replace("/CentralAPI", "");
      requests.push(path);
      if (path === "/DelegateLogin") return new Response(JSON.stringify("jwt"));
      if (init.headers?.authorization !== "JWT jwt" || init.headers["application-api-key"] !== "key") return new Response("", { status: 401 });
      if (path === "/LocationSearch") {
        return ok([
          { LocationId: 1, LocationName: "מרפאת מערב", Address1: "A 1 ", City: "רמת גן " },
          { LocationId: 2, LocationName: "מרפאת מערב", Address1: "B 2", City: "חיפה" },
        ]);
      }
      if (path === "/LocationGetServices") return ok([{ serviceId: 7 }]);
      if (path === "/SearchAvailableDates") return ok([{ calendarDate: "2026-12-21T00:00:00", calendarId: 5 }]);
      if (path === "/SearchAvailableSlots") return ok(visit ? [{ Time: 1030 }] : [{ Time: 485 }, { Time: 1030 }]);
      if (path === "/VisitGetFuture") {
        if (options.listAfterWrite && requests.some((r) => /^\/Appointment/.test(r))) return options.listAfterWrite();
        const elsewhere = { VisitId: 1, OrganizationId: 7, ReferenceDate: "2026-12-25T10:00:00", LocationName: "Somewhere else" };
        return ok([elsewhere, ...(visit ? [{ VisitId: 9, OrganizationId: 94, ReferenceDate: "2026-12-21T08:05:00", LocationName: "מרפאת מערב", CancellationAllowed: false }] : [])]);
      }
      if (path === "/VisitGet") return ok({ VisitId: 9, CancellationAllowed: options.cancellable !== false });
      if (/^\/Appointment/.test(path) && !url.searchParams.get("position")) return new Response("", { status: 404 });
      if (path === "/AppointmentSet") {
        if (options.captcha) return new Response("{}", { status: 429 });
        if (options.bookTakes !== false) visit = true;
        if (options.writeTimesOut) throw new UpstreamError("TIMEOUT");
        if (options.answerLost) throw new Error("socket hang up");
        if (options.serverError) return new Response(`{"Message":"An error has occurred."}`, { status: 500 });
        if (options.noVisitId) return ok(null);
        return ok({ VisitId: 9 });
      }
      if (path === "/AppointmentCancel") {
        if (options.cancelTakes !== false) visit = false;
        if (options.writeTimesOut) throw new UpstreamError("TIMEOUT");
        return ok({});
      }
      return ok(null);
    },
  } as unknown as ClalitTransport;
  const family = { run: (member: string | undefined, fn: (selected: string | undefined) => Promise<unknown>) => fn(member) } as unknown as FamilyScope;
  const appointments = { pharmacyHandover: async () => options.handover ?? HANDOVER } as unknown as ClalitAppointments;
  return { pharmacy: new ClalitPharmacy(transport, family, appointments), requests };
}

const where = { pharmacy: "מרפאת מערב", city: "רמת גן" };
const when = { date: "21.12.2026", time: "08:05" };

test("the booking hosts are reached only by a pharmacy request; their cookies are neither kept nor sent, and the portal's do not reach them", async () => {
  const sent: Record<string, string | null> = {};
  const transport = new ClalitTransport({
    minGapMs: 0,
    fetch: async (input, init) => {
      const origin = new URL(String(input)).origin;
      sent[origin] = new Headers(init?.headers).get("cookie");
      return new Response("{}", { headers: { "set-cookie": `${origin === PORTAL_ORIGIN ? "portal" : "other"}=1; Domain=.clalit.co.il; Path=/` } });
    },
  });
  await transport.request(`${PORTAL_ORIGIN}/a`);
  await expect(transport.request(`${MYVISIT_ORIGIN}/ClalitMyVisit/`)).rejects.toThrow(/allowlist/);
  await transport.request(`${MYVISIT_ORIGIN}/ClalitMyVisit/`, { pharmacyBooking: true });
  await transport.request(`${PORTAL_ORIGIN}/b`);
  expect(sent[MYVISIT_ORIGIN]).toBeNull();
  expect(sent[PORTAL_ORIGIN]).toBe("portal=1");
});

test("a host cannot set a cookie for another host", async () => {
  const sent: Array<string | null> = [];
  const transport = new ClalitTransport({
    minGapMs: 0,
    fetch: async (_input, init) => {
      sent.push(new Headers(init?.headers).get("cookie"));
      return new Response("{}", { headers: { "set-cookie": "planted=1; Domain=e-services.clalit.co.il; Path=/" } });
    },
  });
  await transport.request("https://accessibility.clalit.co.il/a");
  await transport.request(`${PORTAL_ORIGIN}/b`);
  await transport.request(`${PORTAL_ORIGIN}/c`);
  expect(sent).toEqual([null, null, "planted=1"]);
});

test("the debug folder gets no sign-in material: no hand-over page, nothing from the booking hosts, no redirect that leaves the portal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "clalit-debug-"));
  process.env.CLALIT_DEBUG_DIR = dir;
  try {
    const transport = new ClalitTransport({
      minGapMs: 0,
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/Zimunet/Pharmacy") return new Response(`<a href="${HANDOVER}">here</a>`, { status: 302, headers: { location: HANDOVER } });
        return new Response(JSON.stringify("jwt"), { headers: { "content-type": "application/json" } });
      },
    });
    await transport.request(`${PORTAL_ORIGIN}/Zimunet/Pharmacy`);
    await transport.request(`${PORTAL_ORIGIN}/OnlineWeb/Services/Tamuz/TamuzTransferContentByService.aspx?MethodName=TransferWithAuth`);
    await transport.request(`${MYVISIT_API_ORIGIN}/CentralAPI/DelegateLogin`, { pharmacyBooking: true });
    await transport.request(`${PORTAL_ORIGIN}/OnlineWeb/api/Vaccins/GetVaccins`);
    expect(readdirSync(dir)).toEqual(["001_GET_200_api_Vaccins_GetVaccins.json"]);
  } finally {
    delete process.env.CLALIT_DEBUG_DIR;
    rmSync(dir, { recursive: true });
  }
});

describe("pharmacy visits", () => {
  test("a preview sends no booking; the confirmed booking is sent once and checked against the visits list", async () => {
    const b = booking();
    const preview = await b.pharmacy.book("Kid", where, when, false);
    expect(preview).toMatchObject({ done: false, member: "Kid" });
    expect(preview.summary).toContain("21.12.2026 08:05");
    expect(b.requests).not.toContain("/AppointmentSet");
    expect(await b.pharmacy.book("Kid", where, when, true, preview.summary)).toMatchObject({ done: true });
    expect(b.requests.filter((r) => r === "/AppointmentSet")).toHaveLength(1);
  });

  test("does not book when the booking would no longer read as the preview did", async () => {
    const b = booking();
    await expect(b.pharmacy.book(undefined, where, when, true, "something else")).rejects.toThrow(/changed since the preview/);
    expect(b.requests).not.toContain("/AppointmentSet");
  });

  test("asks for the city when two pharmacies share the name, and lists the free times when the time is not free", async () => {
    const b = booking();
    await expect(b.pharmacy.slots(undefined, { pharmacy: "מרפאת מערב" })).rejects.toThrow(/2 pharmacy.*רמת גן.*חיפה/);
    await expect(b.pharmacy.book(undefined, where, { date: "21.12.2026", time: "09:00" }, true)).rejects.toThrow(/Free that day: 08:05, 17:10/);
    expect(b.requests).not.toContain("/AppointmentSet");
  });

  test("reads the application's settings from its own host only", async () => {
    const elsewhere = { request: async () => new Response(`<script src="${PORTAL_ORIGIN}/x/bundles/plugins?v=1"></script>`) } as unknown as ClalitTransport;
    const family = { run: (_: unknown, fn: (selected: undefined) => Promise<unknown>) => fn(undefined) } as unknown as FamilyScope;
    const pharmacy = new ClalitPharmacy(elsewhere, family, { pharmacyHandover: async () => HANDOVER } as unknown as ClalitAppointments);
    await expect(pharmacy.list()).rejects.toThrow(/settings/);
  });

  test("follows a hand-over to the pharmacy application only", async () => {
    const b = booking({ handover: HANDOVER.replace(MYVISIT_ORIGIN, "https://elsewhere.example") });
    await expect(b.pharmacy.list()).rejects.toThrow(/hand-over/);
    expect(b.requests).toEqual([]);
  });

  test("reports a booking that is not listed afterwards, and a CAPTCHA, as not done", async () => {
    await expect(booking({ bookTakes: false }).pharmacy.book(undefined, where, when, true)).rejects.toThrow(/Do not book again/);
    await expect(booking({ captcha: true }).pharmacy.book(undefined, where, when, true)).rejects.toThrow(/CAPTCHA/);
  });

  test("a booking whose answer is lost is reported as unknown, and a retry finds the visit instead of offering another time", async () => {
    const b = booking({ answerLost: true });
    await expect(b.pharmacy.book(undefined, where, when, true)).rejects.toThrow(/may have gone through/);
    await expect(b.pharmacy.book(undefined, where, when, false)).rejects.toThrow(/already a pharmacy visit/);
    await expect(booking({ serverError: true }).pharmacy.book(undefined, where, when, true)).rejects.toThrow(/may have gone through/);
  });

  test("a booking answered without a visit id is found by its date and time; another organization's visit is not a pharmacy visit", async () => {
    const b = booking({ noVisitId: true });
    expect(await b.pharmacy.book(undefined, where, when, true)).toMatchObject({ done: true });
    expect(await b.pharmacy.list()).toEqual([{ date: "21.12.2026", time: "08:05", pharmacy: "מרפאת מערב" }]);
    await expect(b.pharmacy.cancel(undefined, { date: "25.12.2026", time: "10:00" }, false)).rejects.toThrow(/No upcoming pharmacy visit/);
  });

  test("refuses a second visit at the same time; cancels only after a preview that still reads the same", async () => {
    const b = booking({ visit: true });
    await expect(b.pharmacy.book(undefined, where, when, false)).rejects.toThrow(/already a pharmacy visit/);
    const preview = await b.pharmacy.cancel(undefined, when, false);
    expect(b.requests).not.toContain("/AppointmentCancel");
    expect(await b.pharmacy.cancel(undefined, when, true, preview.summary)).toMatchObject({ done: true });
    await expect(booking({ visit: true, cancelTakes: false }).pharmacy.cancel(undefined, when, true)).rejects.toThrow(/still listed/);
    await expect(booking({ visit: true, cancellable: false }).pharmacy.cancel(undefined, when, true)).rejects.toThrow(/does not offer cancelling/);
  });

  const raw = (body: unknown, status = 200) => () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  const writes = (requests: string[]) => requests.filter((r) => /^\/Appointment(Set|Cancel)$/.test(r));

  test.each([
    ["no Results", raw({ Success: true })],
    ["null Results", raw({ Success: true, Results: null })],
    ["Results that are no array", raw({ Success: true, Results: {} })],
    ["a row without a visit id", raw({ Success: true, Results: [{}] })],
    ["a null row", raw({ Success: true, Results: [null] })],
    ["a 500", raw({ Success: true, Results: [] }, 500)],
    ["a 201", raw({ Success: true, Results: [] }, 201)],
    ["something that is not JSON", raw("<html></html>")],
    ["a refusal", raw({ Success: false })],
  ])("a list answered with %s after a cancel leaves the outcome unknown", async (_, listAfterWrite) => {
    const b = booking({ visit: true, cancelTakes: false, listAfterWrite });
    await expect(b.pharmacy.cancel(undefined, when, true)).rejects.toThrow(/outcome is not known.*check list_pharmacy_visits/);
    expect(writes(b.requests)).toHaveLength(1);
  });

  test("an empty list, or one holding only another visit, confirms a cancel", async () => {
    for (const Results of [[], [{ VisitId: 1 }]]) {
      const b = booking({ visit: true, listAfterWrite: raw({ Success: true, Results }) });
      expect(await b.pharmacy.cancel(undefined, when, true)).toMatchObject({ done: true });
      expect(writes(b.requests)).toHaveLength(1);
    }
  });

  test("a cancelled visit listed again without its organization is still listed", async () => {
    const b = booking({ visit: true, listAfterWrite: raw({ Success: true, Results: [{ VisitId: 9 }] }) });
    await expect(b.pharmacy.cancel(undefined, when, true)).rejects.toThrow(/still listed/);
    expect(writes(b.requests)).toHaveLength(1);
  });

  test("another organization's visit at the same time does not confirm a booking answered without an id", async () => {
    const elsewhere = { VisitId: 1, OrganizationId: 7, ReferenceDate: "2026-12-21T08:05:00" };
    const b = booking({ noVisitId: true, listAfterWrite: raw({ Success: true, Results: [elsewhere] }) });
    await expect(b.pharmacy.book(undefined, where, when, true)).rejects.toThrow(/Do not book again/);
    expect(writes(b.requests)).toHaveLength(1);
  });

  test("a booking or cancel that times out names the list to check, and does not say to try again", async () => {
    for (const [b, run] of [
      [booking({ writeTimesOut: true }), (p: ClalitPharmacy) => p.book(undefined, where, when, true)],
      [booking({ visit: true, writeTimesOut: true }), (p: ClalitPharmacy) => p.cancel(undefined, when, true)],
    ] as const) {
      const err = await run(b.pharmacy).then(() => undefined, (e: Error) => e);
      expect(err?.message).toMatch(/outcome is not known \(the request timed out\).*check list_pharmacy_visits/);
      expect(err?.message).not.toMatch(/Try again|stable network/);
      expect(writes(b.requests)).toHaveLength(1);
    }
  });
});
