import { PATHS, PORTAL_ORIGIN } from "./constants.js";
import { UpstreamError } from "./errors.js";
import { ClalitAppointments } from "./appointments.js";
import { ClalitPharmacy } from "./pharmacy.js";
import { ClalitAuth, type LoginOptions, type LoginPrompts } from "./auth.js";
import { FamilyScope, type FamilyMember } from "./family.js";
import { ClalitReaders } from "./readers.js";
import type { ClalitSession } from "./session.js";
import { ClalitTransport } from "./transport.js";

export type ClalitClient = ClalitReaders & {
  exportSession(): Promise<ClalitSession>;
  refreshSession(): Promise<void>;
  /**
   * Opens the labs list, a page only a signed-in session gets. The transport
   * throws ReauthenticationRequired when the portal sends it to sign-in (a
   * redirect, a 401/403); any other non-OK answer (a 5xx, say) is an
   * UpstreamError the caller may retry, not a sign-out.
   */
  checkSession(): Promise<void>;
  appointments: ClalitAppointments;
  pharmacy: ClalitPharmacy;
  familyMembers(): Promise<FamilyMember[]>;
  /**
   * Runs `fn` with `member` (a first name from `familyMembers`; the signed-in
   * person when omitted) selected in the portal. Every read goes through it:
   * the selection is session state, and it is what decides whose record a page shows.
   */
  asMember<T>(member: string | undefined, fn: () => Promise<T>): Promise<T>;
};

function wrapClient(transport: ClalitTransport, auth: ClalitAuth): ClalitClient {
  const readers = new ClalitReaders(transport);
  const family = new FamilyScope(transport);
  const appointments = new ClalitAppointments(transport, family);
  return Object.assign(readers, {
    appointments,
    pharmacy: new ClalitPharmacy(transport, family, appointments),
    familyMembers: () => family.list(),
    asMember: <T>(member: string | undefined, fn: () => Promise<T>) => family.run(member, fn),
    exportSession: () => transport.exportSession(),
    refreshSession: () => auth.refreshSession(),
    checkSession: async () => {
      const res = await transport.request(PORTAL_ORIGIN + PATHS.labsList);
      await res.arrayBuffer();
      if (!res.ok) throw new UpstreamError("UPSTREAM_ERROR", res.status);
    },
  });
}

async function open(session: ClalitSession, fetchImpl?: typeof fetch): Promise<ClalitClient> {
  const transport = new ClalitTransport({ session, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  // Cookie restore runs on the transport queue; wait before handing out a client
  // so exportSession / reads never observe a half-restored jar.
  await transport.whenReady();
  const auth = new ClalitAuth(transport);
  return wrapClient(transport, auth);
}

/** Interactive CAPTCHA + SMS OTP login on the caller's machine. */
export async function login(
  idNumber: string,
  prompts: LoginPrompts,
  options: LoginOptions = {},
): Promise<ClalitClient> {
  // Keep the authenticated transport — avoid serialize→deserialize round-trip
  // that raced with async cookie restore and truncated session.json.
  const transport = new ClalitTransport();
  const auth = new ClalitAuth(transport);
  await auth.loginInteractive(idNumber, prompts, options);
  return wrapClient(transport, auth);
}

/** Opens a session previously returned by `client.exportSession()`. `fetch` is a test seam. */
export function connect(session: ClalitSession, options: { fetch?: typeof fetch } = {}): Promise<ClalitClient> {
  return open(session, options.fetch);
}
