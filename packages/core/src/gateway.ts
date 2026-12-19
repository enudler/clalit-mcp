/**
 * The Clalit app's data gateway (Azure APIM), reached with the B2C Bearer token alone.
 * Rebuilt from the decompiled app and validated live (see docs/GATEWAY-NOTES.md).
 *
 * Unlike the WebForms session the readers use today, this one is opened headlessly: a freshly
 * minted B2C token opens a short-lived server-side session, `keepalive` extends it, and data
 * calls carry the token. When the session has lapsed the gateway answers 401 "No active session
 * found" — recoverable by refreshing the token, with no CAPTCHA or SMS.
 */
import { APIM_ORIGIN } from "./constants.js";
import { GatewaySessionExpired, ParseError, ReauthenticationRequired, UpstreamError } from "./errors.js";
import { readText, type ClalitTransport } from "./transport.js";

/** The gateway envelope's response header. `statusCode` 0 is success; non-zero is a handled condition. */
export interface GatewayResponseHeader {
  requestId: string;
  statusCode: number;
  statusDesc: string;
  fromCache: boolean;
}

export interface GatewayResult<T> {
  header: GatewayResponseHeader;
  body: T;
}

/** One member in the `familydata` roster. snake/camel as the gateway sends it; values stay Hebrew. */
export interface GatewayFamilyMember {
  isParent: boolean;
  clientId: string;
  firstName: string;
  lastName: string;
  birthDate: string;
  age: number;
  sex: number;
  active: boolean;
  clinicCode: number;
  doctorProfessionDesc: string;
  cityName: string;
}

export interface GatewayFamily {
  loginClientId: string;
  family: GatewayFamilyMember[];
}

export class ClalitGateway {
  #token: string;

  constructor(
    private readonly transport: ClalitTransport,
    token: string,
  ) {
    this.#token = token;
  }

  /** Point later calls at a freshly refreshed token (after a reopen). */
  setToken(token: string): void {
    this.#token = token;
  }

  /** POST one gateway endpoint with the standard envelope; returns the unwrapped response body. */
  async call<T>(path: string, body: Record<string, unknown> = {}): Promise<GatewayResult<T>> {
    const envelope = {
      messageRequestHeader: { requestId: "v1", requestDateTime: new Date().toISOString() },
      messageRequestBody: body,
    };
    let res: Response;
    try {
      res = await this.transport.request(`${APIM_ORIGIN}/${path}`, {
        gateway: true,
        method: "POST",
        headers: {
          authorization: `Bearer ${this.#token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(envelope),
      });
    } catch (err) {
      // The transport reads a 401/403 as the WebForms session's; for the gateway it means the
      // server-side session lapsed, which a token refresh reopens headlessly.
      if (err instanceof ReauthenticationRequired) throw new GatewaySessionExpired(err.status);
      throw err;
    }
    const raw = await readText(res);
    if (!res.ok) throw new UpstreamError("UPSTREAM_ERROR", res.status);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ParseError("GATEWAY_NOT_JSON", "The app gateway did not answer in JSON.");
    }
    const env = parsed as { messageResponseHeader?: GatewayResponseHeader; messageResponseBody?: T };
    if (!env.messageResponseHeader) {
      throw new ParseError("GATEWAY_SHAPE", "The app gateway answered in an unexpected shape.");
    }
    return { header: env.messageResponseHeader, body: (env.messageResponseBody ?? {}) as T };
  }

  /** Extend the open session. Returns `operationSuccess`. */
  keepalive(): Promise<GatewayResult<{ operationSuccess?: boolean }>> {
    return this.call("oauth/login/keepalive");
  }

  /** The family roster, with the signed-in person as `loginClientId`. */
  family(): Promise<GatewayResult<GatewayFamily>> {
    return this.call<GatewayFamily>("familydata");
  }
}
