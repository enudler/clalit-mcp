# Hosting one long-lived copy

Run locally, the session lives only as long as your MCP client keeps the server running. To keep one session alive across days and share it between several clients, run a single copy of the stdio server on an always-on machine at home and put a stdio-to-HTTP MCP proxy in front of it.

Assume none of this is reachable from the internet. Keep it on your home network or a private VPN.

```
MCP clients ──Bearer token──► MCP proxy ──stdio──► clalit-mcp   (one process, started once)
browser ──your own sign-in──► reverse proxy ──► clalit-mcp sign-in page (CLALIT_LOGIN_PORT)
```

## The proxy

Any proxy that starts the stdio server once and shares that one process between clients works, for example [TBXark/mcp-proxy](https://github.com/TBXark/mcp-proxy). Give each client its own bearer token so you can cut one off without touching the others:

```json
{
  "mcpProxy": { "addr": ":9090", "name": "mcp-proxy", "type": "streamable-http" },
  "mcpServers": {
    "clalit": {
      "command": "npx",
      "args": ["tsx", "packages/cli/src/main.ts", "mcp"],
      "env": {
        "CLALIT_CONFIG_DIR": "/data/clalit",
        "CLALIT_LOGIN_HOST": "0.0.0.0",
        "CLALIT_LOGIN_URL": "https://mcp.example.com/clalit/login/"
      },
      "options": { "authTokens": ["<random token for client A>", "<random token for client B>"] }
    }
  }
}
```

Run the proxy from the repository root (or set the working directory), on a residential connection: Clalit turns datacenter IPs away.

## The sign-in page

With `CLALIT_LOGIN_URL` set, the page starts with the server and every "please sign in" answer links to that URL. Route it through a reverse proxy that puts your own sign-in in front (for example forward authentication), either at the root of a host name or under a path. Its links and forms are relative, so under a path, strip the prefix in the reverse proxy and give `CLALIT_LOGIN_URL` with the trailing slash (`https://mcp.example.com/clalit/login/`).

Inside a container, `CLALIT_LOGIN_HOST=0.0.0.0` lets the reverse proxy reach it; don't publish that port anywhere else.

## Clients and accounts

The bearer tokens decide who may call the tools. The Clalit session decides whose records they read. There is no link between the two: every token holder reads the account that last signed in on the page. Removing a token cuts that client off without signing anyone out of Clalit, and no client ever holds Clalit credentials.

For a second person, run a second copy with its own `CLALIT_CONFIG_DIR`, its own tokens and its own sign-in host, limited to them. The stdio server cannot tell which client is calling, so one copy per account is also what keeps one account's records out of another's session.

## Built-in HTTP mode (container)

`clalit-mcp mcp --http` serves the same tools without a stdio proxy. `Dockerfile` and `compose.yaml` run it; `.env.example` lists the settings. Each push to `main` that passes CI publishes `ghcr.io/enudler/clalit-mcp:latest`; the example compose file builds from source.

```
gateway or MCP client ──Bearer token──► http://clalit-mcp:3000/mcp   (private Docker network, no published port)
browser ──access proxy (your own sign-in)──► reverse proxy ──► clalit-mcp:8765   (sign-in page)
```

1. `cp .env.example .env`, then set:
   - `CLALIT_MCP_TOKEN`: the bearer token, 32 characters or more (`openssl rand -hex 32`). The server does not start without it.
   - `CLALIT_LOGIN_DOMAIN`: the host name your reverse proxy serves the sign-in page on. The page answers to that host name only.
   - `CLALIT_ALLOW_BOOKING`, `CLALIT_ALLOW_PHARMACY` and `CLALIT_SESSION_LENGTH` if you want other than the defaults (booking off, pharmacy visits off, 1 day).
2. `docker compose up -d --build`, on a residential connection.
3. Point the gateway at `http://clalit-mcp:3000/mcp` with `Authorization: Bearer <CLALIT_MCP_TOKEN>`. It is `POST` only and stateless, so a gateway can call it without an MCP session id.
4. Open `https://<CLALIT_LOGIN_DOMAIN>/` and sign in.

What the example compose file assumes, and what you must supply:

- **An external Docker network** (`proxy-network`) shared with your reverse proxy and gateway. The stack publishes no port: nothing reaches `:3000` or `:8765` except through that network. Outside a container the server listens on `127.0.0.1`; set `CLALIT_MCP_HOST` to change that.
- **Traefik**, through the labels. They use the plain `web` entrypoint, which fits a tunnel that ends TLS in front of Traefik. Without one, switch to your TLS entrypoint.
- **Access control in front of the sign-in page. This is required and the stack does not provide it.** The page has no login of its own: whoever can open it can sign everyone out, start a sign-in, or sign in with their own ID, after which every token holder reads that account. Put forward authentication or an access proxy (limited to you) on that route before exposing it.

### Booking

`book_appointment`, `cancel_appointment`, `book_pharmacy_visit` and `cancel_pharmacy_visit` exist only with `CLALIT_ALLOW_BOOKING=1`. Each takes a preview call and then a call with a one-time code, but the code passes through the model: text in a document or a portal page could talk a model into previewing and confirming on its own. The real barrier is the client's approval prompt, so turn booking on only where the client or gateway asks the user before running these four tools (they are marked destructive), and never where tools are auto-approved.

### The token and the session

A leaked token reads the signed-in account, and its linked family members, for as long as the session lives. Keep `CLALIT_SESSION_LENGTH` short unless you accept that (`max` asks for as long as Clalit allows).
