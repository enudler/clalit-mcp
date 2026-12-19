/**
 * Keeps one app-gateway session usable for as long as the trusted device lasts.
 *
 * Unlike the WebForms keeper, this session is headless: opening it is a B2C token refresh (a stale token
 * gets "No active session found"), so there is no CAPTCHA or SMS. The gateway holds a short-lived
 * server-side session that `keepalive` extends; when it lapses anyway, the next use reopens it once.
 * All token work goes through `freshToken` (PermanentSignIn), the single owner of b2c.json.
 */
import { ClalitGateway, ClalitTransport, GatewaySessionExpired, ReauthenticationRequired } from "@clalit/core";
import { SignInRequired } from "./keeper.js";

export interface GatewaySessionDeps {
  /** Mints a fresh token (and reopens the session). Throws ReauthenticationRequired when no device is set up. */
  freshToken: () => Promise<string>;
  makeGateway?: (token: string) => ClalitGateway;
  /** Between keepalive pings. The gateway TTL is unmeasured; stay well inside the WebForms ~10 min. */
  keepAliveMs?: number;
  log?: (line: string) => void;
}

export const DEFAULT_GATEWAY_KEEP_ALIVE_MS = 4 * 60_000;

export class GatewaySession {
  readonly #freshToken: () => Promise<string>;
  readonly #makeGateway: (token: string) => ClalitGateway;
  readonly #keepAliveMs: number;
  readonly #log: (line: string) => void;
  #gateway: ClalitGateway | undefined;
  #open = false;
  #opening: Promise<void> | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  /** Bumped on every open, so a call that 401s on an old session does not close one reopened since. */
  #generation = 0;

  constructor(deps: GatewaySessionDeps) {
    this.#freshToken = deps.freshToken;
    this.#makeGateway = deps.makeGateway ?? ((token) => new ClalitGateway(new ClalitTransport(), token));
    this.#keepAliveMs = deps.keepAliveMs ?? DEFAULT_GATEWAY_KEEP_ALIVE_MS;
    this.#log = deps.log ?? ((line) => console.error(`[gateway] ${line}`));
  }

  /**
   * Runs fn with a live gateway. Opens the session if needed, and if it lapsed mid-call ("No active
   * session") reopens once and retries. Throws SignInRequired when no trusted device is set up — the
   * caller can then fall back to the WebForms session.
   */
  async use<T>(fn: (gateway: ClalitGateway) => Promise<T>): Promise<T> {
    await this.#ensureOpen();
    const generation = this.#generation;
    try {
      return await fn(this.#gateway!);
    } catch (err) {
      if (err instanceof GatewaySessionExpired) {
        // Only drop the session this call actually used; another call may have reopened it since.
        if (this.#generation === generation) this.#open = false;
        await this.#ensureOpen();
        return await fn(this.#gateway!);
      }
      throw err;
    }
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** Drops the open session, its in-memory token and the keepalive timer. Used on sign-out and forget. */
  reset(): void {
    this.stop();
    this.#open = false;
    this.#gateway = undefined;
    this.#generation++;
  }

  async #ensureOpen(): Promise<void> {
    if (this.#open && this.#gateway) return;
    // Concurrent tool calls share one open, so a burst mints one token, not several.
    this.#opening ??= this.#openSession().finally(() => {
      this.#opening = undefined;
    });
    await this.#opening;
  }

  async #openSession(): Promise<void> {
    let token: string;
    try {
      token = await this.#freshToken();
    } catch (err) {
      if (err instanceof ReauthenticationRequired) {
        throw new SignInRequired("No trusted device for the app gateway; set up permanent sign-in.");
      }
      throw err;
    }
    if (this.#gateway) this.#gateway.setToken(token);
    else this.#gateway = this.#makeGateway(token);
    this.#open = true;
    this.#generation++;
    if (!this.#timer) {
      this.#timer = setInterval(() => void this.#keepAlive(), this.#keepAliveMs);
      this.#timer.unref?.();
    }
  }

  async #keepAlive(): Promise<void> {
    if (!this.#open || !this.#gateway) return;
    try {
      await this.#gateway.keepalive();
    } catch (err) {
      // A lapsed session or a hiccup: drop it so the next use reopens. Never throw from the timer.
      this.#open = false;
      this.#log(`keepalive failed, will reopen on next use: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
