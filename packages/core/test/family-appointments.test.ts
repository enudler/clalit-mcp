import { describe, expect, test } from "vitest";
import { ClalitAppointments, parseVisits } from "../src/appointments.js";
import { PORTAL_ORIGIN } from "../src/constants.js";
import { ReauthenticationRequired, UpstreamError } from "../src/errors.js";
import { decodeRecordRef, encodeRecordRef } from "../src/records/index.js";
import { FamilyScope } from "../src/family.js";
import type { ClalitTransport } from "../src/transport.js";

const HOME = "/OnlineWeb/Services/FamilyHomePage.aspx";
const tab = (i: number, name: string, selected: boolean): string =>
  `<li class="FStab${selected ? " selectedUser" : ""}"><a class="lnkChild1" href="javascript:__doPostBack('fs$ctl0${i}$lnkChild1','')"><span class="FirstNameTxt">${name}</span></a></li>`;

/**
 * A portal with a parent and two children. `switches` says whether a tab click
 * takes; `greets` is who the appointments application says it opened for.
 */
function portal(options: { switches?: boolean; greets?: string; slotLink?: string; secondDoctor?: boolean; visit?: boolean; cancelTakes?: boolean; bookTakes?: boolean; visitTypeLink?: string; listFailsAfterWrite?: boolean; listAfterWrite?: (greeted: string) => Response | Error; writeAnswer?: () => Response | Error; emptyRow?: boolean; alone?: boolean; otherVisit?: boolean; broken?: { path: string; status?: number; body?: string; afterWrite?: boolean } } = {}) {
  const names = ["Parent", "Kid", "Other"];
  let selected = 0;
  let visit = options.visit ?? false;
  const visitHtml = `<li class="visit"><span class="visitDateTime">21.12.2026</span><span class="visitDateTime">17:10</span><span class="doctorName">Dr A</span><a class="cancelVisitButton" data-action-link="/Zimunet/Visit/ShowCancelVisit/v1"></a></li>`;
  const json = (data: unknown) => new Response(JSON.stringify({ errorType: 0, data }), { headers: { "content-type": "application/json" } });
  const requests: string[] = [];
  const answerWrite = (): Response => {
    const answer = options.writeAnswer?.() ?? json({});
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const written = (): boolean => requests.some((r) => /\/(Create|Cancel)\//.test(r));
  const listHtml = (): string => {
    const other = options.otherVisit ? visitHtml.replace("17:10", "09:00") : "";
    const rows = `${visit ? visitHtml : ""}${other}`;
    return rows || (options.emptyRow ? `<li class="visit"><span class="noVisitsMessage">none</span></li>` : "");
  };
  const page = (): string =>
    `<form><input type="hidden" name="__VIEWSTATE" value="v" /><input type="hidden" name="fs$au" value="a0" /><input type="hidden" name="fs$cu" value="a${selected}" /><ul id="PersonsList">${options.alone ? "" : names.map((n, i) => tab(i, n, i === selected)).join("")}</ul></form>`;
  const slotLink = options.slotLink ?? "/Zimunet/AvailableVisit/Create/abc?selectedZoharVisitType=Clinic_1";
  const transport = {
    async request(input: string, init: { method?: string; body?: string } = {}): Promise<Response> {
      const url = new URL(input, PORTAL_ORIGIN);
      const method = init.method ?? "GET";
      requests.push(`${method} ${url.pathname}`);
      const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
      const broken = options.broken;
      if (broken && url.pathname === broken.path && (!broken.afterWrite || written())) {
        return new Response(broken.body ?? "", { status: broken.status ?? 200, headers: { "content-type": "text/html" } });
      }
      if (url.pathname === HOME && method === "POST") {
        const target = new URLSearchParams(init.body).get("__EVENTTARGET") ?? "";
        if (options.switches !== false) selected = Number(/ctl0(\d)/.exec(target)![1]);
        return new Response("", { status: 302, headers: { location: HOME } });
      }
      if (url.pathname === HOME) return html(page());
      if (url.pathname.endsWith("TamuzTransfer.aspx")) return html("<html></html>");
      if (url.pathname.endsWith("TamuzTransferContentByService.aspx")) return html(`<form action="/Zimunet/Visits/Login" method="post"><input name="Parameters" value="p" /></form>`);
      if (url.pathname === "/Zimunet/Visits/Login") return new Response("", { status: 302, headers: { location: "/Zimunet/" } });
      if (url.pathname === "/Zimunet/" && options.listFailsAfterWrite && written()) throw new Error("socket hang up");
      if (url.pathname === "/Zimunet/" && options.listAfterWrite && written()) {
        const answer = options.listAfterWrite(options.greets ?? names[selected]!);
        if (answer instanceof Error) throw answer;
        return answer;
      }
      if (url.pathname === "/Zimunet/AvailableVisit/ShowSelectFamilyVisitType") return json(`<a id="btnFamilyVisitType_Regular" data-action-link="${options.visitTypeLink}"></a>`);
      if (url.pathname === "/Zimunet/") return html(`<h2 class="greeting"><span>${options.greets ?? names[selected]}</span>, hello</h2><div id="futureVisitsSection"><ul>${listHtml()}</ul></div>`);
      if (url.pathname === "/Zimunet/Visit/ShowCancelVisit/v1") return json(`<div id="visitSummary">Dr A 21.12.2026 17:10</div><a id="cancelVisitButtonOk" data-action-link="/Zimunet/Visit/Cancel/v1"></a>`);
      if (url.pathname === "/Zimunet/Visit/Cancel/v1") {
        if (options.cancelTakes !== false) visit = false;
        return answerWrite();
      }
      if (url.pathname.startsWith("/Zimunet/AvailableVisit/Create/")) {
        if (options.bookTakes) visit = true;
        return answerWrite();
      }
      if (url.pathname === "/Zimunet/AvailableVisit/Family/Family") {
        return html(
          `<div id="diaryName">Family</div><div id="queues"><header>day 21.12.2026</header><ul><li data-doctor-license="1"><span> 17:10</span><span class="doctorName">Dr A</span><a class="${options.visitTypeLink ? "selectVisitType" : "createVisitButton"}" data-action-link="${options.visitTypeLink ? "/Zimunet/AvailableVisit/ShowSelectFamilyVisitType?id=abc" : slotLink}">book</a></li>${options.secondDoctor ? `<li data-doctor-license="2"><span> 17:10</span><span class="doctorName">Dr B</span><a class="createVisitButton" data-action-link="${slotLink}">book</a></li>` : ""}</ul></div><script>z.init({ AvailableVisits: { availableDays: ['21.12.2026'], visitId: '0', professionType: 'Family' } })</script>`,
        );
      }
      return json({});
    },
  } as unknown as ClalitTransport;
  return { transport, requests, selected: () => names[selected] };
}

describe("family member selection", () => {
  test("selects the member asked for, and the signed-in person when none is named", async () => {
    const p = portal();
    const family = new FamilyScope(p.transport);
    expect(await family.run("Kid", async (name) => name)).toBe("Kid");
    expect(p.selected()).toBe("Kid");
    expect(await family.run(undefined, async (name) => name)).toBe("Parent");
    expect(p.selected()).toBe("Parent");
  });

  test("runs nothing when the portal does not switch, or the name is unknown", async () => {
    const family = new FamilyScope(portal({ switches: false }).transport);
    let ran = false;
    const mark = async () => {
      ran = true;
    };
    await expect(family.run("Kid", mark)).rejects.toThrow(/did not switch/);
    await expect(family.run("Nobody", mark)).rejects.toThrow(/Members: Parent, Kid, Other/);
    expect(ran).toBe(false);
  });

  test("calls for different members do not interleave", async () => {
    const family = new FamilyScope(portal().transport);
    const order: string[] = [];
    const work = (member: string) =>
      family.run(member, async (name) => {
        order.push(`start ${name}`);
        await new Promise((r) => setTimeout(r, 5));
        order.push(`end ${name}`);
      });
    await Promise.all([work("Kid"), work("Other")]);
    expect(order).toEqual(["start Kid", "end Kid", "start Other", "end Other"]);
  });

  test("a call made inside a run joins it for the same member, and is refused for another", async () => {
    const family = new FamilyScope(portal().transport);
    expect(await family.run("Kid", () => family.run("Kid", async (name) => name))).toBe("Kid");
    await expect(family.run("Kid", () => family.run("Other", async (name) => name))).rejects.toThrow(/cannot start a call for another/);
    expect(await family.run("Other", async (name) => name)).toBe("Other");
  });
});

describe("appointments", () => {
  const booking = { date: "21.12.2026", time: "17:10" };
  const appointments = (p: ReturnType<typeof portal>) => new ClalitAppointments(p.transport, new FamilyScope(p.transport));
  const creates = (p: ReturnType<typeof portal>) => p.requests.filter((r) => /\/(Create|Cancel)/.test(r));

  test("an empty list, which the portal sends as one row holding a message, has no visits", () => {
    expect(parseVisits(`<div id="futureVisitsSection"><ul><li class="visit"><span class="noVisitsMessage">none</span></li></ul></div>`)).toEqual([]);
  });

  test("the pharmacy hand-over is read from a redirect, or from the script a token-opened session gets", async () => {
    const to = "https://myvisit.example/app#!/home?token=t";
    const answers = [
      new Response("", { status: 302, headers: { location: to } }),
      new Response(`<script>window.location.href = '${to}';</script>`, { headers: { "content-type": "text/html" } }),
    ];
    for (const answer of answers) {
      const p = portal();
      const request = p.transport.request.bind(p.transport);
      p.transport.request = ((input: string, init?: never) =>
        new URL(input, PORTAL_ORIGIN).pathname === "/Zimunet/Pharmacy" ? Promise.resolve(answer) : request(input, init)) as typeof p.transport.request;
      expect(await appointments(p).pharmacyHandover(undefined)).toBe(to);
    }
  });

  test("a preview sends no booking request", async () => {
    const p = portal();
    const result = await appointments(p).book("Kid", { kind: "family" }, booking, false);
    expect(result).toMatchObject({ done: false, member: "Kid" });
    expect(result.summary).toContain("21.12.2026 17:10");
    expect(creates(p)).toEqual([]);
  });

  test("stops before anything when the appointments application opened for someone else", async () => {
    const p = portal({ greets: "Parent" });
    await expect(appointments(p).book("Kid", { kind: "family" }, booking, true)).rejects.toThrow(/opened for "Parent", not "Kid"/);
    expect(creates(p)).toEqual([]);
  });

  test("follows only a booking link as a booking", async () => {
    const p = portal({ slotLink: "/Zimunet/Visit/Cancel/abc" });
    await expect(appointments(p).book("Kid", { kind: "family" }, booking, true)).rejects.toThrow(/does not follow/);
    expect(creates(p)).toEqual([]);
  });

  test("does not book when the slot no longer reads as the preview did", async () => {
    const p = portal();
    await expect(appointments(p).book("Kid", { kind: "family" }, booking, true, "for Kid | Dr B | 21.12.2026 17:10 | clinic")).rejects.toThrow(/changed since the preview/);
    expect(creates(p)).toEqual([]);
  });

  test("does not follow a slot link that would move an existing visit", async () => {
    const p = portal({ slotLink: "/Zimunet/AvailableVisit/Create/abc?currentVisitId=11111111-1111-1111-1111-111111111111" });
    await expect(appointments(p).book("Kid", { kind: "family" }, booking, true)).rejects.toThrow(/change to an existing visit/);
    expect(creates(p)).toEqual([]);
  });

  test("does not follow a visit-type link that would move an existing visit", async () => {
    const p = portal({ visitTypeLink: "/Zimunet/AvailableVisit/Create/abc?currentVisitId=11111111-1111-1111-1111-111111111111" });
    await expect(appointments(p).book("Kid", { kind: "family" }, booking, true)).rejects.toThrow(/change to an existing visit/);
    expect(creates(p)).toEqual([]);
  });

  test("a list that cannot be read after the request says the request was sent", async () => {
    const booked = portal({ listFailsAfterWrite: true });
    await expect(appointments(booked).book("Kid", { kind: "family" }, booking, true)).rejects.toThrow(/request was sent.*list_appointments/);
    const cancelled = portal({ visit: true, listFailsAfterWrite: true });
    await expect(appointments(cancelled).cancel("Kid", booking, true)).rejects.toThrow(/request was sent.*list_appointments/);
  });

  const page = (body: string, status = 200, headers: Record<string, string> = {}) => new Response(body, { status, headers: { "content-type": "text/html", ...headers } });
  const greeting = (name: string) => `<h2 class="greeting"><span>${name}</span>, hello</h2>`;
  const section = `<div id="futureVisitsSection"><ul></ul></div>`;
  const notTheList: Array<[string, (greeted: string) => Response | Error]> = [
    ["a 500", () => page("<html>error</html>", 500)],
    ["a 500 holding the greeting and the section", (name) => page(greeting(name) + section, 500)],
    ["an unrelated page", () => page("<html><body>temporary fault</body></html>")],
    ["a redirect elsewhere", () => page("", 302, { location: "/Zimunet/Error" })],
    ["another member's list", () => page(greeting("Someone") + section)],
    ["a list greeting nobody", () => page(section)],
    ["a page without the visits section", (name) => page(greeting(name))],
    ["an empty body", () => page("")],
    ["a timeout", () => new UpstreamError("TIMEOUT")],
    ["a sign-in request", () => new ReauthenticationRequired()],
  ];

  test.each(notTheList)("%s after a cancel or a booking leaves the outcome unknown", async (_, listAfterWrite) => {
    const cancelled = portal({ visit: true, cancelTakes: false, listAfterWrite });
    const booked = portal({ listAfterWrite });
    for (const [p, run] of [
      [cancelled, () => appointments(cancelled).cancel("Kid", booking, true)],
      [booked, () => appointments(booked).book("Kid", { kind: "family" }, booking, true)],
    ] as const) {
      const err = await run().then(() => undefined, (e: Error) => e);
      expect(err?.message).toMatch(/outcome is not known.*check list_appointments/);
      expect(err?.message).not.toMatch(/Try again on|No visit on|still listed/);
      expect(err).not.toBeInstanceOf(ReauthenticationRequired);
      expect(creates(p)).toHaveLength(1);
    }
  });

  test.each([
    ["an empty section", {}],
    ["a \"no visits\" row", { emptyRow: true }],
    ["only another visit", { otherVisit: true }],
  ])("a list with %s confirms a cancel", async (_, options) => {
    const p = portal({ visit: true, ...options });
    expect(await appointments(p).cancel("Kid", booking, true)).toMatchObject({ done: true });
  });

  test("an account with no linked members has its cancel confirmed too", async () => {
    const p = portal({ visit: true, alone: true });
    const result = await appointments(p).cancel(undefined, booking, true);
    expect(result).toMatchObject({ done: true });
    expect(result.member).toBeUndefined();
  });

  const raw = (body: string, status = 200) => () => new Response(body, { status });
  /** Runs one cancel and one booking against a portal that answers the write so, and returns what each threw. */
  const writes = async (writeAnswer: () => Response | Error, takes: boolean) => {
    const cancelled = portal({ visit: true, cancelTakes: takes, writeAnswer });
    const booked = portal({ bookTakes: takes, writeAnswer });
    const results = [];
    for (const [p, run] of [
      [cancelled, () => appointments(cancelled).cancel("Kid", booking, true)],
      [booked, () => appointments(booked).book("Kid", { kind: "family" }, booking, true)],
    ] as const) {
      const err = (await run().then(() => undefined, (e: Error) => e))!;
      expect(creates(p)).toHaveLength(1);
      const sent = p.requests.findIndex((r) => /\/(Create|Cancel)\//.test(r));
      results.push({ err, after: p.requests.slice(sent + 1) });
    }
    return results;
  };

  test.each([true, false])("a write that times out (taking effect: %s) is unknown, and no list is read", async (takes) => {
    for (const { err, after } of await writes(() => new UpstreamError("TIMEOUT"), takes)) {
      expect(err.message).toMatch(/outcome is not known \(the request timed out\).*check list_appointments/);
      expect(err.message).not.toMatch(/Try again|stable network/);
      expect(after).toEqual([]);
    }
  });

  test.each([
    ["a network error", () => new UpstreamError("NETWORK_ERROR")],
    ["a bot challenge on a 200", () => new UpstreamError("BOT_CHALLENGE", 200)],
    ["an HTML 500", raw("<html>error</html>", 500)],
    ["null", raw("null")],
    ["an empty object", raw("{}")],
  ])("a write answered with %s is unknown", async (_, writeAnswer) => {
    for (const { err, after } of await writes(writeAnswer, true)) {
      expect(err.message).toMatch(/outcome is not known.*check list_appointments/);
      expect(after).toEqual([]);
    }
  });

  test.each([
    ["a refusal", raw(JSON.stringify({ errorType: 3, data: "not allowed" })), /^not allowed$/],
    ["errorType 2", raw(JSON.stringify({ errorType: 2 })), /^Sign in to Clalit again\.$/],
    ["the transport's sign-in request", () => new ReauthenticationRequired(401), /^Sign in to Clalit again\.$/],
    ["a 403 bot challenge", () => new UpstreamError("BOT_CHALLENGE", 403), /^Imperva blocked/],
  ])("%s to a write reads as it is", async (_, writeAnswer, message) => {
    for (const { err } of await writes(writeAnswer, false)) {
      expect(err.message).toMatch(message);
    }
  });

  test("asks which doctor when several have the slot", async () => {
    const p = portal({ secondDoctor: true });
    await expect(appointments(p).book("Kid", { kind: "family" }, booking, false)).rejects.toThrow(/Several doctors.*Dr A, Dr B/);
    expect((await appointments(p).book("Kid", { kind: "family" }, { ...booking, doctor: "Dr B" }, false)).summary).toContain("Dr B");
  });

  test("refuses a booking onto a time that already has a visit", async () => {
    const p = portal({ visit: true });
    await expect(appointments(p).book("Kid", { kind: "family" }, booking, true)).rejects.toThrow(/already a visit/);
    expect(creates(p)).toEqual([]);
  });

  test("a cancel preview sends nothing; the confirmed cancel does, once the visit still reads the same", async () => {
    const p = portal({ visit: true });
    const preview = await appointments(p).cancel("Kid", booking, false);
    expect(preview).toMatchObject({ done: false, member: "Kid", summary: "for Kid | Dr A 21.12.2026 17:10" });
    expect(creates(p)).toEqual([]);
    await expect(appointments(p).cancel("Kid", booking, true, "for Kid | Dr B 21.12.2026 17:10")).rejects.toThrow(/changed since the preview/);
    expect(creates(p)).toEqual([]);
    expect(await appointments(p).cancel("Kid", booking, true, preview.summary)).toMatchObject({ done: true });
    expect(creates(p)).toEqual(["GET /Zimunet/Visit/Cancel/v1"]);
    await expect(appointments(p).cancel("Kid", booking, false)).rejects.toThrow(/No upcoming visit/);
  });

  test("reports a cancel the portal still lists afterwards as not done", async () => {
    const p = portal({ visit: true, cancelTakes: false });
    await expect(appointments(p).cancel("Kid", booking, true)).rejects.toThrow(/still listed/);
  });

  test("reports a booking the portal does not list afterwards as not done", async () => {
    const p = portal();
    await expect(appointments(p).book("Kid", { kind: "family" }, booking, true)).rejects.toThrow(/No visit on 21.12.2026 at 17:10 is listed/);
    expect(creates(p)).toEqual(["GET /Zimunet/AvailableVisit/Create/abc"]);
  });
});

describe("appointments lists on a failed page", () => {
  const appointments = (p: ReturnType<typeof portal>) => new ClalitAppointments(p.transport, new FamilyScope(p.transport));
  const fault = `<h2 class="greeting"><span>Parent</span></h2><div><span>תקלה זמנית. נסה שוב מאוחר יותר</span></div>`;
  const lists = [
    { name: "upcoming visits", path: "/Zimunet/", list: (a: ClalitAppointments) => a.list() },
    { name: "specializations", path: "/Zimunet/Diary", list: (a: ClalitAppointments) => a.specializations() },
    { name: "Smile services", path: "/Zimunet/SmileClinic/Index/ClalitSmile", list: (a: ClalitAppointments) => a.smileServices() },
  ];

  test.each(lists)("$name: a 500 page and a visible fault are errors", async ({ path, list }) => {
    const down = portal({ broken: { path, status: 500, body: "<h1>Server Error</h1>" } });
    await expect(list(appointments(down))).rejects.toMatchObject({ code: "UPSTREAM_ERROR", status: 500 });
    const faulty = portal({ broken: { path, body: fault } });
    await expect(list(appointments(faulty))).rejects.toMatchObject({ code: "PORTAL_TEMPORARY_FAULT" });
  });

  test("a member with no visits still has none", async () => {
    expect(await appointments(portal()).list()).toEqual([]);
  });

  test("a fault page after a cancellation does not confirm it", async () => {
    const p = portal({ visit: true, broken: { path: "/Zimunet/", body: `${fault}<div id="futureVisitsSection"><ul></ul></div>`, afterWrite: true } });
    await expect(appointments(p).cancel(undefined, { date: "21.12.2026", time: "17:10" }, true)).rejects.toThrow(/request was sent.*temporary fault.*list_appointments/);
  });
});

describe("appointment searches and free slots on a failed read", () => {
  const faultText = "תקלה זמנית. נסה שוב מאוחר יותר";
  const fault = `<div><span>${faultText}</span></div>`;
  const answer = (data: unknown, message?: string, status = 200) =>
    new Response(JSON.stringify({ errorType: 1, data, message }), { status, headers: { "content-type": "application/json" } });
  const ok = (data: unknown) => () => new Response(JSON.stringify({ errorType: 0, data }), { headers: { "content-type": "application/json" } });
  const form = () =>
    new Response(`<select id="SelectedSpecializationCode"><option value="1" data-groups="[1]">Skin</option></select>`, { headers: { "content-type": "text/html" } });
  const slotsPage = (slots: string) => () =>
    new Response(
      `<div id="diaryName">Family</div><div id="queues"><header>day 21.12.2026</header>${slots}</div><script>z.init({ AvailableVisits: { availableDays: ['21.12.2026', '22.12.2026'], visitId: '0', professionType: 'Family' } })</script>`,
      { headers: { "content-type": "text/html" } },
    );
  const SEARCH = "/Zimunet/Diary/SearchDiaries";
  const SMILE_SEARCH = "/Zimunet/SmileClinic/SearchSmileClinicsDiaries";
  const MONTHLY = "/Zimunet/AvailableVisit/GetMonthlyAvailableVisit";
  const DAILY = "/Zimunet/AvailableVisit/GetDailyAvailableVisit";

  function appointments(answers: Record<string, () => Response>): ClalitAppointments {
    const p = portal();
    const routes: Record<string, () => Response> = {
      "/Zimunet/Diary": form,
      "/Zimunet/SmileClinic/Index/ClalitSmile": form,
      "/Zimunet/AvailableVisit/Family/Family": slotsPage(""),
      ...answers,
    };
    const transport = {
      request: async (input: string, init?: never) => routes[new URL(input, PORTAL_ORIGIN).pathname]?.() ?? p.transport.request(input, init),
    } as unknown as ClalitTransport;
    return new ClalitAppointments(transport, new FamilyScope(transport));
  }

  const reads: Array<{ name: string; path: string; read: (a: ClalitAppointments) => Promise<unknown> }> = [
    { name: "doctor search", path: SEARCH, read: (a) => a.searchDoctors(undefined, { specialization: "Skin" }) },
    { name: "doctor search, page 2", path: "/Zimunet/Diary/Paging", read: (a) => a.searchDoctors(undefined, { specialization: "Skin", page: 2 }) },
    { name: "Smile clinic search", path: SMILE_SEARCH, read: (a) => a.searchSmileClinics(undefined, { service: "Skin" }) },
    { name: "Smile clinic search, page 2", path: "/Zimunet/SmileClinic/Paging", read: (a) => a.searchSmileClinics(undefined, { service: "Skin", page: 2 }) },
    { name: "monthly slots", path: MONTHLY, read: (a) => a.slots(undefined, { kind: "family" }, "05.01.2027") },
    { name: "daily slots", path: DAILY, read: (a) => a.slots(undefined, { kind: "family" }, "22.12.2026") },
  ];
  // Page 2 is read after the first answer, which is checked too.
  const others = { [SEARCH]: ok("<h2>No results</h2>"), [SMILE_SEARCH]: ok("<h2>No results</h2>") };

  test.each(reads)("$name: a status other than 200 and the fault text are errors, never none", async ({ path, read }) => {
    const failing = (response: () => Response) => read(appointments({ ...others, [path]: response }));
    await expect(failing(() => answer(null, undefined, 500))).rejects.toMatchObject({ code: "UPSTREAM_ERROR", status: 500 });
    await expect(failing(() => answer(null, undefined, 302))).rejects.toMatchObject({ code: "UNEXPECTED_REDIRECT" });
    const fragment = path === DAILY ? { dailyAvailableVisits: fault } : fault;
    for (const response of [() => answer(fragment), () => answer(null, faultText), () => answer(faultText)]) {
      await expect(failing(response)).rejects.toMatchObject({ code: "PORTAL_TEMPORARY_FAULT" });
    }
  });

  test("a fault on the slots page itself is an error", async () => {
    const a = appointments({ "/Zimunet/AvailableVisit/Family/Family": slotsPage(fault) });
    await expect(a.slots(undefined, { kind: "family" })).rejects.toMatchObject({ code: "PORTAL_TEMPORARY_FAULT" });
  });

  test("a day answered with no data says nothing was read", async () => {
    const a = appointments({ [DAILY]: ok(null) });
    await expect(a.slots(undefined, { kind: "family" }, "22.12.2026")).rejects.toMatchObject({ code: "NO_DAILY_SLOTS", message: expect.stringContaining("no slots were read") });
  });

  test("searches and days with nothing in them are still none, hidden fault text included", async () => {
    const empty = `<h2>No results</h2><div style="display:none">${faultText}</div>`;
    const a = appointments({ [SEARCH]: ok(empty), [SMILE_SEARCH]: ok(empty), [MONTHLY]: ok({ availableDays: [] }), [DAILY]: ok({ dailyAvailableVisits: empty }) });
    expect(await a.searchDoctors(undefined, { specialization: "Skin" })).toEqual({ summary: "No results", doctors: [] });
    expect(await a.searchSmileClinics(undefined, { service: "Skin" })).toMatchObject({ clinics: [] });
    expect(await a.slots(undefined, { kind: "family" }, "05.01.2027")).toMatchObject({ availableDays: [], slots: [] });
    expect(await a.slots(undefined, { kind: "family" }, "22.12.2026")).toMatchObject({ slots: [] });
  });
});

describe("a visits list that was not understood", () => {
  const appointments = (p: ReturnType<typeof portal>) => new ClalitAppointments(p.transport, new FamilyScope(p.transport));
  const section = (body: string) => `<div id="futureVisitsSection">${body}</div>`;
  const good = `<li class="visit"><span class="visitDateTime">21.12.2026</span><span class="visitDateTime">17:10</span><span class="doctorName">Dr A</span></li>`;
  const bad = `<li class="visit"><span class="visitDateTime">MARK</span><span class="doctorName">MARK</span></li>`;

  test.each<[string, string, string]>([
    ["a missing section", `<div id="otherSection"><ul>${good}</ul></div>MARK`, "LIST_PART_MISSING: the visits section was not found"],
    ["a renamed row class", section(`<ul>${good.replace('class="visit"', 'class="MARK"')}</ul>`), "1 of 1 entries could not be read (visit)"],
    ["a renamed date class", section(`<ul>${good.replaceAll("visitDateTime", "MARK")}</ul>`), "1 of 1 entries could not be read (visit)"],
    ["a visit without a time", section(`<ul><li class="visit"><span class="visitDateTime">21.12.2026</span><span class="doctorName">MARK</span></li></ul>`), "1 of 1 entries could not be read (visit)"],
    ["one good and one bad row", section(`<ul>${good}${bad}</ul>`), "1 of 2 entries could not be read (visit)"],
    ["rows that are no list items", section(`<div class="MARK">${good.replace(/^<li class="visit">|<\/li>$/g, "")}</div>`), "1 of 1 entries could not be read (visit)"],
  ])("%s is an error", (_, html, rule) => {
    expect(() => parseVisits(html)).toThrow(rule);
    expect(() => parseVisits(html)).toThrow(expect.objectContaining({ message: expect.not.stringContaining("MARK") }));
  });

  test("an empty list and the \"no visits\" row are none", () => {
    expect(parseVisits(section("<ul></ul>"))).toEqual([]);
    expect(parseVisits(section(`<ul><li class="visit"><span class="x">אין תורים</span></li></ul>`))).toEqual([]);
  });

  test.each([
    ["a sign-in page", `<form action="InfoOtpLogin.aspx"></form>`, "REAUTHENTICATION_REQUIRED"],
    ["a fault", `<div><span>תקלה זמנית. נסה שוב מאוחר יותר</span></div>`, "PORTAL_TEMPORARY_FAULT"],
  ])("%s keeps its own code", (_, html, code) => {
    expect(() => parseVisits(html)).toThrow(expect.objectContaining({ code }));
  });

  const unreadable = `<h2 class="greeting"><span>Parent</span></h2>${section(`<ul>${bad}</ul>`)}`;

  test("nothing is booked or cancelled on a home page that was not understood", async () => {
    const p = portal({ broken: { path: "/Zimunet/", body: unreadable } });
    const when = { date: "21.12.2026", time: "17:10" };
    await expect(appointments(p).book(undefined, { kind: "family" }, when, true)).rejects.toMatchObject({ code: "LIST_UNREAD_ROWS" });
    await expect(appointments(p).cancel(undefined, when, true)).rejects.toMatchObject({ code: "LIST_UNREAD_ROWS" });
    expect(p.requests.filter((r) => /\/(Create|Cancel)/.test(r))).toEqual([]);
  });

  test("a page that was not understood after a write leaves the outcome unknown", async () => {
    const p = portal({ visit: true, broken: { path: "/Zimunet/", body: unreadable, afterWrite: true } });
    await expect(appointments(p).cancel(undefined, { date: "21.12.2026", time: "17:10" }, true)).rejects.toThrow(/outcome is not known.*LIST_UNREAD_ROWS.*list_appointments/);
  });
});

describe("searches, forms and slots that were not understood", () => {
  const html = (body: string) => () => new Response(body, { headers: { "content-type": "text/html" } });
  const json = (data: unknown, message?: string) => () => new Response(JSON.stringify({ errorType: 0, data, message }), { headers: { "content-type": "application/json" } });
  const select = (options: string) => html(`<select id="SelectedSpecializationCode">${options}</select>`);
  const form = select(`<option value="0">choose</option><option value="1" data-groups="[1]">Skin</option>`);
  const slotsPage = (queues: string, script = "availableDays: ['21.12.2026', '22.12.2026'], ") =>
    html(`<div id="diaryName">Family</div><div id="queues">${queues}</div><script>z.init({ ${script}visitId: '0', professionType: 'Family' })</script>`);
  const slot = (body = `<span> 17:10</span><span class="doctorName">MARK</span><a class="createVisitButton" data-action-link="/Zimunet/AvailableVisit/Create/a">b</a>`) => `<li data-doctor-license="1">${body}</li>`;
  const header = "<header>day 21.12.2026</header>";

  function appointments(answers: Record<string, () => Response>): ClalitAppointments {
    const p = portal();
    const routes: Record<string, () => Response> = {
      "/Zimunet/Diary": form,
      "/Zimunet/SmileClinic/Index/ClalitSmile": form,
      "/Zimunet/AvailableVisit/Family/Family": slotsPage(header),
      "/Zimunet/Diary/SearchDiaries": json("<h2>No results</h2>"),
      "/Zimunet/SmileClinic/SearchSmileClinicsDiaries": json("<h2>No results</h2>"),
      ...answers,
    };
    const transport = {
      request: async (input: string, init?: never) => routes[new URL(input, PORTAL_ORIGIN).pathname]?.() ?? p.transport.request(input, init),
    } as unknown as ClalitTransport;
    return new ClalitAppointments(transport, new FamilyScope(transport));
  }
  const fails = async (run: Promise<unknown>, code: string, rule: string) => {
    const err = await run.then(() => undefined, (e: Error & { code?: string }) => e);
    expect(err).toMatchObject({ code });
    expect(err!.message).toContain(rule);
    expect(err!.message).not.toContain("MARK");
  };

  const searches = [
    { name: "doctors", path: "/Zimunet/Diary/SearchDiaries", part: "doctorName", run: (a: ClalitAppointments) => a.searchDoctors(undefined, { specialization: "Skin" }) },
    { name: "doctors, page 2", path: "/Zimunet/Diary/Paging", part: "doctorName", run: (a: ClalitAppointments) => a.searchDoctors(undefined, { specialization: "Skin", page: 2 }) },
    { name: "Smile clinics", path: "/Zimunet/SmileClinic/SearchSmileClinicsDiaries", part: "clinicDetails", run: (a: ClalitAppointments) => a.searchSmileClinics(undefined, { service: "Skin" }) },
    { name: "Smile clinics, page 2", path: "/Zimunet/SmileClinic/Paging", part: "clinicDetails", run: (a: ClalitAppointments) => a.searchSmileClinics(undefined, { service: "Skin", page: 2 }) },
  ];

  test.each(searches)("$name", async ({ path, part, run }) => {
    const search = (data: unknown) => run(appointments({ [path]: json(data) }));
    await fails(search(null), "LIST_PART_MISSING", "search results");
    await fails(search(`<h2>2 results</h2><ul><li class="MARK"><a class="${part}">MARK</a></li></ul>`), "LIST_UNREAD_ROWS", "search result");
    await fails(search(`<h2>2 results</h2><ul><li class="diary"><span class="other">MARK</span></li></ul>`), "LIST_UNREAD_ROWS", "1 of 1 entries");
    await fails(search("<p>MARK</p>"), "LIST_PART_MISSING", "search summary");
    expect(await search("<h2>No results</h2>")).toMatchObject({ summary: "No results" });
    expect(await run(appointments({ [path]: json(null, "nothing here") }))).toMatchObject({ summary: "nothing here" });
  });

  test.each([
    { name: "specializations", path: "/Zimunet/Diary", run: (a: ClalitAppointments) => a.specializations() },
    { name: "Smile services", path: "/Zimunet/SmileClinic/Index/ClalitSmile", run: (a: ClalitAppointments) => a.smileServices() },
  ])("$name", async ({ path, run }) => {
    const read = (page: () => Response) => run(appointments({ [path]: page }));
    await fails(read(html("<p>MARK</p>")), "LIST_PART_MISSING", "search form");
    await fails(read(select("")), "LIST_PART_MISSING", "search form");
    await fails(read(select(`<option value="1"></option><option value="2">MARK</option>`)), "LIST_UNREAD_ROWS", "1 of 2 entries could not be read (form option)");
    await fails(read(select(`<option value="1"></option>`)), "LIST_UNREAD_ROWS", "form option");
    expect(await read(select(`<option value="0">choose</option>`))).toEqual([]);
  });

  const family = (answers: Record<string, () => Response>, date?: string) => appointments(answers).slots(undefined, { kind: "family" }, date);
  const PAGE = "/Zimunet/AvailableVisit/Family/Family";
  const MONTHLY = "/Zimunet/AvailableVisit/GetMonthlyAvailableVisit";
  const DAILY = "/Zimunet/AvailableVisit/GetDailyAvailableVisit";

  test.each<[string, string]>([
    ["a renamed slot row", `${header}<ul><li class="MARK"><span class="doctorName">MARK</span></li></ul>`],
    ["a row without a link", `${header}<ul>${slot('<span> 17:10</span><span class="doctorName">MARK</span>')}</ul>`],
    ["no date header", `<ul>${slot()}</ul>`],
  ])("%s, on the first page and on a day", async (_, queues) => {
    await fails(family({ [PAGE]: slotsPage(queues) }), "LIST_UNREAD_ROWS", "1 of 1 entries could not be read (slot)");
    await fails(family({ [DAILY]: json({ dailyAvailableVisits: queues }) }, "22.12.2026"), "LIST_UNREAD_ROWS", "slot");
  });

  test("a calendar, a day or a month that is not there", async () => {
    await fails(family({ [PAGE]: slotsPage(header, "") }), "LIST_PART_MISSING", "slots calendar");
    await fails(family({ [DAILY]: json({ other: "MARK" }) }, "22.12.2026"), "LIST_PART_MISSING", "daily slots");
    await fails(family({ [MONTHLY]: json(null) }, "05.01.2027"), "LIST_PART_MISSING", "monthly days");
    await fails(family({ [MONTHLY]: json({ other: "MARK" }) }, "05.01.2027"), "LIST_PART_MISSING", "monthly days");
    expect(await family({ [MONTHLY]: json(null, "no days") }, "05.01.2027")).toMatchObject({ availableDays: [], slots: [], message: "no days" });
  });

  // The advertisement the portal puts between the results.
  const banner = `<li class="diary clearfix"><a href="#">\n  <div class="bannerMushlam"></div>\n</a></li>`;
  const doctor = (n: number) => `<li class="diary"><span class="doctorName">Dr ${n}</span></li>`;

  test.each(searches)("$name: a row with no words and no result parts is left out", async ({ path, part, run }) => {
    const search = (rows: string) => run(appointments({ [path]: json(`<h2>Results</h2><ul>${rows}</ul>`) }));
    const smile = part === "clinicDetails";
    const good = (n: number) => (smile ? `<li class="diary"><a class="clinicDetails">Clinic ${n}</a></li>` : doctor(n));
    const listed = async (rows: string) => {
      const found = (await search(rows)) as { doctors?: unknown[]; clinics?: unknown[] };
      return found.doctors ?? found.clinics;
    };
    expect(await listed([good(1), good(2), good(3), banner, good(4), good(5), good(6)].join(""))).toHaveLength(6);
    expect(await listed(banner)).toEqual([]);
    expect(await listed(banner.replace("bannerMushlam", "other"))).toEqual([]);
    for (const row of [
      `<li class="diary"><a href="#"><div class="bannerMushlam">MARK</div></a></li>`,
      `<li class="diary"><a class="diaryButton" data-action-link="/x"></a></li>`,
      `<li class="diary"><span class="professionName"></span></li>`,
    ]) {
      await fails(search(good(1) + row), "LIST_UNREAD_ROWS", "1 of 2 entries");
      await fails(search(banner + row), "LIST_UNREAD_ROWS", "1 of 1 entries");
    }
  });

  test.each<[string, string, string]>([
    ["another format", "'2026-12-28'", "1 of 1"],
    ["one of two unreadable", "'21.12.2026', '28/12/2026'", "1 of 2"],
    ["text around a date", "'MARK 21.12.2026'", "1 of 1"],
    ["an empty entry", "''", "1 of 1"],
    ["entries that are not text", "{ day: 'MARK' }", "1 of 1"],
  ])("a calendar with %s is an error", async (_, days, count) => {
    await fails(family({ [PAGE]: slotsPage(header, `availableDays: [ ${days} ], `) }), "LIST_UNREAD_ROWS", `${count} entries could not be read (calendar day)`);
  });

  test.each<[string, unknown[], string]>([
    ["another format", ["2027-01-05"], "1 of 1"],
    ["one of two unreadable", ["05.01.2027", "MARK"], "1 of 2"],
    ["an entry that is not text", [5], "1 of 1"],
  ])("a month with %s is an error", async (_, availableDays, count) => {
    await fails(family({ [MONTHLY]: json({ availableDays }) }, "05.01.2027"), "LIST_UNREAD_ROWS", `${count} entries could not be read (calendar day)`);
  });

  test("short dates and a trailing comma are read", async () => {
    expect(await family({ [PAGE]: slotsPage("", `availableDays: ["1.2.2027", ], `) })).toMatchObject({ availableDays: ["01.02.2027"] });
    expect(await family({ [MONTHLY]: json({ availableDays: ["5.1.2027"] }), [DAILY]: json({ dailyAvailableVisits: "" }) }, "05.01.2027")).toMatchObject({ availableDays: ["05.01.2027"] });
  });

  test("a day with nothing and a calendar with no days are none", async () => {
    expect(await family({ [PAGE]: slotsPage("", "availableDays: [], ") })).toMatchObject({ availableDays: [], slots: [] });
    expect(await family({ [DAILY]: json({ dailyAvailableVisits: "" }) }, "22.12.2026")).toMatchObject({ date: "22.12.2026", slots: [] });
  });
});

describe("who is selected", () => {
  test("a page without the family control is not taken for the owner's", async () => {
    const transport = { request: async () => new Response("<html><body>temporary fault</body></html>", { headers: { "content-type": "text/html" } }) } as unknown as ClalitTransport;
    let ran = false;
    await expect(new FamilyScope(transport).run(undefined, async () => void (ran = true))).rejects.toThrow(/does not say which family member/);
    expect(ran).toBe(false);
  });

  test("with no family tabs, nothing runs for the signed-in person on someone else's page", async () => {
    const page = (cu: string) => `<form><input type="hidden" name="fs$au" value="a0" /><input type="hidden" name="fs$cu" value="${cu}" /></form>`;
    const serving = (cu: string) => ({ request: async () => new Response(page(cu), { headers: { "content-type": "text/html" } }) }) as unknown as ClalitTransport;
    let ran = false;
    await expect(new FamilyScope(serving("a1")).run(undefined, async () => void (ran = true))).rejects.toThrow(/someone else's record/);
    expect(ran).toBe(false);
    expect(await new FamilyScope(serving("a0")).run(undefined, async () => "ran")).toBe("ran");
  });
});

describe("ref tokens", () => {
  test("a token this client did not sign is refused", () => {
    const ref = { source: "imaging_clinics", actionUrl: "/OnlineWeb/api/Rentgen/GetPDFDocument/1" };
    const token = encodeRecordRef(ref);
    expect(decodeRecordRef(token)).toEqual(ref);
    const forged = Buffer.from(JSON.stringify({ ...ref, actionUrl: "/OnlineWeb/api/Other/Action" })).toString("base64url");
    expect(() => decodeRecordRef(forged)).toThrow();
    expect(() => decodeRecordRef(`${forged}.${token.split(".")[1]}`)).toThrow();
  });
});
