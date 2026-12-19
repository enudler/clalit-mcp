import { PATHS, PORTAL_ORIGIN } from "./constants.js";
import { ClalitTransport } from "./transport.js";
import type { ClalitSession } from "./session.js";

/**
 * Builds a signed-in portal session from a B2C token, headlessly — no CAPTCHA/SMS.
 *
 * The Clalit app authenticates its e-services WebViews by sending the B2C token as an `id_token`
 * request header; the portal validates it and sets the WebForms session cookies. One GET to a
 * service page does the same here. The transport already turns a login page or bot wall into a
 * throw, so reaching `markAuthenticated` means the portal accepted the token.
 *
 * `previous` is the session being replaced. Its Imperva clearance cookies are carried over: without
 * them the appointments application and the keep-alive page answer a new jar with a bot wall.
 */
export async function establishSession(idToken: string, previous?: ClalitSession): Promise<ClalitSession> {
  const transport = new ClalitTransport(previous ? { session: clearanceOf(previous) } : {});
  await transport.whenReady();
  const res = await transport.request(PORTAL_ORIGIN + PATHS.labsList, { headers: { id_token: idToken } });
  await res.arrayBuffer();
  transport.markAuthenticated();
  return transport.exportSession();
}

const CLEARANCE_COOKIE = /^(visid_incap_|incap_ses_|nlbi_|TS)/;

function clearanceOf(previous: ClalitSession): ClalitSession {
  return {
    version: 1,
    authenticatedAt: previous.authenticatedAt,
    ...(previous.userAgent ? { userAgent: previous.userAgent } : {}),
    cookies: { ...previous.cookies, cookies: previous.cookies.cookies.filter((c) => CLEARANCE_COOKIE.test(c.key ?? "")) },
  };
}
