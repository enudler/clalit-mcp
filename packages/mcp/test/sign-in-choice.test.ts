import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ClalitB2C, establishSession, type ClalitClient, type ClalitSession } from "@clalit/core";
import { runLoginHttp, type RunLoginHttpOptions } from "@clalit/cli/http-login";
import { SessionManager } from "../src/session.js";

vi.mock("@clalit/cli/http-login", async (original) => ({
  ...(await original<typeof import("@clalit/cli/http-login")>()),
  runLoginHttp: vi.fn(() => new Promise<number>(() => undefined)),
}));
vi.mock("@clalit/cli/playwright-cookies", () => ({ warmPortalCookiesViaPlaywright: vi.fn(async () => undefined) }));
vi.mock("@clalit/core", async (original) => {
  const session: ClalitSession = { version: 1, authenticatedAt: new Date().toISOString(), cookies: { cookies: [] } as never };
  return {
    ...(await original<typeof import("@clalit/core")>()),
    establishSession: vi.fn(async () => session),
    connect: vi.fn(async () => ({ exportSession: async () => session, checkSession: async () => undefined }) as unknown as ClalitClient),
  };
});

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
  vi.mocked(establishSession).mockClear();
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

const device = () => ({
  version: 1 as const, glassboxId: "g", deviceId: "d", registerId: "r", registeredAt: new Date().toISOString(),
  accessToken: `h.${Buffer.from(JSON.stringify({ iat: Date.now() / 1000 })).toString("base64url")}.s`,
});

async function setUpPermanent(): Promise<void> {
  vi.spyOn(ClalitB2C.prototype, "login").mockResolvedValue({ accessToken: "a", sub: "s" } as never);
  vi.spyOn(ClalitB2C.prototype, "sendOtp").mockResolvedValue({ accessToken: "a", sub: "s" } as never);
  vi.spyOn(ClalitB2C.prototype, "verifyOtp").mockResolvedValue(undefined);
  vi.spyOn(ClalitB2C.prototype, "registerBio").mockResolvedValue(device());
  vi.spyOn(ClalitB2C.prototype, "refresh").mockImplementation(async () => device());
  await post("permanent", { step: "send", username: "u", password: "p", id: "123456782" });
  expect((await post("permanent", { step: "confirm", code: "123456" })).headers.get("location")).toBe("./");
  expect(existsSync(join(dir, "b2c.json"))).toBe(true);
}

test("permanent while signed out: the new device signs in by itself, no website sign-in, kept as long as Clalit allows", async () => {
  await setUpPermanent();
  expect(runLoginHttp).not.toHaveBeenCalled();
  expect(manager.keeper.status().state).toBe("signed_in");
  expect(endsIn()).toBeGreaterThan(300 * 24 * HOUR);
});

test("permanent while signed out: when the device can't sign in, the website sign-in follows with the same ID", async () => {
  vi.mocked(establishSession).mockRejectedValueOnce(new Error("portal down"));
  await setUpPermanent();
  expect(existsSync(join(dir, "session-limit.json"))).toBe(false);
  const options = await signInCompletes();
  expect(options.idNumber).toBe("123456782");
  expect(endsIn()).toBeGreaterThan(300 * 24 * HOUR);
});

test("trusted device, signed out: Reconnect signs in by itself, even past the end of an earlier temporary sign-in", async () => {
  writeFileSync(join(dir, "b2c.json"), JSON.stringify(device()));
  writeFileSync(join(dir, "session-limit.json"), JSON.stringify({ endsAt: Date.now() - HOUR }));
  vi.spyOn(ClalitB2C.prototype, "refresh").mockImplementation(async () => device());
  expect(await (await fetch(url)).text()).toContain("Reconnect");

  expect((await post("sign-in", {})).status).toBe(303);
  expect(runLoginHttp).not.toHaveBeenCalled();
  expect(manager.keeper.status().state).toBe("signed_in");
  expect(endsIn()).toBeGreaterThan(300 * 24 * HOUR);
});
