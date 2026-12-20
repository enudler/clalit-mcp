import { afterEach, expect, test, vi } from "vitest";
import { establishSession } from "../src/establish.js";

const LABS_HTML = `<html><body><form id="aspnetForm" action="LabsTestList.aspx"><table id="ctl00_ctl00_cphBody_bodyContent_LabsHistory1_gvTestListInDateRange"></table></form></body></html>`;

afterEach(() => vi.unstubAllGlobals());

test("warms the jar only when the session it replaces has no Imperva clearance to carry", async () => {
  const sent: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: unknown, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get("cookie") ?? "");
      return new Response(LABS_HTML, { status: 200, headers: { "content-type": "text/html" } });
    }),
  );
  const warm = vi.fn(async () => [{ name: "visid_incap_1", value: "warm", domain: ".clalit.co.il", path: "/" }]);

  const fresh = await establishSession("token", undefined, warm);
  expect(warm).toHaveBeenCalledOnce();
  expect(sent[0]).toContain("visid_incap_1=warm");

  warm.mockClear();
  await establishSession("token", fresh, warm);
  expect(warm).not.toHaveBeenCalled();
  expect(sent[1]).toContain("visid_incap_1=warm");
});
