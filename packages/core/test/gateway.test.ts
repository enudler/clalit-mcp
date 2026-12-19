import { describe, expect, test } from "vitest";
import { ClalitGateway } from "../src/gateway.js";
import { APIM_ORIGIN } from "../src/constants.js";
import { ClalitTransport } from "../src/transport.js";
import { GatewaySessionExpired, ParseError } from "../src/errors.js";

/** A transport stub that records the request and answers a scripted response. */
function stub(answer: (url: string, init: { body?: string; headers?: Record<string, string> }) => Response) {
  const seen: { url?: string; body?: unknown; gateway?: boolean; auth?: string } = {};
  const transport = {
    async request(url: string, init: { body?: string; headers?: Record<string, string>; gateway?: boolean } = {}): Promise<Response> {
      seen.url = url;
      seen.gateway = init.gateway;
      seen.auth = new Headers(init.headers).get("authorization") ?? undefined;
      seen.body = init.body ? JSON.parse(init.body) : undefined;
      return answer(url, init);
    },
  } as unknown as ClalitTransport;
  return { gw: new ClalitGateway(transport, "AT0"), seen };
}

const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
const ok = (responseBody: unknown) =>
  json({ messageResponseHeader: { requestId: "r", statusCode: 0, statusDesc: "", fromCache: false }, messageResponseBody: responseBody });

describe("gateway envelope", () => {
  test("wraps the body, targets the APIM host with the Bearer token and the gateway flag", async () => {
    const { gw, seen } = stub(() => ok({ orders: [] }));
    await gw.call("clinicresults", { resultsAmount: 20 });
    expect(seen.url).toBe(`${APIM_ORIGIN}/clinicresults`);
    expect(seen.gateway).toBe(true);
    expect(seen.auth).toBe("Bearer AT0");
    expect(seen.body).toMatchObject({
      messageRequestHeader: { requestId: "v1" },
      messageRequestBody: { resultsAmount: 20 },
    });
    expect((seen.body as { messageRequestHeader: { requestDateTime: string } }).messageRequestHeader.requestDateTime).toMatch(
      /^\d{4}-\d{2}-\d{2}T/,
    );
  });

  test("unwraps messageResponseBody and header", async () => {
    const { gw } = stub(() => ok({ family: [{ clientId: "c1" }], loginClientId: "c1" }));
    const { header, body } = await gw.family();
    expect(header.statusCode).toBe(0);
    expect(body.family[0]!.clientId).toBe("c1");
  });

  test("setToken is used on the next call", async () => {
    const { gw, seen } = stub(() => ok({}));
    gw.setToken("AT1");
    await gw.keepalive();
    expect(seen.auth).toBe("Bearer AT1");
    expect(seen.url).toBe(`${APIM_ORIGIN}/oauth/login/keepalive`);
  });
});

describe("gateway failures", () => {
  test("401 'No active session' is a headless reopen, not a human sign-in", async () => {
    const { gw } = stub(() => new Response('"No active session found"', { status: 401, headers: { "content-type": "application/json" } }));
    await expect(gw.family()).rejects.toBeInstanceOf(GatewaySessionExpired);
  });

  test("a body without the envelope header is a shape error, not a silent empty read", async () => {
    const { gw } = stub(() => json({ statusCode: 404, message: "Resource not found" }, 200));
    await expect(gw.call("nope")).rejects.toBeInstanceOf(ParseError);
  });
});
