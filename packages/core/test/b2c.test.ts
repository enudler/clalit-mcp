import { describe, expect, test } from "vitest";
import { ClalitB2C, type B2CCredential, type B2CSession } from "../src/b2c.js";
import { B2C_CLIENT_ID, B2C_ORIGIN, MYVISIT_ORIGIN, PORTAL_ORIGIN } from "../src/constants.js";
import { ClalitTransport } from "../src/transport.js";
import { AuthenticationError, ParseError, ReauthenticationRequired } from "../src/errors.js";

const CRED: B2CCredential = { version: 1, glassboxId: "gb", deviceId: "dev", registerId: "reg-1", accessToken: "AT0", registeredAt: "2026-12-18T08:48:00.000Z" };
const SESSION: B2CSession = { accessToken: "AT0", sub: "sub-1" };
const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

/** A transport stub that records the last form it was POSTed and answers a scripted response. */
function stub(answer: () => Response) {
  const seen: { body?: URLSearchParams; url?: string } = {};
  const transport = {
    async request(input: string, init: { body?: string } = {}): Promise<Response> {
      seen.url = input;
      seen.body = new URLSearchParams(init.body ?? "");
      return answer();
    },
  } as unknown as ClalitTransport;
  return { b2c: new ClalitB2C(transport, () => 1_000_000), seen };
}

const json = (obj: unknown, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
const restRefusal = (returnCode: string) =>
  json({ error: "invalid_request", error_description: `AADB2C90075: The claims exchange 'REST-CredentialsValidation' ... Reason 'Code=${returnCode};Description=x'.` }, 400);

describe("b2c refresh (the headless path)", () => {
  test("replays the device credential with the app's dummy username/password and rolls the access token", async () => {
    const { b2c, seen } = stub(() => json({ access_token: "AT1", token_type: "Bearer", expires_in: "86400" }));
    const next = await b2c.refresh(CRED);
    expect(seen.url).toContain("B2C_1A_Clalit_ROPC_BIO_PlainText");
    expect(seen.body?.get("client_id")).toBe(B2C_CLIENT_ID);
    expect(seen.body?.get("scope")).toBe(B2C_CLIENT_ID);
    expect(seen.body?.get("username")).toBe("postVerifyBio");
    expect(seen.body?.get("clalit_register_id")).toBe("reg-1");
    expect(seen.body?.get("clalit_device_id")).toBe("dev");
    expect(seen.body?.get("clalit_glassbox_id")).toBe("gb");
    expect(seen.body?.get("access_token")).toBe("AT0");
    expect(next).toEqual({ ...CRED, accessToken: "AT1" });
  });

  test("a revoked device means sign in again", async () => {
    const { b2c } = stub(() => restRefusal("ReturnCode2"));
    await expect(b2c.refresh(CRED)).rejects.toBeInstanceOf(ReauthenticationRequired);
  });

  test("Clalit's technical error is not taken for refused credentials", async () => {
    const { b2c } = stub(() => restRefusal("ReturnCode-1"));
    const err = await b2c.refresh(CRED).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthenticationError);
    expect(err).not.toBeInstanceOf(ReauthenticationRequired);
  });

  test("a refresh missing the token is a parse error, not a silent empty credential", async () => {
    const { b2c } = stub(() => json({ expires_in: "3600" }));
    await expect(b2c.refresh(CRED)).rejects.toBeInstanceOf(ParseError);
  });
});

describe("b2c one-time sign-in", () => {
  test("login sends the app username (not the ID) and the ID as clalit_user_id", async () => {
    const { b2c, seen } = stub(() => json({ access_token: jwt({ sub: "SUB" }) }));
    const session = await b2c.login("123456789", "my-app-user", "pw");
    expect(seen.url).toContain("B2C_1A_Clalit_ROPC_Login_PlainText");
    expect(seen.body?.get("clalit_user_id")).toBe("123456789");
    expect(seen.body?.get("username")).toBe("my-app-user");
    expect(seen.body?.get("clalit_glassbox_id")).toBeTruthy();
    expect(session.sub).toBe("SUB");
  });

  test("a bad username or password means sign in again", async () => {
    const { b2c } = stub(() => restRefusal("ReturnCode5"));
    await expect(b2c.login("id", "user", "pw")).rejects.toBeInstanceOf(ReauthenticationRequired);
  });

  test("sendOtp hands verify the OTP step's own token, not the login one", async () => {
    const token = jwt({ sub: "OTP" });
    const { b2c, seen } = stub(() => json({ access_token: token }));
    const next = await b2c.sendOtp("123456789");
    expect(seen.url).toContain("B2C_1A_Clalit_ROPC_OTP_PlainText");
    expect(seen.body?.get("clalit_user_id")).toBe("123456789");
    expect(next).toEqual({ accessToken: token, sub: "OTP" });
  });

  test("verifyOtp sends the session and the code", async () => {
    const { b2c, seen } = stub(() => json({ access_token: "AT" }));
    await b2c.verifyOtp(SESSION, "123456");
    expect(seen.body?.get("clalit_session_id")).toBe("sub-1");
    expect(seen.body?.get("clalit_verification_code")).toBe("123456");
  });

  test("registerBio takes the register id from the returned token's sub, and keeps no ID", async () => {
    const token = jwt({ sub: "REG" });
    const { b2c, seen } = stub(() => json({ access_token: token, token_type: "Bearer", expires_in: "604800" }));
    const cred = await b2c.registerBio("123456789", "my-app-user", "pw");
    expect(seen.url).toContain("B2C_1A_Clalit_ROPC_BIO_Register_PlainText");
    expect(seen.body?.get("username")).toBe("my-app-user");
    expect(seen.body?.get("clalit_device_id")).toBe(cred.deviceId);
    expect(cred).toMatchObject({ registerId: "REG", accessToken: token, registeredAt: new Date(1_000_000).toISOString() });
    expect(JSON.stringify(cred)).not.toContain("123456789");
  });

  test("a registration whose token has no sub is an error", async () => {
    const { b2c } = stub(() => json({ access_token: "AT2" }));
    await expect(b2c.registerBio("id", "user", "pw")).rejects.toBeInstanceOf(AuthenticationError);
  });
});

describe("transport origin gating", () => {
  const seam = () => new ClalitTransport({ minGapMs: 0, fetch: async () => new Response("{}", { headers: { "content-type": "application/json" } }) });

  test("the B2C host is reached only by a request that names itself b2c, not by pharmacy booking", async () => {
    const transport = seam();
    await expect(transport.request(`${B2C_ORIGIN}/x`)).rejects.toThrow(/allowlist/);
    await expect(transport.request(`${B2C_ORIGIN}/x`, { pharmacyBooking: true })).rejects.toThrow(/allowlist/);
    await expect(transport.request(`${B2C_ORIGIN}/x`, { b2c: true })).resolves.toBeInstanceOf(Response);
  });

  test("the b2c flag does not open the pharmacy hosts, and no cookie rides to B2C", async () => {
    const got: Array<string | null> = [];
    const transport = new ClalitTransport({
      minGapMs: 0,
      fetch: async (_input, init) => {
        got.push(new Headers(init?.headers).get("cookie"));
        return new Response("{}", { headers: { "set-cookie": "b2c=1; Domain=.clalit.co.il; Path=/", "content-type": "application/json" } });
      },
    });
    await transport.request(`${PORTAL_ORIGIN}/a`, { headers: { cookie: "x=1" } });
    await transport.request(`${B2C_ORIGIN}/x`, { b2c: true });
    expect(got[got.length - 1]).toBeNull();
    await expect(transport.request(`${MYVISIT_ORIGIN}/x`, { b2c: true })).rejects.toThrow(/allowlist/);
  });
});
