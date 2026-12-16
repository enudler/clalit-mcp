#!/usr/bin/env node
import { setRefSigningKey } from "@clalit/core";
import { runCli } from "./cli.js";
import { loadRefKey } from "./store.js";

setRefSigningKey(await loadRefKey());
const args = process.argv.slice(2);
if (args[0] === "mcp") {
  const { runMcp } = await import("../../mcp/src/main.js");
  process.exitCode = await runMcp(args.slice(1));
} else {
  process.exitCode = await runCli(args);
}
