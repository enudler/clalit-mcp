import { afterEach, describe, expect, test, vi } from "vitest";
import type { Truncation } from "@clalit/core";

const state = vi.hoisted(() => ({ cut: undefined as Truncation | undefined, failed: undefined as Array<{ value: string; name: string }> | undefined, error: undefined as Error | undefined, asked: undefined as unknown }));

vi.mock("../src/store.js", () => ({ loadSession: async () => ({}), clearSession: async () => {} }));
vi.mock("@clalit/core", async (original) => {
  const list = async (options: { onTruncated?: (cut: Truncation) => void }) => {
    if (state.cut) options.onTruncated?.(state.cut);
    return [];
  };
  return {
    ...(await original<typeof import("@clalit/core")>()),
    connect: async () => ({
      asMember: async (_member: string | undefined, fn: () => unknown) => fn(),
      listLabs: list,
      listPrescriptions: list,
      getHospitalLabResult: async (row: unknown) => {
        state.asked = row;
        return { title: "Section A", analytes: [] };
      },
      listDocuments: (_source: string, options: Parameters<typeof list>[0] & { onFailedHospitals?: (f: unknown) => void }) => {
        if (state.error) throw state.error;
        if (state.failed) options.onFailedHospitals?.(state.failed);
        return list(options);
      },
      listRecords: (_source: string, options: Parameters<typeof list>[0] & { onFailedHospitals?: (f: unknown) => void }) => {
        if (state.error) throw state.error;
        if (state.failed) options.onFailedHospitals?.(state.failed);
        return list(options);
      },
    }),
  };
});

const { runCli } = await import("../src/cli.js");

async function run(args: string[]) {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const code = await runCli(args);
  const result = { code, stdout: out.mock.calls.flat().join("\n"), stderr: err.mock.calls.flat().join("\n") };
  vi.restoreAllMocks();
  return result;
}

afterEach(() => {
  state.cut = undefined;
  state.failed = undefined;
  state.error = undefined;
});

describe("records with hospitals that could not be read", () => {
  const args = ["records", "--source", "hospital_labs"];

  test("--json and text both name them, also with no rows, and exit 0", async () => {
    state.failed = [{ value: "2", name: "Example Hospital B" }];
    const json = await run([...args, "--json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({ incomplete: true, failedHospitals: ["Example Hospital B"], data: [] });
    const text = await run(args);
    expect(text).toMatchObject({ code: 0, stdout: "" });
    expect(text.stderr).toContain("Example Hospital B");
  });

  test("every hospital failing is still an error", async () => {
    state.error = new Error("Clalit answered with a temporary fault.");
    expect((await run(args)).code).toBe(1);
  });
});

describe("documents", () => {
  const args = ["documents", "--source", "hospital_summaries"];

  test("--json and text say what is missing, and exit 0", async () => {
    expect(Object.keys(JSON.parse((await run([...args, "--json"])).stdout))).toEqual(["data"]);
    state.cut = { fullPage: true, fullDays: ["05.03.2019"] };
    state.failed = [{ value: "2", name: "Example Hospital B" }];
    const json = await run([...args, "--json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({ truncated: true, fullPage: true, fullDays: ["05.03.2019"], incomplete: true, failedHospitals: ["Example Hospital B"], data: [] });
    const text = await run(args);
    expect(text).toMatchObject({ code: 0, stdout: "" });
    expect(text.stderr).toContain("May be more");
    expect(text.stderr).toContain("Example Hospital B");
  });

  test("every hospital failing is an error", async () => {
    state.error = new Error("Clalit answered with a temporary fault.");
    expect((await run(args)).code).toBe(1);
  });
});

describe.each([[["labs"]], [["prescriptions"]], [["records", "--source", "diagnoses"]]])("%s", (args) => {
  test("--json carries the fields only when the list was cut", async () => {
    expect(Object.keys(JSON.parse((await run([...args, "--json"])).stdout))).toEqual(["data"]);
    state.cut = { oldestDateRead: "05.03.2019" };
    const cut = await run([...args, "--json"]);
    expect(cut.code).toBe(0);
    expect(JSON.parse(cut.stdout)).toMatchObject({ truncated: true, oldestDateRead: "05.03.2019", data: [] });
  });

  test("text output keeps stdout as it was and puts the advice on stderr", async () => {
    const whole = await run(args);
    expect(whole.stderr).toBe("");
    state.cut = {};
    const cut = await run(args);
    expect(cut.code).toBe(0);
    expect(cut.stdout).toBe(whole.stdout);
    expect(cut.stderr).toContain("Not the whole history");
  });
});

test("hospital-lab-result passes --section on", async () => {
  expect((await run(["hospital-lab-result", "--hospital", "1", "--test", "100", "--section", "Section B"])).code).toBe(0);
  expect(state.asked).toMatchObject({ context: { value: "1" }, testNumber: "100", section: "Section B" });
});
