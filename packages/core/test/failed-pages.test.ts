import { describe, expect, test } from "vitest";
import { DOCUMENT_SOURCE_IDS, documentSource } from "../src/documents/index.js";
import { ALL_RECORD_SOURCES, RECORD_SOURCE_IDS, recordSource } from "../src/records/index.js";
import { ClalitReaders } from "../src/readers.js";
import type { ClalitTransport } from "../src/transport.js";

// Every page here is made up.
interface Answer {
  body: string;
  status?: number;
  location?: string;
}

/** One request as a test sees it: its number (from 1), and the form it posted. */
interface Asked {
  n: number;
  method: string;
  form: URLSearchParams;
}

function readers(answer: (asked: Asked) => Answer) {
  let n = 0;
  return new ClalitReaders({
    assertNotIdleExpired(): void {},
    async request(_input: string | URL, init?: RequestInit): Promise<Response> {
      const { body, status = 200, location } = answer({
        n: ++n,
        method: init?.method ?? "GET",
        form: new URLSearchParams(String(init?.body ?? "")),
      });
      return new Response(body, { status, headers: { "content-type": "text/html", ...(location ? { location } : {}) } });
    },
  } as unknown as ClalitTransport);
}

const ERROR_PAGE: Answer = { status: 500, body: "<html><body><h1>Server Error</h1></body></html>" };
const ELSEWHERE: Answer = { status: 302, location: "/OnlineWeb/General/Error.aspx", body: "" };

interface Source {
  name: string;
  list: (r: ClalitReaders) => Promise<unknown[]>;
  /** The source's fan-out dropdown, when it has one. */
  select?: string;
}

const SOURCES: Source[] = [
  { name: "labs", list: (r) => r.listLabs() },
  { name: "prescriptions", list: (r) => r.listPrescriptions() },
  { name: "lab-orders", list: (r) => r.listLabOrders() },
  ...DOCUMENT_SOURCE_IDS.map((id) => ({
    name: id,
    list: (r: ClalitReaders) => r.listDocuments(id),
    ...(documentSource(id)!.search?.fanOutSelect ? { select: documentSource(id)!.search!.fanOutSelect! } : {}),
  })),
  ...RECORD_SOURCE_IDS.map((id) => ({
    name: id,
    list: (r: ClalitReaders) => r.listRecords(id),
    ...(recordSource(id)!.search?.fanOutSelect ? { select: recordSource(id)!.search!.fanOutSelect! } : {}),
  })),
];

test("every list source is in the table", () => {
  expect(RECORD_SOURCE_IDS).toHaveLength(ALL_RECORD_SOURCES.length);
  expect(SOURCES).toHaveLength(3 + DOCUMENT_SOURCE_IDS.length + ALL_RECORD_SOURCES.length);
});

describe.each(SOURCES)("$name", ({ list }) => {
  test("an HTTP 500 page is an error, not an empty list", async () => {
    await expect(list(readers(() => ERROR_PAGE))).rejects.toMatchObject({
      code: "UPSTREAM_ERROR",
      status: 500,
      message: expect.stringMatching(/HTTP 500.*does not mean there are no records/),
    });
  });

  test("a redirect that is not to sign-in is an error", async () => {
    await expect(list(readers(() => ELSEWHERE))).rejects.toMatchObject({ code: "UNEXPECTED_REDIRECT", status: 302 });
  });
});
