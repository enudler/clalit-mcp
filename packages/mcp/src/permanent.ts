import { ClalitB2C, ClalitTransport, ReauthenticationRequired, tokenIssuedAt, type B2CCredential, type B2CSession } from "@clalit/core";
import { clearB2C, loadB2C, saveB2C } from "@clalit/cli/store";

/** How long a sent SMS code can be confirmed before the setup starts over. */
const CODE_TTL_MS = 10 * 60_000;
// A refreshed token lasts 24 hours, the one registration returns about 7 days; both roll at 12 hours old.
// ponytail: whether B2C refreshes from an expired token (server off for a day) is untested.
const REFRESH_AFTER_MS = 12 * 3_600_000;

/** The code step was reached with no code pending (it expired, or the setup was cancelled). */
export class CodeExpired extends Error {}

interface Pending {
  id: string;
  username: string;
  // In memory only, between the two steps: registration sends it again.
  password: string;
  session: B2CSession;
}

export interface PermanentDeps {
  b2c?: Pick<ClalitB2C, "login" | "sendOtp" | "verifyOtp" | "registerBio" | "refresh">;
  load?: () => Promise<B2CCredential | undefined>;
  save?: (cred: B2CCredential) => Promise<void>;
  clear?: () => Promise<void>;
  now?: () => number;
}

/**
 * Permanent sign-in: sets this computer up as a trusted device (app username + password + ID, then one
 * SMS code), keeps its token fresh, and forgets it. The one owner of b2c.json, whose writes run one at a
 * time, so forgetting never races a refresh. Every setup costs a real SMS and a real registration, so a
 * repeat sends no second code and a registered computer never registers again.
 */
export class PermanentSignIn {
  readonly #b2c: NonNullable<PermanentDeps["b2c"]>;
  readonly #load: () => Promise<B2CCredential | undefined>;
  readonly #save: (cred: B2CCredential) => Promise<void>;
  readonly #clear: () => Promise<void>;
  readonly #now: () => number;
  #pending: Pending | undefined;
  #sending: Promise<void> | undefined;
  /** Bumped whenever a setup ends, so neither a send under way nor an old expiry timer touches the next one. */
  #epoch = 0;
  #chain: Promise<unknown> = Promise.resolve();

  constructor(deps: PermanentDeps = {}) {
    this.#b2c = deps.b2c ?? new ClalitB2C(new ClalitTransport());
    this.#load = deps.load ?? loadB2C;
    this.#save = deps.save ?? saveB2C;
    this.#clear = deps.clear ?? clearB2C;
    this.#now = deps.now ?? Date.now;
  }

  registered(): Promise<B2CCredential | undefined> {
    return this.#load();
  }

  get awaitingCode(): boolean {
    return this.#pending !== undefined;
  }

  sendCode(id: string, username: string, password: string): Promise<void> {
    if (this.#pending) return Promise.resolve();
    const epoch = this.#epoch;
    // Queued behind a registration under way, so it finds the device and sends no second SMS.
    this.#sending ??= this.#serial(() => this.#send(epoch, id, username, password)).finally(() => {
      this.#sending = undefined;
    });
    return this.#sending;
  }

  /** Resolves to the ID it registered, for a website sign-in that may follow. A wrong code throws and keeps the setup. */
  confirm(code: string): Promise<string> {
    return this.#serial(async () => {
      const pending = this.#pending;
      const epoch = this.#epoch;
      if (!pending) throw new CodeExpired("The SMS code expired.");
      // Cancelled, timed out or turned off while Clalit checked the code: this setup is over either way.
      await this.#b2c.verifyOtp(pending.session, code).catch((err: unknown) => {
        throw epoch === this.#epoch ? err : new CodeExpired("The SMS code expired.");
      });
      if (epoch !== this.#epoch) throw new CodeExpired("The SMS code expired.");
      this.cancel();
      await this.#save(await this.#b2c.registerBio(pending.id, pending.username, pending.password));
      return pending.id;
    });
  }

  /** A device Clalit refuses (revoked, or its token expired) is dropped, so the page offers setup again. */
  refresh(): Promise<void> {
    return this.#serial(async () => {
      const cred = await this.#load();
      if (!cred || this.#now() - tokenIssuedAt(cred) < REFRESH_AFTER_MS) return;
      // Another server process may have rolled or forgotten it meanwhile: only replace what was read.
      // ponytail: if two processes refresh at once and B2C refuses the rolled-away token, the loser can clear
      // the file just before the winner saves; a cross-process file lock if that ever shows up.
      const unchanged = async () => (await this.#load())?.accessToken === cred.accessToken;
      try {
        const next = await this.#b2c.refresh(cred);
        if (await unchanged()) await this.#save(next);
      } catch (err) {
        if (err instanceof ReauthenticationRequired && (await unchanged())) await this.#clear();
        throw err;
      }
    });
  }

  /**
   * Mints a fresh token now and returns it, whatever its age. Opening or reopening the app gateway's
   * server-side session is done by the refresh itself (a stale token gets "No active session"), so the
   * gateway asks for this rather than reusing a token that may be valid yet session-less. Serialized with
   * every other b2c.json writer, and it only replaces the credential it read, like refresh().
   */
  freshToken(): Promise<string> {
    return this.#serial(async () => {
      const cred = await this.#load();
      if (!cred) throw new ReauthenticationRequired();
      const unchanged = async () => (await this.#load())?.accessToken === cred.accessToken;
      try {
        const next = await this.#b2c.refresh(cred);
        if (await unchanged()) await this.#save(next);
        return next.accessToken;
      } catch (err) {
        if (err instanceof ReauthenticationRequired && (await unchanged())) await this.#clear();
        throw err;
      }
    });
  }

  /** Deletes the device credential from this computer; the registration stays on the Clalit account. */
  forget(): Promise<void> {
    this.cancel();
    return this.#serial(() => this.#clear());
  }

  cancel(): void {
    this.#pending = undefined;
    this.#epoch++;
  }

  async #send(epoch: number, id: string, username: string, password: string): Promise<void> {
    if (await this.#load()) return;
    // Login first: a wrong password fails here, before an SMS is sent.
    await this.#b2c.login(id, username, password);
    const session = await this.#b2c.sendOtp(id);
    if (epoch !== this.#epoch) return;
    this.#pending = { id, username, password, session };
    // The password must not outlive the setup when nobody comes back to the page. The timer holds only the epoch.
    setTimeout(() => {
      if (this.#epoch === epoch) this.cancel();
    }, CODE_TTL_MS).unref();
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(fn, fn);
    this.#chain = run.catch(() => undefined);
    return run;
  }
}
