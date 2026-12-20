import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "./server.js";
import { SessionManager } from "./session.js";
import { setClientSource, setGatewaySource, setReauthRecovery } from "./tools.js";

const empty = { type: "object" as const, properties: {} };

/** Starts the one kept-alive Clalit session every tool call goes through. */
export async function startSession(): Promise<SessionManager> {
  const session = new SessionManager();
  await session.start();
  setClientSource(() => session.client());
  setGatewaySource((fn) => session.useGateway(fn));
  setReauthRecovery(() => session.keeper.reestablishNow());
  return session;
}

export function createSessionServer(session: SessionManager): Server {
  return createMcpServer({
    instructions:
      "When a tool says the user must sign in, call clalit_login and give the user the link it returns; the user signs in on that page. Never ask for the ID, passwords or codes in the chat.",
    tools: [
      {
        name: "clalit_login",
        description:
          "Get the link where the user signs in to Clalit: Permanent (this machine becomes a trusted device that signs in by itself) or Temporary (ID, CAPTCHA and SMS code). Everything is typed on that page, never in the chat. Returns the current status when already signed in.",
        inputSchema: empty,
      },
      {
        name: "clalit_session_status",
        description: "Whether this server is signed in to Clalit, since when, until when, and the sign-in link when it is not.",
        inputSchema: empty,
      },
      {
        name: "clalit_logout",
        description: "Sign out of Clalit here: forget the saved session.",
        inputSchema: empty,
      },
    ],
    async call(name) {
      if (name === "clalit_login") {
        const status = await session.status();
        if (status.state === "signed_in") return { ...status, message: "Already signed in." };
        return {
          ...status,
          message: `Ask the user to open ${status.signInUrl} and sign in there, then try the request again.`,
        };
      }
      if (name === "clalit_session_status") return session.status();
      if (name === "clalit_logout") {
        const hadDevice = await session.hasDevice();
        await session.signOut();
        return {
          state: "signed_out",
          message: hadDevice
            ? "Signed out; the saved session is gone. A trusted device is still set up, so the next request reconnects on its own. To fully disconnect, forget this computer on the sign-in page."
            : "Signed out; the saved session is gone.",
        };
      }
      return undefined;
    },
  });
}

export async function startStdioServer(): Promise<void> {
  const session = await startSession();
  const transport = new StdioServerTransport();
  transport.onclose = () => session.stop();
  await createSessionServer(session).connect(transport);
}
