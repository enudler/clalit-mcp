import { describe, expect, test } from "vitest";
import { ClalitAppointments } from "../src/appointments.js";
import { PORTAL_ORIGIN } from "../src/constants.js";
import type { FamilyScope } from "../src/family.js";
import type { ClalitTransport } from "../src/transport.js";

const row = (clinic: string, id: string): string =>
  `<li class="diary"><div class="clinicDetails">מרפאה: <a class="clinicDetails">${clinic}</a></div><div class="clinicDetails">כתובת: Street 1, ${clinic}</div><div class="clinicDetails"><div class="clinicTelephone"><span>00-0000000</span></div></div><div class="clinicDetails">מועד התור הפנוי הקרוב ביותר: 02.03.2027</div><a class="diaryButton" data-action-link="/Zimunet/AvailableVisit/Smile/${id}"></a></li>`;
const pager = `<div id="pager"><a data-action-link="/Zimunet/SmileClinic/Paging?pageNumber=2">2</a></div>`;

/** A Smile search of two pages, one clinic a page, as the appointments application answers it. */
function portal(options: { refuses?: string; visit?: boolean } = {}) {
  const requests: string[] = [];
  let visit = options.visit ?? false;
  const json = (data: unknown, errorType = 0) => new Response(JSON.stringify({ errorType, data }), { headers: { "content-type": "application/json" } });
  const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
  const transport = {
    async request(input: string, init: { method?: string; body?: string } = {}): Promise<Response> {
      const url = new URL(input, PORTAL_ORIGIN);
      requests.push(`${init.method ?? "GET"} ${url.pathname}${init.body ? `?${init.body}` : ""}`);
      if (url.pathname.endsWith("TamuzTransferContentByService.aspx")) return html(`<form action="/Zimunet/Visits/Login"><input name="Parameters" value="p" /></form>`);
      if (url.pathname === "/Zimunet/") {
        return html(`<h2 class="greeting"><span>Kid</span></h2><div id="futureVisitsSection"><ul>${visit ? `<li class="visit"><span class="visitDateTime">02.03.2027</span><span class="visitDateTime">16:35</span><span class="doctorName">Provider A</span></li>` : ""}</ul></div>`);
      }
      if (url.pathname === "/Zimunet/SmileClinic/Index/ClalitSmile") {
        return html(`<select id="SelectedSpecializationCode"><option value="91">Checkup</option><option value="92">Hygienist</option></select><input id="SelectedCityName" value="Hometown" />`);
      }
      if (url.pathname === "/Zimunet/SmileClinic/SearchSmileClinicsDiaries") {
        return options.refuses ? json(`<div class="content"><p>${options.refuses}</p></div>`, 3) : json(`<h2>2 results</h2><ul>${row("Smile North", "n1")}</ul>${pager}`);
      }
      if (url.pathname === "/Zimunet/SmileClinic/Paging") return json(`<h2>2 results</h2><ul>${row("Smile South", "s1")}</ul>${pager}`);
      if (url.pathname === "/Zimunet/AvailableVisit/Smile/s1") {
        return html(
          `<div id="diaryName">Hygiene</div><div id="availableVisitsClinicDetails">Smile South</div><div id="queues"><header>day 02.03.2027</header><ul><li data-doctor-license="1"><span> 16:35</span><span class="doctorName">Provider A</span><a class="createVisitButton" data-action-link="/Zimunet/AvailableVisit/Create/q1">book</a></li></ul></div><script>z.init({ AvailableVisits: { availableDays: ['2.3.2027'], visitId: '0', professionType: 'ClalitSmile' } })</script>`,
        );
      }
      if (url.pathname === "/Zimunet/AvailableVisit/Create/q1") {
        visit = true;
        return json({ isRedirect: true });
      }
      return html("");
    },
  } as unknown as ClalitTransport;
  const family = { run: <T,>(member: string | undefined, fn: (selected?: string) => Promise<T>) => fn(member) } as unknown as FamilyScope;
  return { appointments: new ClalitAppointments(transport, family), requests };
}

const target = { kind: "smile", service: "Hygienist", clinic: "Smile South" } as const;

describe("Clalit Smile", () => {
  test("finds a clinic on a later page and lists its slots with the address and phone of its row", async () => {
    const { appointments, requests } = portal();
    const found = await appointments.slots("Kid", target);
    expect(found).toMatchObject({ clinic: "Smile South", address: "Street 1, Smile South", phone: "00-0000000", date: "02.03.2027", slots: [{ time: "16:35", doctor: "Provider A" }] });
    expect(requests).toContain("POST /Zimunet/SmileClinic/SearchSmileClinicsDiaries?SelectedSpecializationCode=92&SelectedCityName=Hometown&IsShowClinicsFromAreaCity=1");
  });

  test("a preview sends nothing; the booking follows the slot's own link", async () => {
    const { appointments, requests } = portal();
    const request = { date: "2.3.2027", time: "16:35" };
    const preview = await appointments.book("Kid", target, request, false);
    expect(preview.done).toBe(false);
    expect(requests.some((r) => r.includes("/Create/"))).toBe(false);
    const booked = await appointments.book("Kid", target, request, true, preview.summary);
    expect(booked).toMatchObject({ done: true, visit: { date: "02.03.2027", time: "16:35" } });
  });

  test("names the services the member is offered when the one asked for is not among them", async () => {
    await expect(portal().appointments.searchSmileClinics("Kid", { service: "Filling" })).rejects.toThrow(/Offered to this member: Checkup, Hygienist/);
  });

  test("passes on the portal's own words when it refuses the search, and never reaches a clinic that is not listed", async () => {
    await expect(portal({ refuses: "already booked" }).appointments.slots("Kid", target)).rejects.toThrow("already booked");
    await expect(portal().appointments.slots("Kid", { ...target, clinic: "Smile" })).rejects.toThrow(/No Clalit Smile clinic named "Smile"/);
  });
});
