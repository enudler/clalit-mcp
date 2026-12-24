# Clalit Health MCP

Lets an AI assistant read your Clalit Health Services records, and those of the family members your account links to, and find, book and cancel appointments.
Unofficial. Not affiliated with Clalit. Not a substitute for the official portal or for clinical advice.

Based on [netanelavr/clalit-mcp](https://github.com/netanelavr/clalit-mcp), which is read-only and own-record only by design. Family members, appointments, dental and pharmacy visits are added here. Documents, records and the in-server sign-in are ported from [tadnir/clalit-mcp](https://github.com/tadnir/clalit-mcp) by Michael Tadnir.

## What it does

- Reads lab results (with the original PDFs), prescriptions and their pharmacy status, and lab orders.
- Reads documents (visit summaries, hospital summaries, medical approvals, Form 17) and records (diagnoses, sensitivities, medications, imaging reports, hospital visits and labs, referrals, vaccinations, blood type and more).
- Acts for a linked family member (a child) when you name them.
- Finds free appointment slots (family clinic, specialists, Clalit Smile dental) and, when you turn it on, books and cancels them.
- Books and cancels pharmacy visits (a time slot at a Clalit pharmacy, not a medicine order), when you turn it on.
- A CLI exports everything into one folder for you to keep.

Example prompts:
- "Read my Clalit lab results from the last year and summarize anything out of range."
- "List my active prescriptions."
- "Find a free slot with a dermatologist in Haifa next month for my son."

## How it runs

| Mode | Runs on | Transport | Who signs in | Use it when |
|---|---|---|---|---|
| Local | your computer, started by your AI app | stdio | you, on a sign-in page on your machine | one person, one computer |
| Hosted | a server you run (Docker) | Streamable HTTP at `POST /mcp` | clients: a static bearer token (`CLALIT_MCP_TOKEN`). Clalit: you, on the sign-in page behind your own access proxy | several apps, an always-on session |

Supports both. Locally, the Clalit session and everything else stay in `~/.config/clalit-mcp/` on your computer. Hosted, they live in the container's `/data` volume, and every token holder reads the account that last signed in on the sign-in page. This project has no backend of its own and collects nothing, but whatever a tool returns goes to your AI app's provider.

Clalit sits behind Imperva, which blocks datacenter and most cloud IPs (Error 16). Run it on a residential connection.

## Install

### Local (stdio)

Requirements: Node 22 or newer (`.nvmrc`; CI runs 22 and 24), git, and a residential network. It runs from a checkout through `tsx`; there is no npm package.

```sh
git clone https://github.com/enudler/clalit-mcp.git
cd clalit-mcp
npm install
npm test
```

Claude Code:

```sh
claude mcp add clalit -- /absolute/path/to/clalit-mcp/node_modules/.bin/tsx /absolute/path/to/clalit-mcp/packages/cli/src/main.ts mcp
```

Add `-e CLALIT_ALLOW_BOOKING=1` (and `-e CLALIT_ALLOW_PHARMACY=1`) before `--` to turn on the switches below.

Claude Desktop: edit `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS). Use absolute paths: an app started from the Dock does not see `nvm` or your shell's `PATH` (`which node` gives the node path). Quit Claude fully (Cmd+Q) and reopen.

```json
{
  "mcpServers": {
    "clalit": {
      "command": "/absolute/path/to/node",
      "args": [
        "/absolute/path/to/clalit-mcp/node_modules/.bin/tsx",
        "/absolute/path/to/clalit-mcp/packages/cli/src/main.ts",
        "mcp"
      ]
    }
  }
}
```

Cursor and other clients:

```json
{
  "mcpServers": {
    "clalit": {
      "command": "npx",
      "args": ["tsx", "packages/cli/src/main.ts", "mcp"],
      "cwd": "/absolute/path/to/clalit-mcp"
    }
  }
}
```

Run one server process per Clalit session. Two servers (or a server and a CLI `export`) on the same session file can switch the family member under each other's calls.

Agent skill (for agents that run shell commands): `npx skills add enudler/clalit-mcp`, or give the agent `https://raw.githubusercontent.com/enudler/clalit-mcp/main/skills/clalit-mcp/SKILL.md`.

### Hosted (Docker)

`Dockerfile` and `compose.yaml` run `clalit-mcp mcp --http`. Each push to `main` that passes CI publishes `ghcr.io/enudler/clalit-mcp:latest`; the example compose builds from source instead. The example stack expects Traefik and an external Docker network `proxy-network`, and publishes no port.

```sh
cp .env.example .env    # then set the values below
docker compose up -d --build
```

The image has a health check that asks `/healthz` on the sign-in port: healthy means the server answers, signed in or not, and nothing is sent to Clalit.

Set in `.env`:
- `CLALIT_MCP_TOKEN`: the bearer token, 32 characters or more (`openssl rand -hex 32`). The server will not start without it.
- `CLALIT_LOGIN_DOMAIN`: the host name your reverse proxy serves the sign-in page on. The page answers to that host name only.
- `CLALIT_ALLOW_BOOKING`, `CLALIT_ALLOW_PHARMACY`, `CLALIT_SESSION_LENGTH` if you want other than the defaults (off, off, `1d`).

The sign-in page has no login of its own. Put forward authentication or an access proxy, limited to you, in front of its route before you expose it. Whoever can open it can sign you out, or sign in with their own ID, after which every token holder reads that account.

Connect a client: point a gateway on the same Docker network at `http://clalit-mcp:3000/mcp` with `Authorization: Bearer <CLALIT_MCP_TOKEN>`. It is `POST` only and stateless, so a gateway can call it without an MCP session id. There is no OAuth, so Claude's custom connector cannot use it directly. A client that can send a header and reach the port can:

```sh
claude mcp add --transport http clalit http://<host>:3000/mcp --header "Authorization: Bearer <CLALIT_MCP_TOKEN>"
```

Then open `https://<CLALIT_LOGIN_DOMAIN>/` and sign in. [docs/HOSTING.md](docs/HOSTING.md) has the details, and a stdio-proxy setup without Docker.

### CLI (no AI app)

```sh
npx tsx packages/cli/src/main.ts help
npx tsx packages/cli/src/main.ts login
npx tsx packages/cli/src/main.ts labs --json
npx tsx packages/cli/src/main.ts lab --ref <token-from-labs> --json
npx tsx packages/cli/src/main.ts lab-document --ref <token> --out result.pdf
npx tsx packages/cli/src/main.ts prescriptions --json
npx tsx packages/cli/src/main.ts lab-orders --json
npx tsx packages/cli/src/main.ts lab-order --ref <token-from-lab-orders> --json
npx tsx packages/cli/src/main.ts documents --source visit_summaries --json   # or hospital_summaries | medical_approvals | form17
npx tsx packages/cli/src/main.ts document --ref <token-from-documents> --out summary.pdf
npx tsx packages/cli/src/main.ts records --source diagnoses --json         # see list_records below for every source
npx tsx packages/cli/src/main.ts hospital-lab-result --link <link-from-hospital_labs-row> --hospital <its-context.value> --json
npx tsx packages/cli/src/main.ts record-document --ref <token-from-records> --out report.pdf
npx tsx packages/cli/src/main.ts export --out ~/health
```

Every read takes `--member <first name>` for a linked family member. The CLI only reads; it does not book. All commands are in [docs/CLI.md](docs/CLI.md).

`export` writes one folder (`./clalit-export-<today>/`, or under `--out`): labs (one JSON per result, plus its PDF), prescriptions, lab orders, documents and records with their PDFs, and a `README.md` that describes each folder for an AI assistant. `--from`/`--to` (`dd.MM.yyyy`) filter labs only, `--no-documents` skips the PDFs, and a rerun skips what it already has. The folder is not encrypted. The layout follows [Health Records Export for Maccabi](https://github.com/RoniRachmani/health-records-export-for-maccabi); [liberate-labs](https://github.com/Urigo/liberate-labs) can load it into SQLite.

## Sign in

You sign in on a sign-in page, never in the chat. Never paste your ID, a password, the CAPTCHA or an SMS code into the chat, and never give the agent your session file.

- From the AI app: when a tool says nobody is signed in, the assistant calls `clalit_login` and gives you a link (locally `http://localhost:8765/`; hosted, `CLALIT_LOGIN_URL`). The page first asks how you want to sign in:
  - **Permanent** (first on the page): your Clalit app username, password and ID, then the app's SMS code, register this computer as a trusted device, the way the Clalit app remembers your phone. It then signs in to the website by itself, now and whenever Clalit ends the session: no CAPTCHA and no more SMS codes. The password is not saved. After a sign-out the page offers **Reconnect**, or **Forget this computer** ([docs/AUTH.md](docs/AUTH.md#permanent-sign-in-azure-ad-b2c)).
  - **Temporary**: your ID, the CAPTCHA and an SMS code, for 1 hour to 1 week, or as long as Clalit allows. The end time shows as you pick.
- From the CLI: `login` opens the same steps on a loopback page. `login --browser` opens your own Chrome at Clalit's sign-in page instead (Node 22+). There you can use your permanent password, so no SMS, and the signed-in cookies become the session ([docs/AUTH.md](docs/AUTH.md)).

The session is a cookie jar in `session.json` (mode `0600`) in the config folder. The server and the CLI share it. The portal drops a session after about ten idle minutes. While the MCP server runs, it pings the portal every 4 minutes, checks a signed-in page every 20 minutes, and signs out when the length you picked runs out. A session made with the CLI lasts `CLALIT_SESSION_LENGTH` (1 day unless set).

Sign out with `clalit_logout`, the "Sign out" button on the sign-in page, or `npx tsx packages/cli/src/main.ts logout`.

## Configuration

| Variable | Default | What it does |
|---|---|---|
| `CLALIT_ALLOW_BOOKING` | off | `1` turns on booking and cancelling (see below). |
| `CLALIT_ALLOW_PHARMACY` | off | `1` turns on the pharmacy visit tools (see below). |
| `CLALIT_SESSION_LENGTH` | `1d` | `1h`, `6h`, `12h`, `1d`, `2d`, `1w` or `max`: the length applied after a sign-in until you pick one on the page, and the length of a CLI sign-in (`max` on a trusted computer). Any other value stops the server at start. |
| `CLALIT_CONFIG_DIR` | `$XDG_CONFIG_HOME/clalit-mcp`, else `~/.config/clalit-mcp` | Where the session, the ref-signing key, the session end time and login diagnostics are kept (mode `0700`). `/data` in the container. |
| `CLALIT_LOGIN_HOST` | `127.0.0.1` | Address the sign-in page listens on. |
| `CLALIT_LOGIN_PORT` | `8765` | Its port. Locally, a free port is used if this one is taken. |
| `CLALIT_LOGIN_URL` | `http://localhost:<port>/` | The sign-in link handed out, when the page sits behind a reverse proxy. When set, the page starts with the server (with `--http` it always does) and answers only to that URL's host, except `/healthz`. |
| `CLALIT_MCP_TOKEN` | none | `mcp --http` only: the bearer token, 32+ characters. Required. |
| `CLALIT_MCP_HOST` | `127.0.0.1` | `mcp --http` only: listen address (`0.0.0.0` in the compose file). |
| `CLALIT_MCP_PORT` | `3000` | `mcp --http` only: port. |
| `CLALIT_LOGIN_DOMAIN` | none | `compose.yaml` only: the sign-in page's host name; compose builds `CLALIT_LOGIN_URL` from it. |
| `CLALIT_DEBUG_DIR` | unset | Writes every portal response body there (mode `0600`) for debugging parsers. The files hold health records: keep the folder private and delete it after. |
| `CHROME_PATH` | Chrome, Chromium or Edge at its usual macOS, Linux or Windows path | The browser `login --browser` opens. |
| `CLALIT_BROWSER_ARGS` | unset | Extra browser flags for `login --browser`, space-separated (tests use `--headless=new`). |

Risky switches, both off by default:
- `CLALIT_ALLOW_BOOKING=1` adds `book_appointment` and `cancel_appointment`, and, with the pharmacy switch, `book_pharmacy_visit` and `cancel_pharmacy_visit`. These change real appointments. Without it these tools are not listed and are refused if called.
- `CLALIT_ALLOW_PHARMACY=1` adds the five pharmacy tools. They sign the family member in at Clalit's pharmacy booking service (Q-nomy MyVisit), so they also talk to `clalitmyvisit.clalit.co.il` and `central.qnomy.com`, which is not a Clalit host. Those hosts get none of the portal's cookies, and the token the hand-over buys is used for one call and never saved or logged.

Both need exactly `1`.

## Tools

29 tools in total; 22 with both switches off. Every tool except `list_family_members` and the three `clalit_*` tools takes an optional `member`, a first name from `list_family_members`; without it the call is for the person who signed in. A `ref` or `link` works only with the `member` it was listed for.

| Tool | What it does | Changes anything? |
|---|---|---|
| `list_labs` | Lab history, optional `fromDate`/`toDate` | No |
| `get_lab_result` | One lab result, by `ref` from `list_labs` | No |
| `get_lab_document` | The original lab PDF (base64) | No |
| `list_prescriptions` | Prescriptions, optional dates and `includeExpired` | No |
| `get_prescription_issue_status` | Pharmacy issue status of one medicine row | No |
| `list_lab_orders` | Lab orders (referrals for lab tests) | No |
| `get_lab_order` | One lab order's detail | No |
| `list_documents` | Visit summaries, hospital summaries, medical approvals or Form 17 (`source`), optional `dd.MM.yyyy` dates | No |
| `get_document` | A document's original PDF (base64) | No |
| `list_records` | One record source: diagnoses, sensitivities, chronic_medications, medicines_purchased, medication_approvals, imaging_clinics, imaging_hospitals, imaging_external, hospital_visits, hospital_labs, referrals, appointments, recommendations, vaccinations, blood_type | No |
| `get_record_document` | The PDF of an imaging report or referral | No |
| `get_hospital_lab_result` | One hospital lab result page | No |
| `list_family_members` | First names of the people the account can act for | No |
| `list_appointments` | Upcoming appointments | No |
| `list_specializations` | Specialist professions bookable online | No |
| `search_doctors` | Specialists by profession and city | No |
| `list_smile_services` | Clalit Smile (dental) services the member can book | No |
| `search_smile_clinics` | Clalit Smile clinics in a city's area for one service | No |
| `find_appointment_slots` | Free slots: `kind` family, specialist or smile | No |
| `book_appointment` | Books one slot: a preview call returns a summary and a one-time code, a second call with the code books | Books a real appointment; off unless `CLALIT_ALLOW_BOOKING=1` |
| `cancel_appointment` | Cancels one upcoming appointment, same two calls | Cancels a real appointment; off unless `CLALIT_ALLOW_BOOKING=1` |
| `search_pharmacies` | Pharmacies that take booked visits, by name or city | No; off unless `CLALIT_ALLOW_PHARMACY=1` |
| `find_pharmacy_slots` | Free times at one pharmacy | No; off unless `CLALIT_ALLOW_PHARMACY=1` |
| `list_pharmacy_visits` | Upcoming pharmacy visits (not in `list_appointments`) | No; off unless `CLALIT_ALLOW_PHARMACY=1` |
| `book_pharmacy_visit` | Books a pharmacy visit, same two calls | Books a real visit; needs both switches |
| `cancel_pharmacy_visit` | Cancels a pharmacy visit, same two calls | Cancels a real visit; needs both switches |
| `clalit_login` | The sign-in link, or the status when signed in | Starts the local sign-in page |
| `clalit_session_status` | Signed in or not, since and until when | No |
| `clalit_logout` | Signs out | Deletes the saved session |

Booking a specialist is not yet verified against the live portal: read the preview, and check `list_appointments` afterwards. Parameters are in [docs/MCP.md](docs/MCP.md).

Pharmacy visits: `search_pharmacies` with a city or part of a name, in Hebrew; `find_pharmacy_slots` for one pharmacy; `book_pharmacy_visit` (preview, then the code); `list_pharmacy_visits` shows it; `cancel_pharmacy_visit` cancels it the same two-call way. If the booking service asks for a CAPTCHA, the tool stops and says so.

## Security and privacy

- Reads only your own Clalit account and the family members Clalit Online already lets you act for. A `member` that is not one of the portal's family tabs is refused. Never use it on anyone else's record.
- The client's own requests go only to Clalit's portal (`e-services.clalit.co.il`, `accessibility.clalit.co.il`), plus the two pharmacy booking hosts when `CLALIT_ALLOW_PHARMACY=1`. At sign-in, when Playwright is installed (it is in the Docker image), a headless Chromium opens Clalit's login page once to collect its bot-defense cookies. That page loads whatever the portal itself includes.
- Stored on disk, not encrypted, in the config folder (mode `0700`): `session.json` (cookies, `0600`), `ref-key` (signs the refs the tools hand out), `session-limit.json`, `b2c.json` (permanent sign-in's device key, `0600`, no ID or password), and redacted login diagnostics (field names, paths and cookie names, never values). The ID, CAPTCHA and SMS code are not saved. An `export` folder holds health records in plain files, and `CLALIT_DEBUG_DIR`, when you set it, saves whole pages, including the ones that show your name and ID.
- Writes: off by default; each one is a preview, then a second call with a single-use code bound to the same tool, arguments and family member, valid 10 minutes. The code passes through the model, so also set the write tools to ask before running in your client (they are marked destructive), and never enable booking where tools are auto-approved.
- Hosted: clients send a static bearer token, compared in constant time; there is no OAuth and no rate limit. A leaked token reads the signed-in account and its family members for as long as the session lives, so keep `CLALIT_SESSION_LENGTH` short. The sign-in page answers only to its own host name and every form carries a token, but it has no login: it needs your access proxy.
- Never: pays, changes your profile, requests prescriptions, solves a CAPTCHA, bypasses Imperva, or keeps your ID or password.
- Report a security issue privately: Security → Report a vulnerability ([SECURITY.md](SECURITY.md)). Never put real records, cookies or IDs in an issue.

## Development

```sh
npm install
npm test            # vitest
npm run typecheck
npm run check       # both, as CI runs them
```

There is no lint step. [CONTRIBUTING.md](CONTRIBUTING.md) has the rules for fixtures and the changelog, and [docs/LIVE-VERIFY.md](docs/LIVE-VERIFY.md) the first live check on a residential machine.

Mapping the portal for new readers (needs a signed-in session):

```sh
npx tsx tools/sitemap.mts --out ./clalit-sitemap          # sitemap.json: which pages your account has and what they are made of
npx tsx tools/sitemap.mts --out ./clalit-sitemap --raw    # also keeps each page's HTML under raw/, which is private
```

It is a GET-only, paced walk over the portal's own links. `sitemap.json` records titles, headings, form field names, dropdown labels and grid headers, never a value. `--raw` pages hold your records. See [docs/API-SOURCES.md](docs/API-SOURCES.md).

## License

MIT ([LICENSE](LICENSE)). Unofficial. Not affiliated with Clalit Health Services.
