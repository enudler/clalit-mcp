import { describe, expect, test } from "vitest";
import { UpstreamError } from "../src/errors.js";
import { ClalitReaders } from "../src/readers.js";
import type { ClalitTransport } from "../src/transport.js";

// The ids here are made up.
const PDF = "%PDF-1.4 example";

/** Answers the existence check with `check`, then any PDF request with a PDF. */
function portal(check: () => Response) {
  const requests: string[] = [];
  const readers = new ClalitReaders({
    assertNotIdleExpired(): void {},
    async request(url: string | URL): Promise<Response> {
      requests.push(String(url));
      return requests.length === 1 ? check() : new Response(PDF, { headers: { "content-type": "application/pdf" } });
    },
  } as unknown as ClalitTransport);
  return { readers, requests };
}

describe.each<[string, (r: ClalitReaders) => Promise<{ bytes: Uint8Array }>]>([
  ["getDocument", (r) => r.getDocument({ source: "visit_summaries", actionUrl: "/OnlineWeb/api/SummaryLetterPdf/DoesPdfExists/1/1?docId=1" })],
  ["getRecordDocument", (r) => r.getRecordDocument({ source: "imaging_clinics", actionUrl: "/OnlineWeb/api/Rentgen/GetPDFDocument/1/1000" })],
])("%s", (_name, get) => {
  test.each(["false", " 0\n", "NULL"])("an answer of %j is no document, and no PDF is asked for", async (body) => {
    const p = portal(() => new Response(body));
    await expect(get(p.readers)).rejects.toMatchObject({ code: "NO_DOCUMENT" });
    expect(p.requests).toHaveLength(1);
  });

  test.each(["", "true"])("an answer of %j downloads the PDF", async (body) => {
    const doc = await get(portal(() => new Response(body)).readers);
    expect(Buffer.from(doc.bytes).toString()).toBe(PDF);
  });

  test.each([
    [404, "NO_DOCUMENT"],
    [500, "DOCUMENT_CHECK_FAILED"],
    [302, "DOCUMENT_CHECK_FAILED"],
  ])("HTTP %i is %s", async (status, code) => {
    const p = portal(() => new Response("error", { status }));
    await expect(get(p.readers)).rejects.toMatchObject({ code });
    expect(p.requests).toHaveLength(1);
  });

  test("a check that times out is that error", async () => {
    const p = portal(() => {
      throw new UpstreamError("TIMEOUT");
    });
    await expect(get(p.readers)).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(p.requests).toHaveLength(1);
  });
});
