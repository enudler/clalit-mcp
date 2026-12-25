import { describe, expect, test } from "vitest";
import type { ClalitClient, Truncation } from "@clalit/core";
import { listLabsTool, listPrescriptionsTool, listRecordsTool, withClient } from "../src/tools.js";

interface Options {
  onTruncated?: (cut: Truncation) => void;
}

/** A client with empty lists that says each read was cut while `cut` is set. */
function client(state: { cut?: Truncation }): ClalitClient {
  const list = async (options: Options) => {
    if (state.cut) options.onTruncated?.(state.cut);
    return [];
  };
  return {
    listLabs: list,
    listPrescriptions: list,
    listRecords: (_source: string, options: Options) => list(options),
  } as unknown as ClalitClient;
}

describe.each<[string, () => Promise<object>]>([
  ["list_labs", () => listLabsTool({})],
  ["list_prescriptions", () => listPrescriptionsTool({})],
  ["list_records", () => listRecordsTool({ source: "diagnoses" })],
])("%s", (_name, call) => {
  test("says when the list was cut, and only then", async () => {
    const state: { cut?: Truncation } = { cut: { oldestDateRead: "05.03.2019" } };
    const fake = client(state);
    const cut = await withClient(fake, () => call());
    expect(cut).toMatchObject({ truncated: true, oldestDateRead: "05.03.2019", data: [] });
    expect((cut as { advice?: string }).advice).toContain("05.03.2019");
    expect((cut as { advice?: string }).advice?.includes("prescriptionNo")).toBe(_name === "list_prescriptions");
    expect(Object.keys(cut).indexOf("truncated")).toBeLessThan(Object.keys(cut).indexOf("data"));

    delete state.cut;
    expect(Object.keys(await withClient(fake, () => call()))).toEqual(["data", "guidance"]);
  });
});
