/**
 * The Clalit app's sign-in (Azure AD B2C custom ROPC policies), rebuilt from the app's own token requests.
 * One SMS sign-in registers this machine as a device; the device credential then refreshes headlessly.
 * Secrets (ID, password, SMS code, tokens) are never logged or put in errors.
 */
import { randomUUID } from "node:crypto";
import { B2C_CLIENT_ID, B2C_POLICIES, b2cTokenUrl } from "./constants.js";
import { AuthenticationError, ParseError, ReauthenticationRequired } from "./errors.js";
import type { ClalitTransport } from "./transport.js";
import { readText } from "./transport.js";

// Values the app computes on the device, as they worked live. A registration is bound to them.
const OS_TYPE = "2";
const MESSAGE_TYPE = "1";
const BIO_TYPE = "2";
const DEVICE_INFO = "clalit-mcp";

/** The stored device credential (`b2c.json`). */
export interface B2CCredential {
  version: 1;
  /** `clalit_glassbox_id`: a per-install id the app sends with every request. */
  glassboxId: string;
  deviceId: string;
  /** The `sub` of the token registration returned. */
  registerId: string;
  /** Rolls on each refresh, which sends it back. */
  accessToken: string;
  registeredAt: string;
}

/** Carried from one sign-in step to the next. */
export interface B2CSession {
  accessToken: string;
  /** `clalit_session_id`: the token's `sub`. */
  sub: string;
}

interface TokenResponse {
  access_token?: string;
  error?: string;
  error_description?: string;
}

/** A B2C token's claims (custom outputs such as the register id come back here, not in the body). */
function claimsOf(token: string | undefined): Record<string, unknown> {
  try {
    return JSON.parse(Buffer.from(token?.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** When a credential's access token was issued (epoch ms); 0 when it can't be read. */
export function tokenIssuedAt(cred: B2CCredential): number {
  const iat = claimsOf(cred.accessToken).iat;
  return typeof iat === "number" ? iat * 1000 : 0;
}

function sessionFrom(body: TokenResponse): B2CSession {
  if (!body.access_token) throw new ParseError("B2C_NO_TOKEN", "B2C did not return an access token.");
  const sub = claimsOf(body.access_token).sub;
  return { accessToken: body.access_token, sub: typeof sub === "string" ? sub : "" };
}

export class ClalitB2C {
  constructor(
    private readonly transport: ClalitTransport,
    private readonly now: () => number = Date.now,
  ) {}

  /** Headless refresh with the device credential; `postVerifyBio` is the app's own dummy username/password. */
  async refresh(cred: B2CCredential): Promise<B2CCredential> {
    const body = await this.#token(B2C_POLICIES.bio, cred.glassboxId, {
      username: "postVerifyBio",
      password: "postVerifyBio",
      grant_type: "password",
      clalit_register_id: cred.registerId,
      clalit_bio_type: BIO_TYPE,
      clalit_device_id: cred.deviceId,
      clalit_device_info: DEVICE_INFO,
      access_token: cred.accessToken,
    });
    return { ...cred, accessToken: sessionFrom(body).accessToken };
  }

  /** `username` is the app username, not the ID; the ID goes as `clalit_user_id`. Sends no SMS. */
  async login(id: string, username: string, password: string): Promise<B2CSession> {
    return sessionFrom(await this.#token(B2C_POLICIES.login, randomUUID(), { clalit_user_id: id, username, password, grant_type: "password" }));
  }

  /** Sends the SMS. Verify must carry the token this returns: with the login one B2C answers OTPCodeExpired. */
  async sendOtp(id: string): Promise<B2CSession> {
    const body = await this.#token(B2C_POLICIES.otp, randomUUID(), {
      clalit_user_id: id,
      username: "1",
      password: "1",
      clalit_message_type: MESSAGE_TYPE,
      grant_type: "password",
      clalit_os_type: OS_TYPE,
      clalit_user_identifier: "",
    });
    return sessionFrom(body);
  }

  async verifyOtp(session: B2CSession, code: string): Promise<void> {
    await this.#token(B2C_POLICIES.otpVerify, randomUUID(), {
      clalit_session_id: session.sub,
      access_token: session.accessToken,
      clalit_verification_code: code,
      username: "1",
      password: "1",
      grant_type: "password",
    });
  }

  /** Registers this machine as a device, after a verified SMS code. */
  async registerBio(id: string, username: string, password: string): Promise<B2CCredential> {
    const glassboxId = randomUUID();
    const deviceId = randomUUID();
    const registeredAt = new Date(this.now()).toISOString();
    const body = await this.#token(B2C_POLICIES.bioRegister, glassboxId, {
      clalit_user_id: id,
      username,
      password,
      grant_type: "password",
      clalit_bio_type: BIO_TYPE,
      clalit_device_id: deviceId,
      clalit_device_info: DEVICE_INFO,
      clalit_register_date: registeredAt,
    });
    const registerId = claimsOf(body.access_token).sub;
    if (!body.access_token || typeof registerId !== "string" || !registerId) {
      throw new AuthenticationError("B2C_NO_REGISTER_ID", undefined, "BIO registration did not return a register id.");
    }
    return { version: 1, glassboxId, deviceId, registerId, accessToken: body.access_token, registeredAt };
  }

  /** POST one B2C policy. `client_id` and `scope` are both the bare client guid, as the app sends them. */
  async #token(policy: string, glassboxId: string, fields: Record<string, string>): Promise<TokenResponse> {
    const form = new URLSearchParams({ client_id: B2C_CLIENT_ID, scope: B2C_CLIENT_ID, ...fields, clalit_glassbox_id: glassboxId });
    const res = await this.transport.request(b2cTokenUrl(policy), {
      b2c: true,
      allowLoginHtml: true,
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form.toString(),
    });
    let body: TokenResponse;
    try {
      body = JSON.parse(await readText(res)) as TokenResponse;
    } catch {
      throw new ParseError("B2C_NOT_JSON", "B2C did not answer in JSON.");
    }
    const code = body.error ?? "b2c_error";
    const desc = body.error_description ?? "";
    // Key and claim names, and B2C's own error text: never a value that was sent or a token.
    if (process.env.CLALIT_B2C_DEBUG) {
      const ok = `${Object.keys(body).join(",")} | claims: ${Object.keys(claimsOf(body.access_token)).join(",")}`;
      console.error("[b2c debug]", policy, res.status, res.ok ? ok : `${code} ${desc.slice(0, 400)}`);
    }
    if (res.ok) return body;
    // The REST credential step reports every refusal (bad password, wrong code, revoked device) the same way;
    // only ReturnCode-1 (TechnicalError) is not about what was sent.
    const credsRejected = desc.includes("REST-CredentialsValidation") && !desc.includes("ReturnCode-1;");
    const aad = /AADB2C\d+/.exec(desc)?.[0];
    if (code === "invalid_grant" || aad === "AADB2C90225" || credsRejected) {
      throw new ReauthenticationRequired(res.status);
    }
    throw new AuthenticationError("B2C_SIGN_IN_FAILED", res.status, `B2C refused the request (${aad ?? code}).`);
  }
}
