import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { runLoginHttp } from "@clalit/cli/http-login";
import { SessionManager } from "../src/session.js";

vi.mock("@clalit/cli/http-login", async (original) => ({
  ...(await original<typeof import("@clalit/cli/http-login")>()),
  runLoginHttp: vi.fn(() => new Promise<number>(() => undefined)),
}));

const ENV = ["CLALIT_CONFIG_DIR", "CLALIT_LOGIN_HOST", "CLALIT_LOGIN_PORT", "CLALIT_LOGIN_URL"];
let saved: (string | undefined)[];
let dir: string;
let manager: SessionManager | undefined;

beforeEach(() => {
  saved = ENV.map((name) => process.env[name]);
  for (const name of ENV) delete process.env[name];
  // Empty: no real session or trusted device is read, so nothing goes to Clalit.
  dir = mkdtempSync(join(tmpdir(), "clalit-healthz-"));
  process.env.CLALIT_CONFIG_DIR = dir;
  process.env.CLALIT_LOGIN_PORT = "0";
});

afterEach(() => {
  manager?.stop();
  manager = undefined;
  vi.restoreAllMocks();
  ENV.forEach((name, i) => {
    if (saved[i] === undefined) delete process.env[name];
    else process.env[name] = saved[i];
  });
  rmSync(dir, { recursive: true, force: true });
});

/** node:http, so the Host header can be chosen and a spy on fetch sees only the server's own calls. */
const get = (url: string, path: string, host?: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    request(new URL(path, url), { headers: host ? { host } : {} }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += String(chunk)));
      res.on("end", () => resolve({ status: res.statusCode!, body }));
    })
      .on("error", reject)
      .end();
  });

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

const OK = { status: 200, body: '{"ok":true}' };

test("signed out: answers ok, says nothing about the sign-in, and sends nothing out", async () => {
  const outbound = vi.spyOn(globalThis, "fetch");
  manager = new SessionManager();
  const url = await manager.signInUrl();
  expect(await get(url, "healthz")).toEqual(OK);
  expect(outbound).not.toHaveBeenCalled();
});

test("behind a reverse proxy: any Host is answered on /healthz, and only there", async () => {
  const port = await freePort();
  process.env.CLALIT_LOGIN_PORT = String(port);
  process.env.CLALIT_LOGIN_URL = "https://clalit.example.com/";
  manager = new SessionManager();
  await manager.signInUrl();
  const url = `http://127.0.0.1:${port}/`;
  expect(await get(url, "healthz")).toEqual(OK);
  expect(await get(url, "healthz", "evil.example.com")).toEqual(OK);
  expect((await get(url, "/", "evil.example.com")).status).toBe(421);
});

test("while a sign-in runs: /healthz is not forwarded to the sign-in page", async () => {
  manager = new SessionManager();
  const url = await manager.signInUrl();
  const csrf = /name="csrf" value="([^"]+)"/.exec(await (await fetch(url)).text())![1]!;
  await fetch(new URL("sign-in", url), { method: "POST", redirect: "manual", body: new URLSearchParams({ csrf }) });
  expect(runLoginHttp).toHaveBeenCalled();
  expect(await get(url, "healthz")).toEqual(OK);
});

test("--http: the sign-in front listens from boot, with no sign-in link set and no tool called", async () => {
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", "tsx", "packages/cli/src/main.ts", "mcp", "--http"], {
    cwd: fileURLToPath(new URL("../../..", import.meta.url)),
    env: {
      ...process.env,
      CLALIT_MCP_TOKEN: "t".repeat(32),
      CLALIT_MCP_PORT: String(await freePort()),
      CLALIT_LOGIN_PORT: String(port),
    },
    stdio: "ignore",
  });
  try {
    await vi.waitFor(async () => expect(await get(`http://127.0.0.1:${port}/`, "healthz")).toEqual(OK), { timeout: 15_000, interval: 100 });
  } finally {
    child.kill();
  }
});
