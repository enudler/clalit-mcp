/**
 * The mobile app's "always on" sign-in (CLALIT_B2C), rebuilt faithfully from the decompiled
 * Android app's own token-request builders (Hermes disassembly). Azure AD B2C custom ROPC
 * policies mint the tokens; an Azure APIM JSON gateway serves the data with a Bearer token.
 *
 * The app does NOT use a client-generated secret or a refresh token. The BIO flow registers a
 * device (its device id + the server-issued register id) and then re-authenticates on every
 * refresh with those device fields — `grant_type=password` with dummy `username`/`password`
 * fillers, the real credential being the device tuple. So "always on" = store the device
 * credential once (after one SMS sign-in) and replay the BIO refresh headlessly.
 *
 * Request shapes confirmed from the disassembly (key sets + value sources) and, for the login
 * step, live: adding `clalit_user_id` + `clalit_glassbox_id` with `client_id == scope == <guid>`
 * turns B2C's REST credential step from a null-ref crash into a normal credential check. The OTP
 * and BIO steps' key sets are faithful; a few runtime scalars the app computes on-device
 * (`clalit_message_type`, `clalit_os_type`, `clalit_bio_type`, `clalit_device_info`) can't be read
 * off the disassembly and are env-tunable best guesses — the owner's one live run pins them.
 *
 * Secrets (ID, password, OTP, device credential, tokens) are never logged or returned in errors.
 */
import { randomUUID } from "node:crypto";
import { B2C_CLIENT_ID, B2C_POLICIES, APIM_ORIGIN, b2cScope, b2cTokenUrl } from "./constants.js";
import { AuthenticationError, ParseError, ReauthenticationRequired, UpstreamError } from "./errors.js";
import type { ClalitTransport } from "./transport.js";
import { readText } from "./transport.js";

/** On-device scalars the app computes at runtime; not in the disassembly. Env-tunable, pinned by one live run. */
const OS_TYPE = process.env.CLALIT_B2C_OS_TYPE ?? "2"; // Platform code (iOS/Android); app sends String(osType).
const MESSAGE_TYPE = process.env.CLALIT_B2C_MESSAGE_TYPE ?? "1"; // SMS channel.
const BIO_TYPE = process.env.CLALIT_B2C_BIO_TYPE ?? "2"; // Biometric kind (FaceID/Fingerprint).
const DEVICE_INFO = process.env.CLALIT_B2C_DEVICE_INFO ?? "clalit-mcp"; // `deviceInfoForBio`: a free device label.

/**
 * The persisted "always on" device credential. No client secret: the credential is the device id
 * plus the register id B2C issues at registration, replayed with the rolling access token.
 * `username` (Israeli ID) is personal data — lives only in the 0600 config file, never in the repo.
 */
export interface B2CCredential {
  version: 1;
  username: string;
  /** `clalit_glassbox_id`: a per-install analytics guid the app always sends; any uuid. */
  glassboxId: string;
  /** `clalit_device_id`: the device's unique id (uuid for a server). */
  deviceId: string;
  /** `clalit_device_info`: the device label the registration was made with. */
  deviceInfo: string;
  /** `clalit_bio_type`: the biometric kind the registration was made with. */
  bioType: string;
  /** `clalit_register_id`: issued by B2C at BIO registration. */
  registerId?: string;
  /** The last access token; rolls on each refresh. */
  accessToken?: string;
  registeredAt?: string;
}

/** Carried between the one-time sign-in steps (login → OTP → verify → register). Not persisted. */
export interface B2CSession {
  accessToken: string;
  /** `clalit_session_id`: the `sub` claim of the access token. */
  sub: string;
  /** `clalit_user_identifier`: returned by the send-OTP step. */
  userIdentifier?: string;
}

export interface B2CTokens {
  accessToken: string;
  /** Epoch ms when the access token expires. */
  expiresAt: number;
}

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  clalit_register_id?: string;
  clalit_user_identifier?: string;
  error?: string;
  error_description?: string;
}

/** A fresh device identity for a new "always on" registration. */
export function newDeviceCredential(username: string): B2CCredential {
  return { version: 1, username, glassboxId: randomUUID(), deviceId: randomUUID(), deviceInfo: DEVICE_INFO, bioType: BIO_TYPE };
}

/** The `sub` claim from a B2C access token (JWT), used as `clalit_session_id`. */
function subOf(accessToken: string): string {
  try {
    const payload = JSON.parse(Buffer.from(accessToken.split(".")[1] ?? "", "base64url").toString("utf8")) as { sub?: string };
    return payload.sub ?? "";
  } catch {
    return "";
  }
}

function sessionFrom(body: TokenResponse): B2CSession {
  if (!body.access_token) throw new ParseError("B2C_NO_TOKEN", "B2C did not return an access token.");
  return { accessToken: body.access_token, sub: subOf(body.access_token), ...(body.clalit_user_identifier ? { userIdentifier: body.clalit_user_identifier } : {}) };
}

export class ClalitB2C {
  constructor(
    private readonly transport: ClalitTransport,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Headless "always on" refresh (BIO policy): replays the device credential, no OTP. The app sends
   * dummy `username`/`password` fillers; the real credential is the device tuple + rolling access token.
   * A revoked/expired device fails the REST credential check → ReauthenticationRequired (sign in again).
   */
  async refresh(cred: B2CCredential): Promise<{ tokens: B2CTokens; credential: B2CCredential }> {
    if (!cred.registerId || !cred.accessToken) {
      throw new AuthenticationError("B2C_NOT_REGISTERED", undefined, "No registered B2C device; run the one-time sign-in first.");
    }
    const body = await this.#token(B2C_POLICIES.bio, cred.glassboxId, {
      username: "postVerifyBio",
      password: "postVerifyBio",
      grant_type: "password",
      clalit_register_id: cred.registerId,
      clalit_bio_type: cred.bioType,
      clalit_device_id: cred.deviceId,
      clalit_device_info: cred.deviceInfo,
      access_token: cred.accessToken,
    });
    if (!body.access_token || typeof body.expires_in !== "number") {
      throw new ParseError("B2C_NO_TOKEN", "The BIO refresh did not return an access token.");
    }
    return {
      tokens: { accessToken: body.access_token, expiresAt: this.now() + body.expires_in * 1000 },
      credential: { ...cred, accessToken: body.access_token },
    };
  }

  /** One authenticated APIM GET, to prove the data gateway answers the Bearer token. Returns parsed JSON. */
  async apiGet<T>(accessToken: string, path: string): Promise<T> {
    const url = path.startsWith("http") ? path : `${APIM_ORIGIN}${path.startsWith("/") ? "" : "/"}${path}`;
    const res = await this.transport.request(url, {
      b2c: true,
      allowLoginHtml: true,
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
    });
    const raw = await readText(res);
    if (!res.ok) throw new UpstreamError("UPSTREAM_ERROR", res.status);
    try {
      return JSON.parse(raw) as T;
    } catch {
      throw new ParseError("B2C_NOT_JSON", "The APIM gateway did not answer in JSON.");
    }
  }

  // --- one-time sign-in (needs a human for the SMS OTP) ---

  /**
   * Step 1: the app USERNAME (not the ת.ז.) + password; the ID rides along as `clalit_user_id`.
   * The decompiled builder maps `userCode`→`username` and `userId`→`clalit_user_id` as distinct values,
   * and the owner signs into the app with a chosen username — so `username` must be that, not the ID.
   * Burns no SMS. Returns the session the next steps carry.
   */
  async login(id: string, username: string, password: string): Promise<B2CSession> {
    const glassboxId = randomUUID();
    const body = await this.#token(B2C_POLICIES.login, glassboxId, {
      clalit_user_id: id,
      username,
      password,
      grant_type: "password",
    });
    return sessionFrom(body);
  }

  /** Step 2: ask B2C to send the SMS code. `id` is the Israeli ID; the app sends dummy username/password here. */
  async sendOtp(id: string, session: B2CSession, resend = false): Promise<B2CSession> {
    const glassboxId = randomUUID();
    const body = resend
      ? await this.#token(B2C_POLICIES.otpResend, glassboxId, { clalit_session_id: session.sub, access_token: session.accessToken, username: "1", password: "1", clalit_message_type: MESSAGE_TYPE, grant_type: "password", clalit_os_type: OS_TYPE })
      : await this.#token(B2C_POLICIES.otp, glassboxId, { clalit_user_id: id, username: "1", password: "1", clalit_message_type: MESSAGE_TYPE, grant_type: "password", clalit_os_type: OS_TYPE, clalit_user_identifier: session.userIdentifier ?? "" });
    return { ...session, ...(body.clalit_user_identifier ? { userIdentifier: body.clalit_user_identifier } : {}) };
  }

  /** Step 3: verify the SMS code → a fresh session. */
  async verifyOtp(session: B2CSession, otp: string): Promise<B2CSession> {
    const glassboxId = randomUUID();
    const body = await this.#token(B2C_POLICIES.otpVerify, glassboxId, {
      clalit_session_id: session.sub,
      access_token: session.accessToken,
      clalit_verification_code: otp,
      username: "1",
      password: "1",
      grant_type: "password",
    });
    return sessionFrom(body);
  }

  /**
   * Step 4: register this device so later runs refresh headlessly. Uses the real ID + password again
   * plus the generated device fields; B2C returns a `clalit_register_id`. Returns the stored credential.
   */
  async registerBio(id: string, username: string, password: string, session: B2CSession): Promise<B2CCredential> {
    const cred = newDeviceCredential(id);
    const body = await this.#token(B2C_POLICIES.bioRegister, cred.glassboxId, {
      clalit_user_id: id,
      username,
      password,
      grant_type: "password",
      clalit_bio_type: cred.bioType,
      clalit_device_id: cred.deviceId,
      clalit_device_info: cred.deviceInfo,
      clalit_register_date: new Date(this.now()).toISOString(),
    });
    if (!body.clalit_register_id) {
      throw new AuthenticationError("B2C_NO_REGISTER_ID", undefined, "BIO registration did not return a register id.");
    }
    return { ...cred, registerId: body.clalit_register_id, accessToken: body.access_token ?? session.accessToken, registeredAt: new Date(this.now()).toISOString() };
  }

  /** POST a B2C token policy. `client_id` and `scope` are the bare resource guid; `clalit_glassbox_id` is always sent. */
  async #token(policy: string, glassboxId: string, fields: Record<string, string>): Promise<TokenResponse> {
    const form = new URLSearchParams({ client_id: B2C_CLIENT_ID, scope: b2cScope(), ...fields, clalit_glassbox_id: glassboxId });
    const res = await this.transport.request(b2cTokenUrl(policy), {
      b2c: true,
      allowLoginHtml: true,
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form.toString(),
    });
    const raw = await readText(res);
    let body: TokenResponse;
    try {
      body = JSON.parse(raw) as TokenResponse;
    } catch {
      throw new ParseError("B2C_NOT_JSON", "B2C did not answer in JSON.");
    }
    if (res.ok) return body;
    // Credentials rejected → sign in again: invalid_grant, AADB2C90225 (bad username/password), or the
    // REST credential check reporting the credentials invalid (what a revoked/expired device returns).
    const code = body.error ?? "b2c_error";
    const desc = body.error_description ?? "";
    if (process.env.CLALIT_B2C_DEBUG) console.error("[b2c debug]", policy.split("/")[0], res.status, code, desc.slice(0, 400));
    const aad = /AADB2C\d+/.exec(desc)?.[0];
    const credsRejected = /REST-CredentialsValidation/.test(desc) && /(invalid|ReturnCode)/i.test(desc);
    if (code === "invalid_grant" || aad === "AADB2C90225" || credsRejected) {
      throw new ReauthenticationRequired(res.status);
    }
    throw new AuthenticationError("B2C_SIGN_IN_FAILED", res.status, `B2C refused the request (${aad ?? code}).`);
  }
}
