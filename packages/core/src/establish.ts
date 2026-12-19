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
 */
export async function establishSession(idToken: string): Promise<ClalitSession> {
  const transport = new ClalitTransport();
  const res = await transport.request(PORTAL_ORIGIN + PATHS.labsList, { headers: { id_token: idToken } });
  await res.arrayBuffer();
  transport.markAuthenticated();
  return transport.exportSession();
}
