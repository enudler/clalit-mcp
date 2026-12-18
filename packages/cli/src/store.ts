import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { B2CCredential, ClalitSession } from "@clalit/core";

export function configDir(): string {
  if (process.env.CLALIT_CONFIG_DIR) return process.env.CLALIT_CONFIG_DIR;
  if (process.env.XDG_CONFIG_HOME) return join(process.env.XDG_CONFIG_HOME, "clalit-mcp");
  return join(homedir(), ".config", "clalit-mcp");
}

export function sessionPath(): string {
  return join(configDir(), "session.json");
}

export function b2cPath(): string {
  return join(configDir(), "b2c.json");
}

async function writePrivate(path: string, data: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, data, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
  await chmod(path, 0o600).catch(() => undefined);
}

export async function saveSession(session: ClalitSession): Promise<void> {
  await writePrivate(sessionPath(), JSON.stringify(session, null, 2));
}

export async function loadSession(): Promise<ClalitSession | undefined> {
  try {
    const raw = await readFile(sessionPath(), "utf8");
    const parsed = JSON.parse(raw) as ClalitSession;
    if (parsed?.version !== 1 || !parsed.cookies || !parsed.authenticatedAt) return undefined;
    // A file written by an older build has no lastUsedAt; its save time is the next best measure of idleness.
    if (!parsed.lastUsedAt) {
      const saved = await stat(sessionPath()).then((s) => s.mtimeMs, () => undefined);
      if (saved && saved > Date.parse(parsed.authenticatedAt)) parsed.lastUsedAt = new Date(saved).toISOString();
    }
    return parsed;
  } catch {
    return undefined;
  }
}

export async function clearSession(): Promise<void> {
  await unlink(sessionPath()).catch(() => undefined);
}

/** The permanent sign-in device credential. Same 0600 handling as the session. */
export async function saveB2C(cred: B2CCredential): Promise<void> {
  await writePrivate(b2cPath(), JSON.stringify(cred, null, 2));
}

/** Only the fields a refresh needs: anything else in an older file (such as the ID) is not carried on. */
export async function loadB2C(): Promise<B2CCredential | undefined> {
  try {
    const { version, glassboxId, deviceId, registerId, accessToken, registeredAt } = JSON.parse(await readFile(b2cPath(), "utf8")) as Partial<B2CCredential>;
    if (version !== 1 || !glassboxId || !deviceId || !registerId || !accessToken || !registeredAt) return undefined;
    return { version, glassboxId, deviceId, registerId, accessToken, registeredAt };
  } catch {
    return undefined;
  }
}

export async function clearB2C(): Promise<void> {
  await unlink(b2cPath()).catch(() => undefined);
}

/** The key ref tokens are signed with, made once and kept beside the session. */
export async function loadRefKey(): Promise<Uint8Array> {
  const path = join(configDir(), "ref-key");
  const saved = await readFile(path, "utf8").then((hex) => Buffer.from(hex.trim(), "hex"), () => undefined);
  if (saved?.length === 32) return saved;
  const made = randomBytes(32);
  await writePrivate(path, made.toString("hex"));
  return made;
}
