import { afterEach, describe, expect, test, vi } from "vitest";
import type { ClalitClient, ClalitGateway } from "@clalit/core";
import { appointmentTools, callAppointmentTool } from "../src/appointment-tools.js";
import { setClientSource, setGatewaySource } from "../src/tools.js";

describe("book_appointment confirmation", () => {
  process.env.CLALIT_ALLOW_BOOKING = "1";
  process.env.CLALIT_ALLOW_PHARMACY = "1";
  const calls: boolean[] = [];
  let sent: unknown;
  setClientSource(async () =>
    ({
      appointments: {
        book: async (_member: unknown, target: unknown, request: unknown, execute: boolean) => {
          calls.push(execute);
          sent = { target, request };
          return { done: execute, summary: "s" };
        },
        cancel: async (_member: unknown, _selector: unknown, execute: boolean) => {
          calls.push(execute);
          return { done: execute, summary: "s" };
        },
      },
      pharmacy: {
        cancel: async (_member: unknown, _selector: unknown, execute: boolean) => {
          calls.push(execute);
          return { done: execute, summary: "s" };
        },
      },
    }) as unknown as ClalitClient,
  );
  afterEach(() => calls.splice(0));
  const args = { member: "Kid", kind: "family", date: "21.12.2026", time: "17:10" };
  const book = (extra: Record<string, unknown> = {}) => callAppointmentTool("book_appointment", { ...args, ...extra }) as Promise<{ confirmation?: string }>;

  test("books only with the code of a preview of the same arguments, once", async () => {
    const { confirmation } = await book();
    expect(calls).toEqual([false]);
    await expect(book({ confirmation, time: "18:00" })).rejects.toThrow(/different arguments/);
    await expect(book({ confirmation })).rejects.toThrow(/unknown/);
    expect(calls).toEqual([false]);

    const fresh = (await book()).confirmation;
    await book({ confirmation: fresh });
    expect(calls).toEqual([false, false, true]);
    await expect(book({ confirmation: fresh })).rejects.toThrow();
  });

  test("is refused, and not listed, unless the host turned booking on", async () => {
    delete process.env.CLALIT_ALLOW_BOOKING;
    await expect(book()).rejects.toThrow(/turned off/);
    expect(appointmentTools().map((t) => t.name)).not.toContain("book_appointment");
    process.env.CLALIT_ALLOW_BOOKING = "1";

    delete process.env.CLALIT_ALLOW_PHARMACY;
    await expect(callAppointmentTool("list_pharmacy_visits", {})).rejects.toThrow(/Pharmacy visits are turned off/);
    expect(appointmentTools().map((t) => t.name).filter((n) => n.includes("pharmac"))).toEqual([]);
    process.env.CLALIT_ALLOW_PHARMACY = "1";
    expect(appointmentTools().find((t) => t.name === "book_appointment")?.annotations?.destructiveHint).toBe(true);
    expect(calls).toEqual([]);
  });

  test("a Clalit Smile booking names its service and clinic, and may name the provider", async () => {
    await expect(book({ kind: "smile", service: "Hygienist" })).rejects.toThrow(/needs service and clinic/);
    await book({ kind: "smile", service: "Hygienist", clinic: "Smile South", doctor: "Provider A" });
    expect(sent).toEqual({ target: { kind: "smile", service: "Hygienist", clinic: "Smile South" }, request: { date: "21.12.2026", time: "17:10", doctor: "Provider A" } });
  });

  test("a code is refused after ten minutes", async () => {
    const { confirmation } = await book();
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
    await expect(book({ confirmation })).rejects.toThrow(/expired/);
    now.mockRestore();
    expect(calls).toEqual([false]);
  });

  test("a booking's code does not cancel, and cancelling takes its own preview", async () => {
    const cancel = (extra: Record<string, unknown> = {}) =>
      callAppointmentTool("cancel_appointment", { member: "Kid", date: "21.12.2026", time: "17:10", ...extra }) as Promise<{ confirmation?: string }>;
    const booked = (await book()).confirmation;
    await expect(cancel({ confirmation: booked })).rejects.toThrow(/different arguments/);
    const { confirmation } = await cancel();
    await expect(callAppointmentTool("cancel_pharmacy_visit", { member: "Kid", date: "21.12.2026", time: "17:10", confirmation })).rejects.toThrow(/different arguments/);
    const again = (await cancel()).confirmation;
    await cancel({ confirmation: again });
    expect(calls).toEqual([false, false, false, true]);
  });

  test("a code previewed for one family member books nothing for another", async () => {
    const { confirmation } = await book();
    await expect(book({ confirmation, member: "Other" })).rejects.toThrow(/different arguments/);
    await expect(book({ confirmation, member: undefined })).rejects.toThrow(/unknown/);
    expect(calls).toEqual([false]);
  });

  test("a made-up code books nothing", async () => {
    await expect(book({ confirmation: "0000000000000000" })).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});

describe("list_family_members: gateway with WebForms fallback", () => {
  const webforms = (names: string[]) =>
    setClientSource(async () => ({ familyMembers: async () => names.map((name) => ({ name })) }) as unknown as ClalitClient);
  const gateway = (family: () => Promise<unknown>) =>
    setGatewaySource((fn) => fn({ family } as unknown as ClalitGateway));
  const ok = (names: string[]) => async () => ({ header: { statusCode: 0 }, body: { loginClientId: "c0", family: names.map((firstName) => ({ firstName })) } });
  afterEach(() => setGatewaySource(undefined));
  const names = async () => ((await callAppointmentTool("list_family_members", {})) as { data: Array<{ name: string }> }).data.map((d) => d.name);

  test("a multi-member account returns the gateway roster, including the signed-in person", async () => {
    gateway(ok(["Self", "Kid", "Two"]));
    webforms(["should-not-be-used"]);
    expect(await names()).toEqual(["Self", "Kid", "Two"]);
  });

  test("a solo account (only the signed-in person) has no roster, matching the WebForms tabs", async () => {
    gateway(ok(["Self"]));
    webforms(["should-not-be-used"]);
    expect(await names()).toEqual([]);
  });

  test.each<[string, object, string]>([
    ["a failed status", { header: { statusCode: 5 }, body: { family: [{ firstName: "MARK" }] } }, "the status code is not 0"],
    ["no header status", { header: {}, body: { family: [{ firstName: "MARK" }] } }, "the status code is not 0"],
    ["no body", { header: { statusCode: 0 } }, "there is no family list"],
    ["no family", { header: { statusCode: 0 }, body: {} }, "there is no family list"],
    ["a family that is no list", { header: { statusCode: 0 }, body: { family: { firstName: "MARK" } } }, "there is no family list"],
    ["an empty family", { header: { statusCode: 0 }, body: { family: [] } }, "the family list is empty"],
    ["a member without a first name", { header: { statusCode: 0 }, body: { family: [{ firstName: "MARK" }, { firstName: "" }, null] } }, "2 of 3 members have no first name"],
  ])("%s falls back to the WebForms roster", async (_, answer, rule) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    gateway(async () => answer);
    webforms(["WebKid"]);
    expect(await names()).toEqual(["WebKid"]);
    expect(log.mock.calls).toEqual([[`[clalit-mcp] gateway family answer rejected: ${rule}`]]);
    log.mockRestore();
  });

  test("a gateway failure falls back to the WebForms roster", async () => {
    gateway(async () => {
      throw new Error("gateway down");
    });
    webforms(["WebKid"]);
    expect(await names()).toEqual(["WebKid"]);
  });
});
