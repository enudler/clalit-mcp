import { afterEach, describe, expect, test } from "vitest";
import type { ClalitClient } from "@clalit/core";
import { appointmentTools, callAppointmentTool } from "../src/appointment-tools.js";
import { setClientSource } from "../src/tools.js";

describe("book_appointment confirmation", () => {
  process.env.CLALIT_ALLOW_BOOKING = "1";
  const calls: boolean[] = [];
  setClientSource(async () =>
    ({
      appointments: {
        book: async (_member: unknown, _target: unknown, _request: unknown, execute: boolean) => {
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
    expect(appointmentTools().find((t) => t.name === "book_appointment")?.annotations?.destructiveHint).toBe(true);
    expect(calls).toEqual([]);
  });

  test("a made-up code books nothing", async () => {
    await expect(book({ confirmation: "0000000000000000" })).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});
