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
function portal(options: { switches?: boolean; greets?: string; slotLink?: string; secondDoctor?: boolean; visit?: boolean; cancelTakes?: boolean; bookTakes?: boolean; visitTypeLink?: string; listFailsAfterWrite?: boolean; listAfterWrite?: (greeted: string) => Response | Error; writeAnswer?: () => Response | Error; emptyRow?: boolean; alone?: boolean; otherVisit?: boolean } = {}) {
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
