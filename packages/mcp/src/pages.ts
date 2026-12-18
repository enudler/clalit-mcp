import { israelDate } from "@clalit/core";
import { csrfField, errorBlock, escapeHtml, layout as pageLayout } from "@clalit/cli/page";
import { LENGTH_ENDED, type KeeperStatus } from "./keeper.js";

export const PAGE_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};

/** How long a sign-in lasts: value => [label, ms]. */
export const SESSION_LENGTHS: Record<string, [string, number]> = {
  "1h": ["1 hour", 3_600_000],
  "6h": ["6 hours", 6 * 3_600_000],
  "12h": ["12 hours", 12 * 3_600_000],
  "1d": ["1 day", 24 * 3_600_000],
  "2d": ["2 days", 48 * 3_600_000],
  "1w": ["1 week", 7 * 24 * 3_600_000],
  // How long the portal lets a pinged session live is not known; this lets it decide.
  max: ["As long as Clalit allows", 365 * 24 * 3_600_000],
};
export const DEFAULT_SESSION_LENGTH = process.env.CLALIT_SESSION_LENGTH || "1d";
if (!Object.hasOwn(SESSION_LENGTHS, DEFAULT_SESSION_LENGTH)) {
  throw new Error(`CLALIT_SESSION_LENGTH must be one of: ${Object.keys(SESSION_LENGTHS).join(", ")}.`);
}

// The end time under the length picker follows the checked length, without script.
const UNTIL_RULES = Object.keys(SESSION_LENGTHS)
  .map((value) => `form:has(input[value="${value}"]:checked) .u-${value}{display:inline}`)
  .join("");

const CSS = `
.signed{display:flex;align-items:center;gap:.4rem;color:var(--pine);font-weight:600;margin-bottom:.75rem}
.option{background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:1.25rem;margin:0 0 1rem}
.option.current{border:2px solid var(--pine);padding:calc(1.25rem - 1px)}
.option .head{display:flex;align-items:center;gap:.6rem;margin-bottom:.5rem}
.option .head svg{color:var(--pine);flex:none}
.option .text{color:var(--muted)}
.option .note{margin-top:-.5rem}
.tag{margin-left:auto;font-size:.8125rem;font-weight:600;color:var(--on-pine);background:var(--pine);border-radius:999px;padding:.1rem .65rem}
fieldset{border:0;padding:0;margin:0 0 .75rem;display:flex;flex-wrap:wrap;gap:.4rem}
legend{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.lengths label{position:relative;margin:0;padding:.35rem .8rem;border:1px solid var(--line);border-radius:999px;cursor:pointer;font-size:.9375rem;font-weight:400}
.lengths input{position:absolute;inset:0;opacity:0;margin:0;cursor:pointer}
.lengths label:has(input:checked){background:var(--pine);border-color:var(--pine);color:var(--on-pine)}
.lengths label:has(input:focus-visible){outline:2px solid var(--pine);outline-offset:2px}
@media (pointer:coarse){.lengths label{padding:.6rem .95rem}}
.option .until{font:600 1.375rem/1.3 ui-rounded,system-ui,sans-serif;font-variant-numeric:tabular-nums;margin-bottom:1rem}
.until span{display:none}
${UNTIL_RULES}
.back{display:inline-block;color:var(--muted);margin-bottom:1rem}
footer{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:.5rem 1rem;color:var(--muted);font-size:.875rem;margin-top:1.5rem}
footer p{margin:0}`;

const layout = (title: string, body: string) => pageLayout(title, body, { css: CSS });

const TZ = "Asia/Jerusalem";

function when(iso?: string): string {
  if (!iso) return "never";
  return new Date(iso).toLocaleString("en-GB", { timeZone: TZ, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** "11:52 today" for the same day, "Fri 19 Dec, 10:52" otherwise. */
function untilLabel(at: number, now: number): string {
  if (israelDate(at) !== israelDate(now)) return when(new Date(at).toISOString());
  return `${new Date(at).toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" })} today`;
}

const icon = (path: string, size = 22) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
const CLOCK = icon('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>');
const KEY = icon('<path d="m21 2-2 2m-7.6 7.6a5.5 5.5 0 1 1-7.8 7.8 5.5 5.5 0 0 1 7.8-7.8Zm0 0L15.5 7.5m0 0 3 3L22 7l-3-3m-3.5 3.5L19 4"/>');
const CHECK = icon('<path d="m5 12.5 4.5 4.5L19 7.5"/>', 20);

const LENGTH_RADIOS = Object.entries(SESSION_LENGTHS)
  .map(([value, [label]]) => `<label><input type="radio" name="length" value="${value}"${value === DEFAULT_SESSION_LENGTH ? " checked" : ""}/>${escapeHtml(label)}</label>`)
  .join("");

const LIMIT = "For now your assistant still reads through the website session, so when Clalit ends it you sign in again with the CAPTCHA and an SMS code.";

/** Why nobody is signed in, when there is a reason worth saying. */
function endedReason(status: KeeperStatus): string {
  if (status.state !== "expired") return "";
  return status.lastError === LENGTH_ENDED
    ? `The sign-in you chose ended at ${when(status.endedAt)}.`
    : `Clalit ended the session at ${when(status.endedAt)}.`;
}

/**
 * The Temporary card. Signed out it signs in for the picked length; signed in it changes the end time,
 * or, when permanent sign-in is on, switches back to temporary.
 */
function temporaryOption(csrf: string, now: number, state: "sign-in" | "current" | "switch"): string {
  const untils = Object.entries(SESSION_LENGTHS)
    .map(([value, [, ms]]) => `<span class="u-${value}">${value === "max" ? "Until Clalit ends it" : `Until ${escapeHtml(untilLabel(now + ms, now))}`}</span>`)
    .join("");
  const text = {
    "sign-in": "Your ID, a CAPTCHA and an SMS code. Ends at the time you pick; then you sign in again.",
    current: "Ends on its own. After that, sign in again with the CAPTCHA and an SMS code.",
    switch: "Ends on its own. After that, sign in again with the CAPTCHA and an SMS code. Switching to it turns off permanent sign-in.",
  }[state];
  const button = { "sign-in": "Sign in", current: "Update end time", switch: "Use temporary sign-in" }[state];
  return `<section class="option${state === "current" ? " current" : ""}" aria-labelledby="opt-temp">
<div class="head">${CLOCK}<h2 id="opt-temp">Temporary</h2>${state === "current" ? '<span class="tag">Current</span>' : ""}</div>
<p class="text">${text}</p>
<form method="post" action="${state === "sign-in" ? "sign-in" : "keep"}">${csrfField(csrf)}
<fieldset class="lengths"><legend>Stay signed in for</legend>${LENGTH_RADIOS}</fieldset>
<p class="until" aria-live="polite">${untils}</p>
<button type="submit">${button}</button>
</form>
</section>`;
}

function permanentOption(trustedSince: string | undefined, signedIn: boolean): string {
  if (trustedSince !== undefined) {
    return `<section class="option current" aria-labelledby="opt-perm">
<div class="head">${KEY}<h2 id="opt-perm">Permanent</h2><span class="tag">Current</span></div>
<p class="text">This computer has been a trusted device since ${escapeHtml(when(trustedSince))}. Your session is kept for as long as Clalit allows.</p>
<p class="note">${LIMIT}</p>
</section>`;
  }
  const needs = signedIn
    ? "You'll need your Clalit app username and password, your ID number and one SMS code."
    : "You'll need your Clalit app username and password, your ID number, a CAPTCHA and two SMS codes: one for the app, one for the website.";
  return `<section class="option" aria-labelledby="opt-perm">
<div class="head">${KEY}<h2 id="opt-perm">Permanent</h2></div>
<p class="text">Registers this computer as a trusted device with Clalit, the way the Clalit app remembers your phone. Your session is kept for as long as Clalit allows.</p>
<p class="note">${LIMIT}</p>
<p class="text">${needs}</p>
<a class="button" href="permanent">Set up permanent sign-in</a>
</section>`;
}

/** Nobody signed in: how to sign in, temporary or permanent. A trusted computer only needs the website sign-in. */
export function signInPage(status: KeeperStatus, csrf: string, trustedSince: string | undefined): string {
  const why = endedReason(status);
  if (trustedSince !== undefined) {
    return layout(
      "Sign in to Clalit",
      `<h1>Sign in to Clalit</h1>
<p class="lede">${escapeHtml(why)} This computer is a trusted device, so you stay signed in for as long as Clalit allows. Sign in to the Clalit website with your ID, a CAPTCHA and an SMS code.</p>
<form method="post" action="sign-in">${csrfField(csrf)}<button type="submit">Sign in</button></form>`,
    );
  }
  return layout(
    "Sign in to Clalit",
    `<h1>How do you want to sign in?</h1>
<p class="lede">${why ? `${escapeHtml(why)} ` : ""}While you're signed in, your assistant can read your Clalit records through this computer.</p>
${temporaryOption(csrf, Date.now(), "sign-in")}
${permanentOption(undefined, false)}`,
  );
}

/** Signed in: how it stays signed in, and the way to change that. */
export function statusPage(status: KeeperStatus, csrf: string, trustedSince: string | undefined): string {
  const now = Date.now();
  const permanent = trustedSince !== undefined;
  const ends = !permanent && status.endsAt ? when(status.endsAt) : "when Clalit ends it";
  return layout(
    "Clalit MCP",
    `<p class="signed">${CHECK}Signed in to Clalit${status.signedInAt ? ` since ${escapeHtml(untilLabel(Date.parse(status.signedInAt), now))}` : ""}</p>
<h1>How you stay signed in</h1>
<p class="lede">Your assistant can read your Clalit records through this computer. You can change this at any time.</p>
${temporaryOption(csrf, now, permanent ? "switch" : "current")}
${permanentOption(trustedSince, true)}
${status.lastError ? `<p class="err">Last keep-alive error: ${escapeHtml(status.lastError)}</p>` : ""}
<footer><p>Ends ${escapeHtml(ends)}. Last checked ${escapeHtml(when(status.lastCheckedAt))}.</p>
<form method="post" action="sign-out">${csrfField(csrf)}<button type="submit" class="quiet">Sign out</button></form></footer>`,
  );
}

/** What follows the app's SMS code when nobody is signed in to the website yet. */
const THEN_WEBSITE = " Then you sign in to the Clalit website: a CAPTCHA and one more SMS code.";

/** Permanent setup, step 1: the app credentials. The password is never echoed back. */
export function permanentPage(csrf: string, signedIn: boolean, error?: string, values: { username?: string; id?: string } = {}): string {
  return layout(
    "Set up permanent sign-in",
    `<a class="back" href="./">Back</a>
<h1>Set up permanent sign-in</h1>
<p class="lede">Use the username and password you sign in to the Clalit app with. Clalit then sends an SMS code to confirm it's you.${signedIn ? "" : THEN_WEBSITE}</p>
${errorBlock(error)}
<form method="post" action="permanent">${csrfField(csrf)}<input type="hidden" name="step" value="send"/>
<label>App username<input name="username" autocomplete="username" required value="${escapeHtml(values.username ?? "")}"/></label>
<label>Password<input type="password" name="password" autocomplete="current-password" required/></label>
<label>ID number (<bdi>ת.ז.</bdi>)<input name="id" inputmode="numeric" pattern="\\d{5,9}" required value="${escapeHtml(values.id ?? "")}"/></label>
<button type="submit">Send SMS code</button>
</form>
<p class="note">Your password isn't saved. This computer keeps only a device key, readable by you alone.</p>`,
  );
}

/** Permanent setup, step 2: the app's SMS code. */
export function permanentCodePage(csrf: string, signedIn: boolean, error?: string): string {
  return layout(
    "Enter the SMS code",
    `<h1>Enter the SMS code</h1>
<p class="lede">Clalit sent a code to the phone on your account.${signedIn ? "" : " Next comes the website sign-in, with your ID already filled in."}</p>
${errorBlock(error)}
<form method="post" action="permanent">${csrfField(csrf)}<input type="hidden" name="step" value="confirm"/>
<label>SMS code<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="\\d{4,8}" required autofocus/></label>
<button type="submit">${signedIn ? "Confirm and register this computer" : "Confirm and continue"}</button>
</form>
<form method="post" action="permanent" class="note">${csrfField(csrf)}<input type="hidden" name="step" value="cancel"/><button type="submit" class="quiet">Start over</button></form>`,
  );
}

export function messagePage(title: string, message: string): string {
  return layout(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
}
