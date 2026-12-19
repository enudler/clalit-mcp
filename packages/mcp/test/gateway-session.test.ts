import { describe, expect, test, vi } from "vitest";
import { GatewaySessionExpired, ReauthenticationRequired, type ClalitGateway } from "@clalit/core";
import { GatewaySession } from "../src/gateway-session.js";
import { SignInRequired } from "../src/keeper.js";

/** A GatewaySession whose token minting and gateway are fakes, with the keepalive timer off. */
function setup(opts: { freshToken?: () => Promise<string>; call?: (n: number) => unknown } = {}) {
  let tokens = 0;
  const freshToken = opts.freshToken ?? (async () => `AT${++tokens}`);
  let calls = 0;
  let currentToken = "";
  const gateway = {
    setToken(t: string) {
      currentToken = t;
    },
    family: vi.fn(async () => {
      calls += 1;
      const out = opts.call?.(calls);
      if (out instanceof Error) throw out;
      return { header: { requestId: "r", statusCode: 0, statusDesc: "", fromCache: false }, body: { loginClientId: "c", family: [] } };
    }),
    keepalive: vi.fn(async () => ({ header: {}, body: { operationSuccess: true } })),
  } as unknown as ClalitGateway;
  const makeGateway = vi.fn((t: string) => {
    currentToken = t;
    return gateway;
  });
  const session = new GatewaySession({ freshToken: () => freshToken(), makeGateway, keepAliveMs: 10 ** 9 });
  return { session, gateway, makeGateway, mintedTokens: () => tokens, token: () => currentToken };
}

describe("gateway session", () => {
  test("opens once for a burst of calls: one token, one gateway", async () => {
    const s = setup();
    await Promise.all([s.session.use((g) => g.family()), s.session.use((g) => g.family()), s.session.use((g) => g.family())]);
    expect(s.makeGateway).toHaveBeenCalledTimes(1);
    expect(s.mintedTokens()).toBe(1);
    expect(s.token()).toBe("AT1");
  });

  test("reuses the open session across later calls without re-minting", async () => {
    const s = setup();
    await s.session.use((g) => g.family());
    await s.session.use((g) => g.family());
    expect(s.mintedTokens()).toBe(1);
  });

  test("a lapsed session is reopened once and the call retried", async () => {
    // First data call throws session-expired; after reopen it succeeds.
    const s = setup({ call: (n) => (n === 1 ? new GatewaySessionExpired() : undefined) });
    const res = await s.session.use((g) => g.family());
    expect(res.header.statusCode).toBe(0);
    expect(s.mintedTokens()).toBe(2); // open + reopen
  });

  test("reset drops the open session so the next use mints a new token", async () => {
    const s = setup();
    await s.session.use((g) => g.family());
    s.session.reset();
    await s.session.use((g) => g.family());
    expect(s.mintedTokens()).toBe(2);
  });

  test("no trusted device surfaces as SignInRequired, so the caller can fall back", async () => {
    const s = setup({
      freshToken: async () => {
        throw new ReauthenticationRequired();
      },
    });
    await expect(s.session.use((g) => g.family())).rejects.toBeInstanceOf(SignInRequired);
  });
});
