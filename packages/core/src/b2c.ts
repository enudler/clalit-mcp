/**
 * The mobile app's "always on" sign-in (CLALIT_B2C), reverse-engineered from the
 * official Android app. Azure AD B2C custom ROPC policies mint the tokens; an
 * Azure APIM JSON gateway serves the data with a Bearer token. Unlike the
 * WebForms cookie session the rest of this package scrapes, B2C issues a refresh
 * token (offline_access) and a device-bound "BIO" credential, so after one SMS
 * sign-in a server refreshes headlessly for weeks with no CAPTCHA and no OTP.
 *
 * Confirmed live (2026-12-17, no-credential 400 probes): the client_id, the
 * scope (`openid <client_id> offline_access`), that the login policy runs a
 * REST credential check (so a password is required), and that the BIO policy
 * takes `password` (the stored secret) + `deviceId`. The multi-step wiring of
 * the one-time sign-in (how requestId flows login → OTP → verify → register)
 * could not be confirmed without the owner's real credentials and SMS; those
 * steps are built from the decompiled field names and marked `ponytail:` where
 * the exact shape still needs a live run to pin.
 *
 * Secrets (the ID, the password, the OTP, the BIO secret, the deviceId, the
 * tokens) are never logged and never returned in an error message.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { B2C_CLIENT_ID, B2C_POLICIES, APIM_ORIGIN, b2cScope, b2cTokenUrl } from "./constants.js";
import { AuthenticationError, ParseError, ReauthenticationRequired, UpstreamError } from "./errors.js";
import type { ClalitTransport } from "./transport.js";
import { readText } from "./transport.js";

/**
 * What a server stores to refresh forever: the device-bound BIO credential and the last refresh token.
 * `username` (the Israeli ID) is personal data the BIO policy requires on every refresh; it lives only
 * in the 0600 config file alongside the secret, never in logs or the repo.
 */
export interface B2CCredential {
  version: 1;
  /** The Israeli ID the device is registered to; sent as `username` on every BIO refresh. */
  username: string;
  deviceId: string;
  /** Client-generated secret registered with the BIO policy; the "password" the BIO refresh sends. */
  bioSecret: string;
  /** B2C rolling refresh token from the last token response. */
  refreshToken?: string;
  registeredAt?: string;
}

export interface B2CTokens {
  accessToken: string;
  refreshToken: string;
  /** Epoch ms when the access token expires. */
  expiresAt: number;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

/** A fresh device identity for a new "always on" registration: both ids are plain strings B2C stores. */
export function newDeviceCredential(username: string): Pick<B2CCredential, "version" | "username" | "deviceId" | "bioSecret"> {
  return { version: 1, username, deviceId: randomUUID(), bioSecret: randomBytes(32).toString("base64url") };
}

function tokensFrom(body: TokenResponse, now: number): B2CTokens {
  if (!body.access_token || !body.refresh_token || typeof body.expires_in !== "number") {
    throw new ParseError("B2C_NO_TOKENS", "B2C did not return the access/refresh tokens in its usual shape.");
  }
  return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresAt: now + body.expires_in * 1000 };
}

export class ClalitB2C {
  constructor(
    private readonly transport: ClalitTransport,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Headless "always on" refresh: trades the device BIO credential for fresh tokens, no OTP.
   * The returned refresh token replaces the one in the credential (B2C rolls them). An expired or
   * revoked credential comes back as `invalid_grant` → ReauthenticationRequired (sign in again).
   */
  async refresh(cred: B2CCredential): Promise<{ tokens: B2CTokens; credential: B2CCredential }> {
    const body = await this.#token(B2C_POLICIES.bio, {
      grant_type: "password",
      username: cred.username,
      password: cred.bioSecret,
      deviceId: cred.deviceId,
    });
    const tokens = tokensFrom(body, this.now());
    return { tokens, credential: { ...cred, refreshToken: tokens.refreshToken } };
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
  // ponytail: built from the decompiled field names; the exact request/response wiring of these
  // four steps needs one live run with the owner's credentials to confirm and adjust. The hot path
  // above (refresh/apiGet) and every constant are confirmed; these are the best-effort scaffold.

  /** Step 1: Israeli ID + password → a requestId the OTP steps carry. */
  async login(id: string, password: string): Promise<{ requestId: string }> {
    const body = await this.#token(B2C_POLICIES.login, { grant_type: "password", username: id, password });
    const requestId = (body as Record<string, unknown>).requestId;
    if (typeof requestId !== "string" || !requestId) {
      throw new AuthenticationError("B2C_NO_REQUEST_ID", undefined, "B2C login did not return a requestId.");
    }
    return { requestId };
  }

  /** Step 2: ask B2C to send the SMS code. */
  async sendOtp(requestId: string, resend = false): Promise<void> {
    await this.#token(resend ? B2C_POLICIES.otpResend : B2C_POLICIES.otp, { grant_type: "password", requestId });
  }

  /** Step 3: verify the SMS code → first tokens. */
  async verifyOtp(requestId: string, otp: string): Promise<B2CTokens> {
    const body = await this.#token(B2C_POLICIES.otpVerify, { grant_type: "password", requestId, otp });
    return tokensFrom(body, this.now());
  }

  /**
   * Step 4: generate a device BIO credential and register it, so later runs refresh headlessly.
   * Registration may itself require an OTP (bioRegisterOtp policy); pass one when B2C asks.
   */
  async registerBio(requestId: string, username: string, otp?: string): Promise<B2CCredential> {
    const cred = newDeviceCredential(username);
    await this.#token(otp ? B2C_POLICIES.bioRegisterOtp : B2C_POLICIES.bioRegister, {
      grant_type: "password",
      username,
      requestId,
      deviceId: cred.deviceId,
      password: cred.bioSecret,
      ...(otp ? { otp } : {}),
    });
    return { ...cred, registeredAt: new Date(this.now()).toISOString() };
  }

  async #token(policy: string, fields: Record<string, string>): Promise<TokenResponse> {
    const form = new URLSearchParams({ client_id: B2C_CLIENT_ID, scope: b2cScope(), ...fields });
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
    // Credentials rejected → sign in again: invalid_grant (refresh-token path), AADB2C90225 (bad
    // username/password), or the REST credential check reporting the device secret invalid (what a
    // revoked/expired BIO credential returns, wrapped in AADB2C90075).
    const code = body.error ?? "b2c_error";
    const desc = body.error_description ?? "";
    const aad = /AADB2C\d+/.exec(desc)?.[0];
    const credsRejected = /REST-CredentialsValidation/.test(desc) && /invalid/i.test(desc);
    if (code === "invalid_grant" || aad === "AADB2C90225" || credsRejected) {
      throw new ReauthenticationRequired(res.status);
    }
    throw new AuthenticationError("B2C_SIGN_IN_FAILED", res.status, `B2C refused the request (${aad ?? code}).`);
  }
}
