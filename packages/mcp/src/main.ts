import { startHttpServer } from "./http.js";
import { startStdioServer } from "./stdio.js";

export async function runMcp(args: string[]): Promise<number> {
  if (args.includes("--http")) await startHttpServer();
  else await startStdioServer();
  return 0;
}
