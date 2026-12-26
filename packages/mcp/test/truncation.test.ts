import { describe, expect, test } from "vitest";
import type { ClalitClient, Truncation } from "@clalit/core";
import { getHospitalLabResultTool, hospitalLabLinkSchema, listLabsTool, listDocumentsTool, listLabOrdersTool, listPrescriptionsTool, listRecordsTool, withClient } from "../src/tools.js";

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
  ["list_prescriptions", () => listPrescriptionsTool({ includeExpired: true })],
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

test("list_records names the hospitals that could not be read, beside a cut's advice", async () => {
  const fake = {
    listRecords: async (_source: string, options: Options & { onFailedHospitals?: (f: Array<{ value: string; name: string }>) => void }) => {
      options.onTruncated?.({});
      options.onFailedHospitals?.([{ value: "2", name: "Example Hospital B" }]);
      return [];
    },
  } as unknown as ClalitClient;
  const answer = await withClient(fake, () => listRecordsTool({ source: "hospital_labs" }));
  expect(answer).toMatchObject({
    truncated: true,
    advice: expect.stringContaining("Not the whole history"),
    incomplete: true,
    failedHospitals: ["Example Hospital B"],
    failedHospitalsAdvice: expect.stringContaining("does not mean there are no records"),
    data: [],
  });
  expect(Object.keys(answer).indexOf("incomplete")).toBeLessThan(Object.keys(answer).indexOf("data"));
});

test("list_documents says a page was full and which hospitals could not be read, and neither when complete", async () => {
  let complete = false;
  const fake = {
    listDocuments: async (_source: string, options: Options & { onFailedHospitals?: (f: Array<{ value: string; name: string }>) => void }) => {
      if (complete) return [];
      options.onTruncated?.({ fullPage: true, fullDays: ["05.03.2019"] });
      options.onFailedHospitals?.([{ value: "2", name: "Example Hospital B" }]);
      return [];
    },
  } as unknown as ClalitClient;
  const call = () => withClient(fake, () => listDocumentsTool({ source: "hospital_summaries" }));
  const answer = await call();
  expect(answer).toMatchObject({ truncated: true, fullPage: true, fullDays: ["05.03.2019"], incomplete: true, failedHospitals: ["Example Hospital B"], data: [] });
  expect(Object.keys(answer).indexOf("incomplete")).toBeLessThan(Object.keys(answer).indexOf("data"));
  complete = true;
  expect(Object.keys(await call())).toEqual(["data", "guidance"]);
});

test("get_hospital_lab_result passes section on", async () => {
  let asked: unknown;
  const fake = {
    getHospitalLabResult: async (row: unknown) => {
      asked = row;
      return {};
    },
  } as unknown as ClalitClient;
  await withClient(fake, () => getHospitalLabResultTool(hospitalLabLinkSchema.parse({ hospital: "1", testNumber: "100", section: "Section B" })));
  expect(asked).toMatchObject({ context: { value: "1" }, testNumber: "100", section: "Section B" });
});

test.each<[string, () => Promise<object>]>([
  ["list_labs", () => listLabsTool({})],
  ["list_records", () => listRecordsTool({ source: "diagnoses" })],
  ["list_documents", () => listDocumentsTool({ source: "form17" })],
  ["list_lab_orders", () => listLabOrdersTool()],
])("%s says when an empty list is not confirmed", async (_name, call) => {
  const list = async (options: { onUnconfirmedEmpty?: () => void }) => {
    options.onUnconfirmedEmpty?.();
    return [];
  };
  const fake = {
    listLabs: list,
    listLabOrders: list,
    listRecords: (_source: string, options: Parameters<typeof list>[0]) => list(options),
    listDocuments: (_source: string, options: Parameters<typeof list>[0]) => list(options),
  } as unknown as ClalitClient;
  expect(await withClient(fake, () => call())).toMatchObject({ emptyUnconfirmed: true, emptyAdvice: expect.stringContaining("does not mean there are none"), data: [] });
});

test("list_prescriptions says when the expired ones were left out", async () => {
  expect(await withClient(client({}), () => listPrescriptionsTool({}))).toMatchObject({ expiredLeftOut: true, data: [] });
});

test("list_documents gives a document without a PDF no ref and no next step", async () => {
  const fake = { listDocuments: async () => [{ source: "form17", date: "01.03.2026", details: ["EXAMPLE"], noDocument: true }] } as unknown as ClalitClient;
  const answer = (await withClient(fake, () => listDocumentsTool({ source: "form17" }))) as { data: object[] };
  expect(answer.data[0]).toEqual({ source: "form17", date: "01.03.2026", details: ["EXAMPLE"], noDocument: true });
});
