import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ExportSink } from "@clalit/core";

/** The export folder on disk. A file takes its name only once it is whole, so a run cut off mid-write leaves no half document. */
export function folderSink(dir: string): ExportSink {
  const write = async (rel: string, data: string | Uint8Array) => {
    const path = join(dir, rel);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.part`;
    await writeFile(tmp, data, { mode: 0o600 });
    await rename(tmp, path);
  };
  return {
    async exists(rel) {
      return existsSync(join(dir, rel));
    },
    async readJson(rel) {
      return JSON.parse(await readFile(join(dir, rel), "utf8")) as unknown;
    },
    putJson: (rel, value) => write(rel, JSON.stringify(value, null, 2) + "\n"),
    putBytes: (rel, bytes) => write(rel, bytes),
    putText: (rel, text) => write(rel, text),
  };
}
