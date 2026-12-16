import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { openRef, setRefSigningKey, signRef } from "@clalit/core";
import { mcpHandler } from "../src/http.js";
import { sealRefs, unsealRef } from "../src/server.js";
import { hostAllowed } from "../src/session.js";
import { getPrescriptionIssueStatusTool, listPrescriptionsTool, withClient } from "../src/tools.js";

describe("MCP over HTTP", () => {
  const token = "t".repeat(32);
  let server: Server;
  let url: string;
  beforeAll(async () => {
    server = createServer(mcpHandler(token, {} as never));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());

  const post = (path: string, authorization?: string) =>
    fetch(url + path, { method: "POST", headers: authorization ? { authorization } : {}, body: "{}" }).then((r) => r.status);

  test("answers nothing without the exact bearer token", async () => {
    expect(await post("/mcp")).toBe(401);
    expect(await post("/mcp", token)).toBe(401);
    expect(await post("/mcp", `Bearer ${"x".repeat(32)}`)).toBe(401);
    expect(await post("/mcp", `Bearer ${token}x`)).toBe(401);
  });

  test("serves only POST /mcp", async () => {
    expect(await post("/other", `Bearer ${token}`)).toBe(404);
    expect((await fetch(`${url}/mcp`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
  });

  test("refuses to start with a short token", () => {
    expect(() => mcpHandler("short", {} as never)).toThrow(/at least 32/);
  });
});

describe("sign-in page host check", () => {
  test("behind a proxy, only the proxied host name is served", () => {
    const fixed = "https://Clalit.example.com/";
    expect(hostAllowed("clalit.example.com", fixed)).toBe(true);
    expect(hostAllowed("CLALIT.example.com", fixed)).toBe(true);
    expect(hostAllowed("localhost:8765", fixed)).toBe(false);
    expect(hostAllowed("127.0.0.1:8765", fixed)).toBe(false);
    expect(hostAllowed("evil.example.com", fixed)).toBe(false);
    expect(hostAllowed(undefined, fixed)).toBe(false);
  });

  test("locally, only loopback names are served", () => {
    expect(hostAllowed("localhost:8765", undefined)).toBe(true);
    expect(hostAllowed("127.0.0.1:8765", undefined)).toBe(true);
    expect(hostAllowed("[::1]:8765", undefined)).toBe(true);
    expect(hostAllowed("rebound.example.com:8765", undefined)).toBe(false);
    expect(hostAllowed(undefined, undefined)).toBe(false);
  });
});

describe("ref tokens", () => {
  test("a token that was changed, or signed with another key, is refused", () => {
    const token = signRef("/path");
    expect(openRef(token)).toBe("/path");
    const [body, signature] = token.split(".") as [string, string];
    const otherBody = Buffer.from("/other").toString("base64url");
    expect(() => openRef(`${otherBody}.${signature}`)).toThrow(/not issued/);
    expect(() => openRef(body)).toThrow(/not issued/);
    expect(() => openRef(`${token}.x`)).toThrow(/not issued/);

    setRefSigningKey(new Uint8Array(32).fill(7));
    expect(() => openRef(token)).toThrow(/not issued/);
  });

  test("a ref opens only for the family member it was listed for", () => {
    const listed = sealRefs({ rows: [{ ref: "/kid-doc", links: ["/kid-lab"], next: [{ arguments: { ref: "/kid-doc" } }] }] }, "Kid") as {
      rows: { ref: string; links: string[]; next: { arguments: { ref: string } }[] }[];
    };
    const sealed = listed.rows[0]!.ref;
    expect(sealed).not.toContain("/kid-doc");
    expect(unsealRef(sealed, "Kid")).toBe("/kid-doc");
    expect(unsealRef(listed.rows[0]!.next[0]!.arguments.ref, "Kid")).toBe("/kid-doc");
    expect(unsealRef(listed.rows[0]!.links[0]!, "Kid")).toBe("/kid-lab");
    expect(() => unsealRef(listed.rows[0]!.links[0]!, "Other")).toThrow(/listed for Kid/);
    expect(() => unsealRef("/kid-lab", "Kid")).toThrow(/not issued/);
    expect(() => unsealRef(sealed, undefined)).toThrow(/listed for Kid/);
    expect(() => unsealRef(sealed, "Other")).toThrow(/listed for Kid/);

    const own = (sealRefs({ ref: "/own-doc" }, undefined) as { ref: string }).ref;
    expect(unsealRef(own, undefined)).toBe("/own-doc");
    expect(() => unsealRef(own, "Kid")).toThrow(/signed-in person/);
  });
});

describe("prescription rows", () => {
  test("issue status is read only through the handle listed for the same member", async () => {
    const asked: unknown[] = [];
    const client = {
      listPrescriptions: async () => [{ prescriptionNo: "rx1", medicines: [{ medicineId: "m1", medicineFormName: "TAB", medicineStartDate: "01/01/2026" }] }],
      getPrescriptionIssueStatus: async (req: unknown) => (asked.push(req), { statusCode: "1", statusDesc: "issued" }),
    } as unknown as Parameters<typeof withClient>[0];
    const listed = sealRefs(await withClient(client, () => listPrescriptionsTool({})), "Kid") as { data: { next: { arguments: { ref: string } }[] }[] };
    const sealed = listed.data[0]!.next[0]!.arguments.ref;

    expect(() => unsealRef(sealed, undefined)).toThrow(/listed for Kid/);
    await withClient(client, () => getPrescriptionIssueStatusTool({ ref: unsealRef(sealed, "Kid") }));
    expect(asked).toEqual([{ prescriptionNo: "rx1", medicationID: "m1", medicationFormName: "TAB", medicationStartDate: "01/01/2026", sectionId: "", currStatusValue: "" }]);
    await expect(getPrescriptionIssueStatusTool({ ref: "/some-lab-ref" })).rejects.toThrow(/not a medicine row/);
  });
});
