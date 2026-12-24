import { afterEach, describe, expect, test, vi } from "vitest";
import type { Truncation } from "@clalit/core";

const state = vi.hoisted(() => ({ cut: undefined as Truncation | undefined }));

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
      listRecords: (_source: string, options: Parameters<typeof list>[0]) => list(options),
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
