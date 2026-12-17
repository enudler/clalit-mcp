import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { b2cPath, clearB2C, loadB2C, saveB2C } from "../src/store.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "clalit-b2c-"));
  process.env.CLALIT_CONFIG_DIR = dir;
});
afterEach(() => {
  delete process.env.CLALIT_CONFIG_DIR;
  rmSync(dir, { recursive: true, force: true });
});

const CRED = { version: 1 as const, username: "id", glassboxId: "gb", deviceId: "dev", deviceInfo: "clalit-mcp", bioType: "2", registerId: "reg", accessToken: "AT" };

test("b2c credential round-trips and is written 0600", async () => {
  await saveB2C(CRED);
  expect(statSync(b2cPath()).mode & 0o777).toBe(0o600);
  expect(await loadB2C()).toEqual(CRED);
});

test("a credential missing the device/glassbox/username ids is rejected, and clear removes it", async () => {
  await saveB2C({ ...CRED, deviceId: "", glassboxId: "" } as never);
  expect(await loadB2C()).toBeUndefined();
  await saveB2C(CRED);
  await clearB2C();
  expect(await loadB2C()).toBeUndefined();
});
