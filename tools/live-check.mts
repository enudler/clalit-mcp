/**
 * Read every list that fails on a page it does not understand, against the real
 * portal, one call at a time, and print only counts and error codes: no name,
 * date or other record content. It books and cancels nothing.
 *
 *   npx tsx tools/live-check.mts [--member NAME]
 */
import { ClalitError, ClalitGateway, ClalitTransport, connect, DOCUMENT_SOURCE_IDS } from "@clalit/core";
import { loadSession } from "@clalit/cli/store";
import { gatewayFamilyMembers } from "../packages/mcp/src/appointment-tools.js";
import { PermanentSignIn } from "../packages/mcp/src/permanent.js";

/** A city name, not anyone's: what the pharmacy search is asked. */
const CITY = "תל אביב";

const args = process.argv.slice(2);
const at = args.indexOf("--member");
const member = at >= 0 ? args[at + 1] : undefined;
if (args.length !== (at >= 0 ? 2 : 0) || (at >= 0 && !member)) {
  console.error("Usage: npx tsx tools/live-check.mts [--member NAME]");
  process.exit(2);
}
const session = await loadSession();
if (!session) {
  console.error("Not signed in.");
  process.exit(3);
}
const client = await connect(session);
const { appointments, pharmacy } = client;

/** One line per read. Only a `LIST_*` message is printed: it holds counts and fixed words; others can hold names. */
async function check<T>(name: string, read: () => Promise<T>, rows: (value: T) => number, extra: () => object = () => ({})): Promise<T | undefined> {
  try {
    const value = await read();
    console.log(`${name}: ${JSON.stringify({ rows: rows(value), ...extra() })}`);
    return value;
  } catch (err) {
    const code = err instanceof ClalitError ? err.code : "ERROR";
    console.log(`${name}: ${code.startsWith("LIST_") ? (err as Error).message : code}`);
    return undefined;
  }
}
const skipped = (name: string): void => console.log(`${name}: skipped`);
const length = (list: unknown[]): number => list.length;

await check("familyMembers", () => client.familyMembers(), length);
await check("appointments.list", () => appointments.list(member), length);

const specializations = await check("appointments.specializations", () => appointments.specializations(member), length);
// The specialist slots read needs a doctor with a next free date, which is one with a diary to open.
// A specialization the portal refuses, or one with no such doctor, is followed by the next, up to 5 in all.
let specialist: { specialization: string; doctor: string; clinic: string } | undefined;
let tried = 0;
for (const { code } of (specializations ?? []).slice(0, 5)) {
  tried++;
  let refused = false;
  const found = await check(
    "appointments.searchDoctors",
    () =>
      appointments.searchDoctors(member, { specialization: code }).catch((err: unknown) => {
        refused = err instanceof ClalitError && err.code === "APPOINTMENT";
        throw err;
      }),
    (r) => r.doctors.length,
  );
  const doctor = found?.doctors.find((d) => d.nextAvailable);
  if (doctor) specialist = { specialization: code, doctor: doctor.doctor, clinic: doctor.clinic };
  // Any other failure is a finding, not a reason to try further.
  if (doctor || (!found && !refused)) break;
}
if (tried) console.log(`specializations tried: ${tried}`);
else skipped("appointments.searchDoctors");

const services = await check("appointments.smileServices", () => appointments.smileServices(member), length);
const service = services?.[0]?.code;
const clinics = service ? await check("appointments.searchSmileClinics", () => appointments.searchSmileClinics(member, { service }), (r) => r.clinics.length) : skipped("appointments.searchSmileClinics");

await check("appointments.slots family", () => appointments.slots(member, { kind: "family" }), (r) => r.slots.length);
if (specialist) {
  const target = { kind: "specialist" as const, ...specialist };
  await check("appointments.slots specialist", () => appointments.slots(member, target), (r) => r.slots.length);
} else skipped("appointments.slots specialist");
const clinic = clinics?.clinics[0]?.clinic;
if (service && clinic) await check("appointments.slots smile", () => appointments.slots(member, { kind: "smile", service, clinic }), (r) => r.slots.length);
else skipped("appointments.slots smile");

const pharmacies = await check("pharmacy.search", () => pharmacy.search(member, CITY), (r) => r.pharmacies.length);
const first = pharmacies?.pharmacies[0];
if (first) await check("pharmacy.slots", () => pharmacy.slots(member, { pharmacy: first.name, city: first.city }), (r) => r.times.length);
else skipped("pharmacy.slots");
await check("pharmacy.list", () => pharmacy.list(member), length);

const orders = await check("listLabOrders", () => client.asMember(member, () => client.listLabOrders()), length);
const order = orders?.find((o) => o.hasDetail && o.refToken);
if (order?.refToken) await check("getLabOrder", () => client.asMember(member, () => client.getLabOrder(order.refToken!)), (r) => r.items.length);
else skipped("getLabOrder");

let unconfirmed = false;
await check("listRecords appointments", () => client.asMember(member, () => client.listRecords("appointments", { onUnconfirmedEmpty: () => { unconfirmed = true; } })), length, () => ({ emptyUnconfirmed: unconfirmed }));
for (const source of DOCUMENT_SOURCE_IDS) {
  await check(`listDocuments ${source}`, () => client.asMember(member, () => client.listDocuments(source)), length);
}

// The family list over the app gateway, which only a computer set up as a trusted device has.
const signIn = new PermanentSignIn();
if (!(await signIn.registered())) skipped("gateway family");
else {
  await check(
    "gateway family",
    async () => {
      const members = gatewayFamilyMembers(await new ClalitGateway(new ClalitTransport(), await signIn.freshToken()).family());
      if (!members) throw new ClalitError("REJECTED", "The answer was not accepted.");
      return members;
    },
    length,
  );
}
