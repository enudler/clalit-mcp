import { describe, expect, test } from "vitest";
import { ClalitB2C, newDeviceCredential, type B2CCredential } from "../src/b2c.js";
import { APIM_ORIGIN, B2C_CLIENT_ID, B2C_ORIGIN, PORTAL_ORIGIN } from "../src/constants.js";
import { ClalitTransport } from "../src/transport.js";
import { ParseError, ReauthenticationRequired } from "../src/errors.js";

const CRED: B2CCredential = { version: 1, username: "id-1", deviceId: "dev", bioSecret: "sec" };

/** A transport stub that records the form it was POSTed and answers a scripted response. */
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

const tokenOk = () => new Response(JSON.stringify({ access_token: "AT", refresh_token: "RT2", expires_in: 3600 }), { headers: { "content-type": "application/json" } });

describe("b2c refresh (the always-on hot path)", () => {
  test("sends the BIO secret + deviceId with the confirmed client_id and scope, and rolls the refresh token", async () => {
    const { b2c, seen } = stub(tokenOk);
    const { tokens, credential } = await b2c.refresh(CRED);
    expect(seen.url).toContain("B2C_1A_Clalit_ROPC_BIO_PlainText");
    expect(seen.body?.get("client_id")).toBe(B2C_CLIENT_ID);
    expect(seen.body?.get("scope")).toBe(`openid ${B2C_CLIENT_ID} offline_access`);
    expect(seen.body?.get("username")).toBe("id-1");
    expect(seen.body?.get("password")).toBe("sec");
    expect(seen.body?.get("deviceId")).toBe("dev");
    expect(tokens).toEqual({ accessToken: "AT", refreshToken: "RT2", expiresAt: 1_000_000 + 3600_000 });
    expect(credential.refreshToken).toBe("RT2");
    expect(credential.bioSecret).toBe("sec");
  });

  test("an expired/revoked credential (invalid_grant) means sign in again", async () => {
    const { b2c } = stub(() => new Response(JSON.stringify({ error: "invalid_grant", error_description: "expired" }), { status: 400, headers: { "content-type": "application/json" } }));
    await expect(b2c.refresh(CRED)).rejects.toBeInstanceOf(ReauthenticationRequired);
  });

  test("a token response missing the tokens is a parse error, not a silent empty session", async () => {
    const { b2c } = stub(() => new Response(JSON.stringify({ access_token: "AT" }), { headers: { "content-type": "application/json" } }));
    await expect(b2c.refresh(CRED)).rejects.toBeInstanceOf(ParseError);
  });
});

describe("b2c one-time sign-in", () => {
  test("bad username/password (AADB2C90225) means sign in again", async () => {
    const { b2c } = stub(() => new Response(JSON.stringify({ error: "invalid_request", error_description: "AADB2C90225: bad creds" }), { status: 400, headers: { "content-type": "application/json" } }));
    await expect(b2c.login("id", "pw")).rejects.toBeInstanceOf(ReauthenticationRequired);
  });

  test("registerBio generates a fresh device credential and keeps the secret it registered", async () => {
    const { b2c, seen } = stub(tokenOk);
    const cred = await b2c.registerBio("req-1", "id-9", "123456");
    expect(seen.url).toContain("B2C_1A_Clalit_ROPC_BIO_Register_OTP_PlainText");
    expect(seen.body?.get("username")).toBe("id-9");
    expect(seen.body?.get("password")).toBe(cred.bioSecret);
    expect(seen.body?.get("deviceId")).toBe(cred.deviceId);
    expect(cred.username).toBe("id-9");
  });

  test("a revoked device (REST credential check reports it invalid) means sign in again", async () => {
    const { b2c } = stub(() => new Response(JSON.stringify({ error: "invalid_request", error_description: "AADB2C90075: The claims exchange 'REST-CredentialsValidation' ... 'Basic credentials ... are invalid.'" }), { status: 400, headers: { "content-type": "application/json" } }));
    await expect(b2c.refresh(CRED)).rejects.toBeInstanceOf(ReauthenticationRequired);
  });
});

test("newDeviceCredential makes distinct random ids each time", () => {
  const a = newDeviceCredential("id");
  const b = newDeviceCredential("id");
  expect(a.deviceId).not.toBe(b.deviceId);
  expect(a.bioSecret).not.toBe(b.bioSecret);
  expect(a.bioSecret.length).toBeGreaterThan(20);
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
