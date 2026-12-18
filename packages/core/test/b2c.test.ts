import { describe, expect, test } from "vitest";
import { ClalitB2C, newDeviceCredential, type B2CCredential, type B2CSession } from "../src/b2c.js";
import { APIM_ORIGIN, B2C_CLIENT_ID, B2C_ORIGIN, PORTAL_ORIGIN } from "../src/constants.js";
import { ClalitTransport } from "../src/transport.js";
import { AuthenticationError, ParseError, ReauthenticationRequired } from "../src/errors.js";

const CRED: B2CCredential = { version: 1, username: "id-1", glassboxId: "gb", deviceId: "dev", deviceInfo: "clalit-mcp", bioType: "2", registerId: "reg-1", accessToken: "AT0" };
const SESSION: B2CSession = { accessToken: "AT0", sub: "sub-1" };

/** A transport stub that records the last form it was POSTed and answers a scripted response. */
function stub(answer: (form: URLSearchParams) => Response) {
  const seen: { body?: URLSearchParams; headers?: Record<string, string>; url?: string } = {};
  const transport = {
    async request(input: string, init: { body?: string; headers?: Record<string, string> } = {}): Promise<Response> {
      seen.url = input;
      seen.headers = init.headers;
      seen.body = new URLSearchParams(init.body ?? "");
      return answer(seen.body);
    },
  } as unknown as ClalitTransport;
  return { b2c: new ClalitB2C(transport, () => 1_000_000), seen };
}

const json = (obj: unknown, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

describe("b2c refresh (the always-on hot path)", () => {
  test("replays the device credential with the dummy fillers, the bare-guid client_id/scope, and rolls the access token", async () => {
    const { b2c, seen } = stub(() => json({ access_token: "AT1", expires_in: 3600 }));
    const { tokens, credential } = await b2c.refresh(CRED);
    expect(seen.url).toContain("B2C_1A_Clalit_ROPC_BIO_PlainText");
    expect(seen.body?.get("client_id")).toBe(B2C_CLIENT_ID);
    expect(seen.body?.get("scope")).toBe(B2C_CLIENT_ID);
    expect(seen.body?.get("username")).toBe("postVerifyBio");
    expect(seen.body?.get("password")).toBe("postVerifyBio");
    expect(seen.body?.get("clalit_register_id")).toBe("reg-1");
    expect(seen.body?.get("clalit_device_id")).toBe("dev");
    expect(seen.body?.get("clalit_glassbox_id")).toBe("gb");
    expect(seen.body?.get("access_token")).toBe("AT0");
    expect(tokens).toEqual({ accessToken: "AT1", expiresAt: 1_000_000 + 3600_000 });
    expect(credential.accessToken).toBe("AT1");
  });

  test("a device not yet registered is refused before any request", async () => {
    const { b2c } = stub(() => json({ access_token: "AT1", expires_in: 3600 }));
    await expect(b2c.refresh({ ...CRED, registerId: undefined })).rejects.toBeInstanceOf(AuthenticationError);
  });

  test("a revoked device (REST credential check reports it invalid) means sign in again", async () => {
    const { b2c } = stub(() => json({ error: "invalid_request", error_description: "AADB2C90075: The claims exchange 'REST-CredentialsValidation' ... 'Code=ReturnCode2;Description=InvalidOrEmptyRequest'" }, 400));
    await expect(b2c.refresh(CRED)).rejects.toBeInstanceOf(ReauthenticationRequired);
  });

  test("a refresh missing the token is a parse error, not a silent empty session", async () => {
    const { b2c } = stub(() => json({ expires_in: 3600 }));
    await expect(b2c.refresh(CRED)).rejects.toBeInstanceOf(ParseError);
  });
});

describe("b2c one-time sign-in", () => {
  test("login sends the app username (not the ID), the ID as clalit_user_id, bare-guid scope, and a glassbox id", async () => {
    const { b2c, seen } = stub(() => json({ access_token: "header.eyJzdWIiOiJTVUIifQ.sig", expires_in: 3600 }));
    const session = await b2c.login("123456782", "my-app-user", "pw");
    expect(seen.url).toContain("B2C_1A_Clalit_ROPC_Login_PlainText");
    expect(seen.body?.get("clalit_user_id")).toBe("123456782");
    expect(seen.body?.get("username")).toBe("my-app-user");
    expect(seen.body?.get("password")).toBe("pw");
    expect(seen.body?.get("scope")).toBe(B2C_CLIENT_ID);
    expect(seen.body?.get("clalit_glassbox_id")).toBeTruthy();
    expect(session.sub).toBe("SUB"); // decoded from the access token's JWT payload
  });

  test("bad username/password (REST ReturnCode) means sign in again", async () => {
    const { b2c } = stub(() => json({ error: "invalid_request", error_description: "AADB2C90075: ... 'REST-CredentialsValidation' ... Code=ReturnCode5;Description=InvalidUserNameOrPassword" }, 400));
    await expect(b2c.login("id", "user", "pw")).rejects.toBeInstanceOf(ReauthenticationRequired);
  });

  test("sendOtp uses the dummy username/password and carries the session", async () => {
    const { b2c, seen } = stub(() => json({ clalit_user_identifier: "uid-9" }));
    const next = await b2c.sendOtp("123456782", SESSION);
    expect(seen.url).toContain("B2C_1A_Clalit_ROPC_OTP_PlainText");
    expect(seen.body?.get("username")).toBe("1");
    expect(seen.body?.get("clalit_user_id")).toBe("123456782");
    expect(next.userIdentifier).toBe("uid-9");
  });

  test("registerBio uses the app username + real password + device fields and keeps the register id B2C issues", async () => {
    const { b2c, seen } = stub(() => json({ access_token: "AT2", clalit_register_id: "REG" }));
    const cred = await b2c.registerBio("123456782", "my-app-user", "pw", SESSION);
    expect(seen.url).toContain("B2C_1A_Clalit_ROPC_BIO_Register_PlainText");
    expect(seen.body?.get("clalit_user_id")).toBe("123456782");
    expect(seen.body?.get("username")).toBe("my-app-user");
    expect(seen.body?.get("password")).toBe("pw");
    expect(seen.body?.get("clalit_device_id")).toBe(cred.deviceId);
    expect(seen.body?.get("clalit_register_date")).toBeTruthy();
    expect(cred.registerId).toBe("REG");
    expect(cred.accessToken).toBe("AT2");
  });

  test("registration that returns no register id is an error", async () => {
    const { b2c } = stub(() => json({ access_token: "AT2" }));
    await expect(b2c.registerBio("id", "user", "pw", SESSION)).rejects.toBeInstanceOf(AuthenticationError);
  });
});

test("newDeviceCredential makes distinct random ids each time", () => {
  const a = newDeviceCredential("id");
  const b = newDeviceCredential("id");
  expect(a.deviceId).not.toBe(b.deviceId);
  expect(a.glassboxId).not.toBe(b.glassboxId);
  expect(a.username).toBe("id");
});

describe("transport origin gating", () => {
  const seam = () =>
    new ClalitTransport({ minGapMs: 0, fetch: async () => new Response("{}", { headers: { "content-type": "application/json" } }) });

  test("the B2C / APIM hosts are reached only by a request that names itself b2c", async () => {
    const transport = seam();
    await expect(transport.request(`${B2C_ORIGIN}/x`)).rejects.toThrow(/allowlist/);
    await expect(transport.request(`${APIM_ORIGIN}/x`)).rejects.toThrow(/allowlist/);
    await expect(transport.request(`${B2C_ORIGIN}/x`, { b2c: true })).resolves.toBeInstanceOf(Response);
    await expect(transport.request(`${APIM_ORIGIN}/x`, { b2c: true })).resolves.toBeInstanceOf(Response);
  });

  test("the b2c flag does not open the pharmacy hosts, and no cookie rides to B2C", async () => {
    const got: Array<string | null> = [];
    const transport = new ClalitTransport({ minGapMs: 0, fetch: async (_input, init) => { got.push(new Headers(init?.headers).get("cookie")); return new Response("{}", { headers: { "set-cookie": "b2c=1; Domain=.clalit.co.il; Path=/", "content-type": "application/json" } }); } });
    await transport.request(`${PORTAL_ORIGIN}/a`, { headers: { cookie: "x=1" } });
    await transport.request(`${B2C_ORIGIN}/x`, { b2c: true });
    expect(got[got.length - 1]).toBeNull();
    await expect(transport.request("https://clalitmyvisit.clalit.co.il/x", { b2c: true })).rejects.toThrow(/allowlist/);
  });
});
