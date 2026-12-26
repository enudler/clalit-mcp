import { describe, expect, test } from "vitest";
import { ClalitReaders } from "../src/readers.js";
import { recordSource } from "../src/records/index.js";
import type { ClalitTransport } from "../src/transport.js";

// Every page here is made up.
const select = recordSource("hospital_visits")!.search!.fanOutSelect!;
const framed = (content: string) => `<html><body><form><input type="hidden" name="__VIEWSTATE" value="vs"/>${content}</form></body></html>`;
const menu = (values: string[]) =>
  `<select name="${select}"><option value="0">בחר</option>${values.map((v) => `<option value="${v}">MARKHOSPITAL${v}</option>`).join("")}</select>`;
const GRID = `<table class="ClalitGridTable" id="x_gvTestListInDateRange"><tr><th>תאריך</th><th>שם</th></tr><tr class="ClalitGridRow"><td>01.02.2026</td><td>EXAMPLE</td></tr></table>`;

/** `answer` gets the hospital a search posted; the landing page (a GET) carries the menu. */
function portal(values: string[], answer: (hospital: string) => string) {
  const asked: string[] = [];
  const readers = new ClalitReaders({
    assertNotIdleExpired(): void {},
    async request(_url: string | URL, init?: RequestInit): Promise<Response> {
      const hospital = new URLSearchParams(String(init?.body ?? "")).get(select);
      if (init?.method === "POST") asked.push(hospital ?? "");
      return new Response(init?.method === "POST" ? answer(hospital ?? "") : framed(menu(values)));
    },
  } as unknown as ClalitTransport);
  return { readers, asked };
}

async function visits(values: string[], answer: (hospital: string) => string) {
  const { readers, asked } = portal(values, answer);
  const seen = { unconfirmed: false, failed: [] as Array<{ name: string; rule?: string }> };
  const rows = await readers.listRecords("hospital_visits", {
    onUnconfirmedEmpty: () => (seen.unconfirmed = true),
    onFailedHospitals: (f) => seen.failed.push(...f),
  });
  return { ...seen, rows, asked };
}

const unknown = framed("<p>MARKTEXT</p>");

describe("a search per hospital", () => {
  test("one unknown page is named with its rule, and the others are returned", async () => {
    const result = await visits(["1", "2"], (h) => (h === "1" ? unknown : framed(menu(["1", "2"]) + GRID)));
    expect(result.rows).toHaveLength(1);
    expect(result.failed).toMatchObject([{ name: "MARKHOSPITAL1", rule: expect.stringMatching(/^LIST_NO_HOSPITAL_MENU: /) }]);
    expect(result.failed[0]!.rule).not.toContain("MARK");
  });

  test("all unknown is an error, and the first three unknown stop the search", async () => {
    await expect(visits(["1", "2"], () => unknown)).rejects.toMatchObject({ code: "LIST_NO_HOSPITAL_MENU" });
    const { readers, asked } = portal(["1", "2", "3", "4", "5"], () => unknown);
    await expect(readers.listRecords("hospital_visits")).rejects.toMatchObject({ code: "LIST_NO_HOSPITAL_MENU" });
    expect(new Set(asked)).toEqual(new Set(["1", "2", "3"]));
  });

  test("menus and no rows anywhere is unconfirmed, with no failed hospital", async () => {
    expect(await visits(["1", "2"], () => framed(menu(["1", "2"])))).toMatchObject({ rows: [], unconfirmed: true, failed: [] });
  });

  test("an empty hospital menu is unconfirmed", async () => {
    expect(await visits([], () => framed(menu([])))).toMatchObject({ rows: [], unconfirmed: true, failed: [] });
  });
});
