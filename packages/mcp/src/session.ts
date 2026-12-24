/**
 * The signed-in side of the stdio server: one live Clalit session kept alive
 * in this process, and a small sign-in page that starts it.
 *
 * Settings (environment):
 *   CLALIT_CONFIG_DIR  where the session is saved (default ~/.config/clalit-mcp)
 *   CLALIT_LOGIN_HOST  address the sign-in page listens on (default 127.0.0.1)
 *   CLALIT_LOGIN_PORT  its port (default 8765; a free port if that one is taken)
 *   CLALIT_LOGIN_URL   the link handed out, when the page is reached through a
 *                      reverse proxy (default http://localhost:<port>/); when
 *                      set, the page starts with the server instead of on the
 *                      first sign-in request (over HTTP it always does)
 *
 * The ID, CAPTCHA and SMS code are typed on that page only. The model is only
 * ever given its link.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ReauthenticationRequired, establishSession, type ClalitSession } from "@clalit/core";
import { isLoopbackHost } from "@clalit/cli/http-login";
import { warmPortalCookiesViaPlaywright } from "@clalit/cli/playwright-cookies";
import { redirectSeeOther } from "@clalit/cli/page";
import { clearSession, loadB2C, loadSession, saveSession, sessionPath } from "@clalit/cli/store";
import { SessionKeeper, SignInRequired, type KeeperStatus } from "./keeper.js";
import { LoginPage } from "./login-page.js";
import { CodeExpired, PermanentSignIn } from "./permanent.js";
import { GatewaySession } from "./gateway-session.js";
import type { ClalitGateway } from "@clalit/core";
import {
  DEFAULT_SESSION_LENGTH,
  PAGE_HEADERS,
  SESSION_LENGTHS,
  messagePage,
  permanentCodePage,
  permanentPage,
  signInPage,
  statusPage,
} from "./pages.js";

const log = (line: string): void => console.error(`[clalit-mcp] ${line}`);

/** How often the permanent sign-in token is looked at. */
const B2C_CHECK_MS = 30 * 60_000;

// ponytail: the browser warm runs inside the keeper's queue, so tool calls wait on it. Past the cap the
// session opens unwarmed (appointments and keep-alive walled until the next heal); add a backoff if a
// portal that keeps refusing the token makes every tool call launch the browser.
const WARM_CAP_MS = 20_000;
const warmCapped = () =>
  Promise.race([warmPortalCookiesViaPlaywright(), new Promise<undefined>((resolve) => setTimeout(resolve, WARM_CAP_MS, undefined).unref())]);

export interface SessionStatus extends KeeperStatus {
  /** Where the user signs in, once the sign-in page is up. */
  signInUrl?: string;
}

export class SessionManager {
  readonly keeper = new SessionKeeper({
    store: { load: loadSession, save: saveSession, clear: clearSession },
    loadEndsAt,
    reestablish: (previous) => this.#reestablish(previous),
  });
  readonly #csrf = randomBytes(16).toString("hex");
  readonly #host = process.env.CLALIT_LOGIN_HOST || "127.0.0.1";
  readonly #port = Number(process.env.CLALIT_LOGIN_PORT || 8765);
  readonly #fixedUrl = process.env.CLALIT_LOGIN_URL || undefined;
  #server: Promise<string> | undefined;
  #http: Server | undefined;
  readonly #permanent = new PermanentSignIn();
  readonly #gateway = new GatewaySession({ freshToken: () => this.#permanent.freshToken() });
  #b2cTimer: ReturnType<typeof setInterval> | undefined;
  #pickedLength: string | undefined;
  #reconnecting: Promise<boolean> | undefined;
  readonly #login = new LoginPage({
    log,
    onSignedIn: async () => {
      const length = (await this.#permanent.registered()) ? "max" : (this.#pickedLength ?? DEFAULT_SESSION_LENGTH);
      this.#pickedLength = undefined;
      await this.#keepFor(SESSION_LENGTHS[length]![1]);
      await this.keeper.reload();
    },
  });

  /** Picks up a saved session and starts the keep-alive loop. */
  async start(): Promise<void> {
    await this.keeper.start();
    // Its own timer, not the keep-alive's: a slow Clalit B2C call must not hold up tool calls.
    const refresh = () => void this.#permanent.refresh().catch((err: unknown) => log(`permanent sign-in refresh failed: ${err instanceof Error ? err.message : String(err)}`));
    refresh();
    this.#b2cTimer = setInterval(refresh, B2C_CHECK_MS).unref();
    // Behind a reverse proxy the page is opened directly, so it is up from the start.
    if (this.#fixedUrl) await this.signInUrl();
  }

  stop(): void {
    this.keeper.stop();
    this.#gateway.stop();
    clearInterval(this.#b2cTimer);
    void this.#server?.then(() => this.#http?.close());
  }

  /** Runs fn with the headless app gateway, opening and keeping its session. Throws when no device is set up. */
  useGateway<T>(fn: (gateway: ClalitGateway) => Promise<T>): Promise<T> {
    return this.#gateway.use(fn);
  }

  /** True when a trusted device is set up, so sign-out leaves reads able to reconnect on their own. */
  hasDevice(): Promise<boolean> {
    return this.#permanent.registered().then(Boolean);
  }

  /**
   * A fresh WebForms session from the trusted device (B2C token → `id_token` → portal cookies), or
   * undefined when there is no device or the portal/token refuses — the caller then asks for sign-in.
   */
  async #reestablish(previous?: ClalitSession): Promise<ClalitSession | undefined> {
    try {
      return await establishSession(await this.#permanent.freshToken(), previous, warmCapped);
    } catch (err) {
      if (err instanceof ReauthenticationRequired) return undefined;
      log(`headless session re-establish failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** Starts the sign-in page if it is not up yet and returns its link. */
  signInUrl(): Promise<string> {
    this.#server ??= this.#listen().catch((err: unknown) => {
      this.#server = undefined;
      throw err;
    });
    return this.#server;
  }

  async status(): Promise<SessionStatus> {
    const status = this.keeper.status();
    if (status.state === "signed_in") return status;
    return { ...status, signInUrl: await this.signInUrl() };
  }

  async signOut(): Promise<void> {
    await this.keeper.signOut();
    await unlink(limitPath()).catch(() => undefined);
    this.#permanent.cancel();
    // Drop the headless gateway too: stop its keepalive and its in-memory token. A kept trusted device
    // can reopen it on the next deliberate read, as "sign out keeps the trusted device" intends.
    this.#gateway.reset();
  }

  /** The signed-in client, or an error that carries the sign-in link. */
  async client() {
    try {
      return await this.keeper.use(async (client) => client);
    } catch (err) {
      if (err instanceof SignInRequired) {
        const url = await this.signInUrl();
        throw new SignInRequired(
          `Not signed in to Clalit (the session ended, or nobody has signed in yet). ` +
            `Ask the user to open ${url} and sign in there, then try again. ` +
            `Never ask the user for the ID, passwords or codes in the chat.`,
        );
      }
      throw err;
    }
  }

  async #listen(): Promise<string> {
    const server = createServer((req, res) => {
      this.#handle(req, res).catch((err: unknown) => {
        log(`sign-in front failed: ${err instanceof Error ? err.message : String(err)}`);
        if (!res.headersSent) page(res, 500, messagePage("Something went wrong", "Reload the page and try again."));
        else res.end();
      });
    });
    const bind = (port: number) =>
      new Promise<number>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, this.#host, () => {
          server.off("error", reject);
          const address = server.address();
          resolve(typeof address === "object" && address ? address.port : port);
        });
      });
    let port: number;
    try {
      port = await bind(this.#port);
    } catch (err) {
      // Another client's copy of this server holds the port: any free one will do locally.
      if ((err as { code?: string }).code !== "EADDRINUSE" || this.#fixedUrl) throw err;
      port = await bind(0);
    }
    server.unref();
    this.#http = server;
    const url = this.#fixedUrl ?? `http://localhost:${port}/`;
    log(`sign-in page on ${this.#host}:${port}, linked as ${url}`);
    return url;
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    // For health checks: says only that the process answers. Ahead of the host check and the sign-in
    // proxy so it answers in every state; the body is constant, so any host may read it.
    if (path === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (!hostAllowed(req.headers.host, this.#fixedUrl)) {
      page(res, 421, messagePage("Wrong address", "Open the sign-in link exactly as it was given."));
      return;
    }
    if (req.method === "POST" && FRONT_POSTS.has(path)) {
      const form = new URLSearchParams(await readBody(req));
      if (form.get("csrf") !== this.#csrf) {
        page(res, 400, messagePage("Form expired", "Reload the page and try again."));
        return;
      }
      await this.#post(path, form, res);
      return;
    }
    // While a sign-in runs, every other request is its page, until the session it made is loaded.
    if (this.#login.running && this.keeper.status().state !== "signed_in") {
      try {
        await this.#login.proxy(req, res);
      } catch (err) {
        if (!res.headersSent) page(res, 502, messagePage("Sign-in page unavailable", err instanceof Error ? err.message : String(err)));
      }
      return;
    }
    if (req.method !== "GET" || (path !== "/" && path !== "/permanent")) {
      res.writeHead(404).end();
      return;
    }
    const status = this.keeper.status();
    const signedIn = status.state === "signed_in";
    const trusted = await this.#permanent.registered();
    if (path === "/permanent") {
      if (trusted) redirectSeeOther(res, "./");
      else page(res, 200, this.#permanent.awaitingCode ? permanentCodePage(this.#csrf) : permanentPage(this.#csrf));
      return;
    }
    page(res, 200, signedIn ? statusPage(status, this.#csrf, trusted?.registeredAt) : signInPage(status, this.#csrf, trusted?.registeredAt));
  }

  async #post(path: string, form: URLSearchParams, res: ServerResponse): Promise<void> {
    if (path === "/sign-out") {
      await this.signOut();
    } else if (path === "/sign-in") {
      const key = form.get("length");
      if (key !== null && !Object.hasOwn(SESSION_LENGTHS, key)) {
        page(res, 400, messagePage("Unknown length", "Reload the page and pick one of the lengths offered."));
        return;
      }
      // From a stale page: a sign-in started while signed in could never be reached.
      if (this.keeper.status().state !== "signed_in" && !this.#login.running && !(await this.#reconnect())) {
        this.#pickedLength = key ?? undefined;
        this.#startWebsiteSignIn();
      }
    } else if (path === "/forget") {
      await this.#permanent.forget();
      this.#gateway.reset();
    } else if (path === "/keep") {
      const key = form.get("length") ?? "";
      const length = Object.hasOwn(SESSION_LENGTHS, key) ? SESSION_LENGTHS[key] : undefined;
      if (!length) {
        page(res, 400, messagePage("Unknown length", "Reload the page and pick one of the lengths offered."));
        return;
      }
      await this.#permanent.forget();
      // The device is gone, so the headless gateway must stop: drop its session, token and keepalive.
      this.#gateway.reset();
      await this.#keepFor(length[1]);
    } else if (path === "/permanent") {
      await this.#permanentStep(form, res);
      return;
    }
    redirectSeeOther(res, "./");
  }

  /** Permanent sign-in setup. When nobody is signed in, the new device then signs in to the website itself. */
  async #permanentStep(form: URLSearchParams, res: ServerResponse): Promise<void> {
    const step = form.get("step");
    if (step === "cancel") {
      this.#permanent.cancel();
      redirectSeeOther(res, "permanent");
      return;
    }
    if (step === "send") {
      const username = form.get("username")?.trim() ?? "";
      const id = form.get("id")?.trim() ?? "";
      const password = form.get("password") ?? "";
      if (!username || !password || !/^\d{5,9}$/.test(id)) {
        page(res, 400, permanentPage(this.#csrf, "Fill in the app username, the password and the ID number (digits only).", { username, id }));
        return;
      }
      try {
        await this.#permanent.sendCode(id, username, password);
        redirectSeeOther(res, "permanent");
      } catch (err) {
        log(`permanent sign-in: sending the code failed (${err instanceof Error ? err.constructor.name : "error"})`);
        const message =
          err instanceof ReauthenticationRequired
            ? "Clalit didn't accept these details. Check the app username, the password and the ID number."
            : "Clalit couldn't send the code right now. Try again in a minute.";
        page(res, 200, permanentPage(this.#csrf, message, { username, id }));
      }
      return;
    }
    if (step === "confirm") {
      let id: string;
      try {
        id = await this.#permanent.confirm(form.get("code")?.trim() ?? "");
      } catch (err) {
        log(`permanent sign-in: confirming failed (${err instanceof Error ? err.constructor.name : "error"})`);
        if (err instanceof CodeExpired) {
          // A double submit: the first one registered, so this one finds no code left.
          if (await this.#permanent.registered()) redirectSeeOther(res, "./");
          else page(res, 200, permanentPage(this.#csrf, "The code expired. Send a new one."));
        } else if (this.#permanent.awaitingCode) {
          page(res, 200, permanentCodePage(this.#csrf, "Clalit didn't accept that code. Check it and try again."));
        } else {
          page(res, 200, permanentPage(this.#csrf, "The code was accepted, but registering this computer failed. Start again."));
        }
        return;
      }
      log("permanent sign-in: this computer is registered");
      // Read again: a website sign-in may have finished while Clalit checked the code.
      if (this.keeper.status().state === "signed_in") await this.#keepFor(SESSION_LENGTHS.max![1]);
      else if (!(await this.#reconnect())) this.#startWebsiteSignIn(id);
      redirectSeeOther(res, "./");
      return;
    }
    redirectSeeOther(res, "./");
  }

  /** Signs in to the website from the trusted device, with no CAPTCHA or SMS. False when there is none or Clalit refuses it. */
  #reconnect(): Promise<boolean> {
    this.#reconnecting ??= this.#tryReconnect().finally(() => {
      this.#reconnecting = undefined;
    });
    return this.#reconnecting;
  }

  async #tryReconnect(): Promise<boolean> {
    if (!(await this.#permanent.registered())) return false;
    // First: the keeper won't reopen a session past an end time an earlier temporary sign-in left.
    await this.#keepFor(SESSION_LENGTHS.max![1]);
    if (await this.keeper.reestablishNow()) return true;
    // Not left at max for whatever signs in next (the CLI writes no end time of its own).
    await unlink(limitPath()).catch(() => undefined);
    this.keeper.setEndsAt(undefined);
    return false;
  }

  /** Re-checked after a reconnect attempt: a tool call's own reconnect may have signed in meanwhile. */
  #startWebsiteSignIn(id?: string): void {
    if (this.keeper.status().state !== "signed_in" && !this.#login.running) this.#login.start(id);
  }

  async #keepFor(ms: number): Promise<void> {
    const endsAt = Date.now() + ms;
    await saveEndsAt(endsAt);
    this.keeper.setEndsAt(endsAt);
  }
}

const FRONT_POSTS = new Set(["/sign-in", "/sign-out", "/forget", "/keep", "/permanent"]);

/** Only the hosts the link names: a page another site rebinds to 127.0.0.1 gets nothing. */
export function hostAllowed(hostHeader: string | undefined, fixedUrl: string | undefined): boolean {
  // Behind a reverse proxy the page may listen on every interface, where a loopback name proves nothing.
  if (fixedUrl) return (hostHeader ?? "").toLowerCase() === new URL(fixedUrl).host.toLowerCase();
  return isLoopbackHost(hostHeader);
}

function page(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, PAGE_HEADERS).end(html);
}

async function readBody(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) {
    body += String(chunk);
    if (body.length > 16 * 1024) throw new Error("form too large");
  }
  return body;
}

// When the current sign-in ends, as chosen on the page; kept beside the
// session so a restart keeps it. A session with none (signed in from the CLI)
// gets the default length from its sign-in time.
function limitPath(): string {
  return join(dirname(sessionPath()), "session-limit.json");
}

async function loadEndsAt(): Promise<number | undefined> {
  const saved = await readFile(limitPath(), "utf8").then(
    (text) => (JSON.parse(text) as { endsAt?: number }).endsAt,
    () => undefined,
  );
  if (typeof saved === "number") return saved;
  const session = await loadSession();
  if (!session) return undefined;
  // A session from the CLI: a trusted device keeps it as long as Clalit allows, as the page does.
  const length = (await loadB2C()) ? "max" : DEFAULT_SESSION_LENGTH;
  return Date.parse(session.authenticatedAt) + SESSION_LENGTHS[length]![1];
}

async function saveEndsAt(endsAt: number): Promise<void> {
  const path = limitPath();
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify({ endsAt }), { mode: 0o600 });
  await rename(tmp, path);
}
