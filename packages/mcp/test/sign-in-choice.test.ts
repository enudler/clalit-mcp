import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ClalitB2C } from "@clalit/core";
import { runLoginHttp, type RunLoginHttpOptions } from "@clalit/cli/http-login";
import { SessionManager } from "../src/session.js";

vi.mock("@clalit/cli/http-login", async (original) => ({
  ...(await original<typeof import("@clalit/cli/http-login")>()),
  runLoginHttp: vi.fn(() => new Promise<number>(() => undefined)),
}));

const HOUR = 3_600_000;
let dir: string;
let manager: SessionManager;
let url: string;
let csrf: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "clalit-choice-"));
  process.env.CLALIT_CONFIG_DIR = dir;
  process.env.CLALIT_LOGIN_PORT = "0";
  vi.mocked(runLoginHttp).mockClear();
  manager = new SessionManager();
  url = await manager.signInUrl();
  csrf = /name="csrf" value="([^"]+)"/.exec(await (await fetch(url)).text())![1]!;
});

afterEach(() => {
  manager.stop();
  vi.restoreAllMocks();
  delete process.env.CLALIT_CONFIG_DIR;
  delete process.env.CLALIT_LOGIN_PORT;
});

const post = (path: string, form: Record<string, string>) =>
  fetch(new URL(path, url), { method: "POST", redirect: "manual", body: new URLSearchParams({ csrf, ...form }) });

/** What the website sign-in was started with, after it reports success. */
async function signInCompletes(): Promise<RunLoginHttpOptions> {
  const options = vi.mocked(runLoginHttp).mock.calls.at(-1)![0]!;
  await options.onSignedIn!().catch(() => undefined);
  return options;
}

const endsIn = () => (JSON.parse(readFileSync(join(dir, "session-limit.json"), "utf8")) as { endsAt: number }).endsAt - Date.now();

test("temporary: the length picked before signing in is the one kept", async () => {
  expect((await post("sign-in", { length: "1h" })).status).toBe(303);
  const options = await signInCompletes();
  expect(options.idNumber).toBeUndefined();
  expect(endsIn()).toBeGreaterThan(0.9 * HOUR);
  expect(endsIn()).toBeLessThanOrEqual(HOUR);
});

test("permanent while signed out: registers, then signs in to the website with the same ID, kept as long as Clalit allows", async () => {
  const token = `h.${Buffer.from(JSON.stringify({ iat: Date.now() / 1000 })).toString("base64url")}.s`;
  vi.spyOn(ClalitB2C.prototype, "login").mockResolvedValue({ accessToken: "a", sub: "s" } as never);
  vi.spyOn(ClalitB2C.prototype, "sendOtp").mockResolvedValue({ accessToken: "a", sub: "s" } as never);
  vi.spyOn(ClalitB2C.prototype, "verifyOtp").mockResolvedValue(undefined);
  vi.spyOn(ClalitB2C.prototype, "registerBio").mockResolvedValue({
    version: 1, glassboxId: "g", deviceId: "d", registerId: "r", accessToken: token, registeredAt: new Date().toISOString(),
  });

  await post("permanent", { step: "send", username: "u", password: "p", id: "123456782" });
  expect(runLoginHttp).not.toHaveBeenCalled();
  expect((await post("permanent", { step: "confirm", code: "123456" })).headers.get("location")).toBe("./");
  expect(existsSync(join(dir, "b2c.json"))).toBe(true);

  const options = await signInCompletes();
  expect(options.idNumber).toBe("123456782");
  expect(endsIn()).toBeGreaterThan(300 * 24 * HOUR);
});
