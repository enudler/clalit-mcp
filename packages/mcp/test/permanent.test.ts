import { afterEach, describe, expect, test, vi } from "vitest";
import { ReauthenticationRequired, type B2CCredential } from "@clalit/core";
import { CodeExpired, PermanentSignIn } from "../src/permanent.js";

const SESSION = { accessToken: "AT", sub: "S" };
const HOUR = 3_600_000;
const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
/** A token issued `ageMs` before the test clock (0) that lasts `lifeMs`. */
const token = (ageMs: number, lifeMs = 24 * HOUR) => jwt({ iat: -ageMs / 1000, exp: (lifeMs - ageMs) / 1000 });
const cred = (accessToken = "AT2"): B2CCredential => ({ version: 1, glassboxId: "g", deviceId: "d", registerId: "R", accessToken, registeredAt: "2026-12-18T08:48:00.000Z" });

function setup(opts: { saved?: B2CCredential; refresh?: () => Promise<B2CCredential> } = {}) {
  let stored = opts.saved;
  const b2c = {
    login: vi.fn(async () => SESSION),
    sendOtp: vi.fn(async () => SESSION),
    verifyOtp: vi.fn(async (_s: unknown, code: string) => {
      if (code !== "123456") throw new Error("wrong code");
    }),
    registerBio: vi.fn(async () => cred()),
    refresh: vi.fn(opts.refresh ?? (async () => cred("AT3"))),
  };
  const permanent = new PermanentSignIn({
    b2c,
    load: async () => stored,
    save: async (c) => {
      stored = c;
    },
    clear: async () => {
      stored = undefined;
    },
    now: () => 0,
  });
  return {
    permanent,
    b2c,
    stored: () => stored,
    put: (c: B2CCredential | undefined) => {
      stored = c;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("permanent sign-in setup", () => {
  test("a computer that is already a trusted device sends no SMS and is not re-registered", async () => {
    const { permanent, b2c } = setup({ saved: cred() });
    await permanent.sendCode("123456789", "user", "pw");
    expect(b2c.login).not.toHaveBeenCalled();
    expect(b2c.sendOtp).not.toHaveBeenCalled();
  });

  test("a double submit sends one SMS", async () => {
    const { permanent, b2c } = setup();
    await Promise.all([permanent.sendCode("123456789", "user", "pw"), permanent.sendCode("123456789", "user", "pw")]);
    await permanent.sendCode("123456789", "user", "pw");
    expect(b2c.sendOtp).toHaveBeenCalledTimes(1);
    expect(permanent.awaitingCode).toBe(true);
  });

  test("a wrong code can be retyped; the right one registers and saves the device", async () => {
    const { permanent, b2c, stored } = setup();
    await permanent.sendCode("123456789", "user", "pw");
    await expect(permanent.confirm("000000")).rejects.toThrow("wrong code");
    expect(permanent.awaitingCode).toBe(true);
    await permanent.confirm("123456");
    expect(b2c.registerBio).toHaveBeenCalledWith("123456789", "user", "pw");
    expect(stored()).toEqual(cred());
    expect(permanent.awaitingCode).toBe(false);
  });

  test("cancelling while the code is being sent keeps no password", async () => {
    const { permanent, b2c } = setup();
    let sent!: () => void;
    b2c.sendOtp.mockImplementationOnce(() => new Promise((r) => (sent = () => r(SESSION))));
    const sending = permanent.sendCode("123456789", "user", "pw");
    await vi.waitFor(() => expect(sent).toBeTypeOf("function"));
    permanent.cancel();
    sent();
    await sending;
    expect(permanent.awaitingCode).toBe(false);
  });

  test("cancelling while Clalit checks the code registers nothing", async () => {
    const { permanent, b2c, stored } = setup();
    let checked!: () => void;
    b2c.verifyOtp.mockImplementationOnce(() => new Promise<void>((r) => (checked = r)));
    await permanent.sendCode("123456789", "user", "pw");
    const confirming = permanent.confirm("123456");
    await vi.waitFor(() => expect(checked).toBeTypeOf("function"));
    permanent.cancel();
    checked();
    await expect(confirming).rejects.toBeInstanceOf(CodeExpired);
    expect(b2c.registerBio).not.toHaveBeenCalled();
    expect(stored()).toBeUndefined();
  });

  test("a send from another tab during registration sends no second SMS", async () => {
    const { permanent, b2c } = setup();
    let registered!: () => void;
    b2c.registerBio.mockImplementationOnce(() => new Promise((r) => (registered = () => r(cred()))));
    await permanent.sendCode("123456789", "user", "pw");
    const confirming = permanent.confirm("123456");
    await vi.waitFor(() => expect(registered).toBeTypeOf("function"));
    const sending = permanent.sendCode("123456789", "user", "pw");
    registered();
    await Promise.all([confirming, sending]);
    expect(b2c.sendOtp).toHaveBeenCalledTimes(1);
    expect(permanent.awaitingCode).toBe(false);
  });

  test("an earlier setup's timer does not end a newer one early", async () => {
    vi.useFakeTimers();
    const { permanent } = setup();
    await permanent.sendCode("123456789", "user", "pw");
    permanent.cancel();
    vi.advanceTimersByTime(9 * 60_000);
    await permanent.sendCode("123456789", "user", "pw");
    vi.advanceTimersByTime(2 * 60_000);
    expect(permanent.awaitingCode).toBe(true);
  });

  test("a setup nobody finishes drops the password after ten minutes", async () => {
    vi.useFakeTimers();
    const { permanent, b2c } = setup();
    await permanent.sendCode("123456789", "user", "pw");
    vi.advanceTimersByTime(10 * 60_000 + 1);
    expect(permanent.awaitingCode).toBe(false);
    await expect(permanent.confirm("123456")).rejects.toBeInstanceOf(CodeExpired);
    expect(b2c.verifyOtp).not.toHaveBeenCalled();
  });
});

describe("permanent sign-in upkeep", () => {
  test("a token is rolled once it is 12 hours old, the 7-day one from registration too", async () => {
    for (const [age, life, rolled] of [
      [4 * HOUR, 24 * HOUR, false],
      [13 * HOUR, 24 * HOUR, true],
      [HOUR, 7 * 24 * HOUR, false],
      [13 * HOUR, 7 * 24 * HOUR, true],
    ] as const) {
      const { permanent, stored } = setup({ saved: cred(token(age, life)) });
      await permanent.refresh();
      expect(stored()?.accessToken === "AT3").toBe(rolled);
    }
  });

  test("a device Clalit refuses is dropped; a passing outage keeps it", async () => {
    const revoked = setup({ saved: cred(token(13 * HOUR)), refresh: async () => Promise.reject(new ReauthenticationRequired(400)) });
    await expect(revoked.permanent.refresh()).rejects.toBeInstanceOf(ReauthenticationRequired);
    expect(revoked.stored()).toBeUndefined();

    const outage = setup({ saved: cred(token(13 * HOUR)), refresh: async () => Promise.reject(new Error("fetch failed")) });
    await expect(outage.permanent.refresh()).rejects.toThrow("fetch failed");
    expect(outage.stored()).toBeDefined();
  });

  test("a refresh does not bring back a device another server process forgot", async () => {
    const s = setup({
      saved: cred(token(13 * HOUR)),
      refresh: async () => {
        s.put(undefined);
        return cred("AT3");
      },
    });
    await s.permanent.refresh();
    expect(s.stored()).toBeUndefined();
  });

  test("forgetting while a refresh is in flight leaves no device behind", async () => {
    let finish!: (c: B2CCredential) => void;
    const { permanent, stored } = setup({ saved: cred(token(20 * HOUR)), refresh: () => new Promise((r) => (finish = r)) });
    const refreshing = permanent.refresh();
    const forgetting = permanent.forget();
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    finish(cred("AT3"));
    await Promise.all([refreshing, forgetting]);
    expect(stored()).toBeUndefined();
  });
});

describe("freshToken (opens the gateway session)", () => {
  test("refreshes even a young token and returns the rolled access token", async () => {
    const s = setup({ saved: cred(token(1 * HOUR)), refresh: async () => cred("ATfresh") });
    const t = await s.permanent.freshToken();
    expect(s.b2c.refresh).toHaveBeenCalledTimes(1);
    expect(t).toBe("ATfresh");
    expect(s.stored()?.accessToken).toBe("ATfresh");
  });

  test("no trusted device means sign in again", async () => {
    const s = setup();
    await expect(s.permanent.freshToken()).rejects.toBeInstanceOf(ReauthenticationRequired);
  });

  test("a revoked device is dropped and surfaced", async () => {
    const s = setup({
      saved: cred(),
      refresh: async () => {
        throw new ReauthenticationRequired();
      },
    });
    await expect(s.permanent.freshToken()).rejects.toBeInstanceOf(ReauthenticationRequired);
    expect(s.stored()).toBeUndefined();
  });
});
