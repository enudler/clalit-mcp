import { describe, expect, test } from "vitest";
import { ClalitAppointments } from "../src/appointments.js";
import { PORTAL_ORIGIN } from "../src/constants.js";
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
function portal(options: { switches?: boolean; greets?: string; slotLink?: string } = {}) {
  const names = ["Parent", "Kid", "Other"];
  let selected = 0;
  const requests: string[] = [];
  const page = (): string =>
    `<form><input type="hidden" name="__VIEWSTATE" value="v" /><input type="hidden" name="fs$au" value="a0" /><input type="hidden" name="fs$cu" value="a${selected}" /><ul id="PersonsList">${names.map((n, i) => tab(i, n, i === selected)).join("")}</ul></form>`;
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
      if (url.pathname === "/Zimunet/") return html(`<h2 class="greeting"><span>${options.greets ?? names[selected]}</span>, hello</h2><div id="futureVisitsSection"></div>`);
      if (url.pathname === "/Zimunet/AvailableVisit/Family/Family") {
        return html(
          `<div id="diaryName">Family</div><div id="queues"><header>day 21.12.2026</header><ul><li data-doctor-license="1"><span> 17:10</span><span class="doctorName">Dr A</span><a class="createVisitButton" data-action-link="${slotLink}">book</a></li></ul></div><script>z.init({ AvailableVisits: { availableDays: ['21.12.2026'], visitId: '0', professionType: 'Family' } })</script>`,
        );
      }
      return new Response(JSON.stringify({ errorType: 0, data: {} }), { headers: { "content-type": "application/json" } });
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
});

describe("appointments", () => {
  const booking = { date: "21.12.2026", time: "17:10" };
  const appointments = (p: ReturnType<typeof portal>) => new ClalitAppointments(p.transport, new FamilyScope(p.transport));
  const creates = (p: ReturnType<typeof portal>) => p.requests.filter((r) => /\/(Create|Cancel)/.test(r));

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
