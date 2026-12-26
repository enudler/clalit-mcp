# Changelog

## 2026-12-26

- **A medical list is empty only when Clalit says so**: a page that was not understood could read as "there are none". Lab, record, document and lab-order lists with no rows and no known "no results" mark now say `emptyUnconfirmed: true` (MCP, `--json`, stderr, export; an export keeps the earlier list). Unread rows, an empty later page, missing headings and the like are `LIST_*` errors that name the rule, or `failedHospitals` for one hospital. An empty `{}` from vaccinations or blood type is now an error. A visible `.NoResultsWrapper` that says "לא נמצאו" confirms an empty record or document list.
- **Documents without a PDF are listed**: with `noDocument: true` and no ref. A list where no row has a document action is `LIST_NO_ACTION`.
- **Also**: `truncated` with `morePages` when a page links to further pages that are not read; `expiredLeftOut` on prescriptions; record cells without a heading are kept as `עמודה <n>`.
- **A hospital lab result is never picked at random**: `get_hospital_lab_result` / `hospital-lab-result` used to open the first test that matched a date or a test number. When several match, it now fails with `SEVERAL_TESTS` and lists them; narrow it with `testNumber` / `--test`, the new `section` / `--section`, or `date` / `--date` (which now also narrows a test number). With a date, only that day is searched, and the days around it when that comes back empty. A bare link is unchanged.
- **Export keeps two hospital lab results that look alike**: tests of one day and section without a number, or with the same number, can share a file name, and only the first was saved. The second file's name now ends in a hash of its content; existing names are unchanged.
- **A document the portal says does not exist is not downloaded**: `get_document` now reads the existence check's answer, as `get_record_document` already did: `false`, `0` or `null` is `NO_DOCUMENT`. It could return the document selected before.
- **One failing hospital no longer hides the other hospital summaries**: `list_documents` / `documents` answer with `incomplete: true`, `failedHospitals` and `failedHospitalsAdvice`, by the same rules as the hospital record lists below, and an export keeps the earlier rows of those hospitals.
- **A full page that cannot be split says there may be more**: when a single day fills the portal's 10-row page (documents, and record grids without a pager), or form17 does, the answer says `truncated: true`, `fullPage: true`, `fullDays` (not for form17) and `advice`. An export marks the `list.json` and names it in its README.
- **Lab results: no wrong high/low flags**: `1,234` is no longer read as 1.234. A comma is read as thousands only when the row shows it (a result or limit of 100 or more, and no decimal comma); a number that stays ambiguous, such as a `1,023` specific gravity, keeps its text in `result` with no `value` and no flag. Ranges with only a maximum or only a minimum are now shown (`≤5`, `≥3`) and flagged. Export folders made earlier keep their old detail files: export into a new folder to get corrected values.
- **Lab results: a failed page is an error, not an empty result**: a sign-in page, Clalit's temporary fault or a page that is not recognised (`LAB_DETAIL_SHAPE`) used to come back with no analytes. The PDF can still be downloaded from an unrecognised page that offers one, and an export does so.
- **One failing hospital no longer hides the others**: `list_records` / `records` for `hospital_labs`, `hospital_visits` and `imaging_hospitals` return the other hospitals' rows when one answers with the portal's temporary fault, with `incomplete: true`, `failedHospitals` and `failedHospitalsAdvice`. An export marks the `list.json`, keeps the rows an earlier run had for those hospitals, and names them in its README, `export-errors.json` and log. If every hospital fails, it is still an error, and when the first 3 in the menu fail before any has answered, the others are not asked. Identical rows from two hospitals are now both kept (they used to collapse into one). A `hospital_labs` search that faults now tries the last 60 days before splitting the range, so a hospital that always fails costs 4 requests.

## 2026-12-24

- **A long history that was cut says so**: labs, prescriptions and paged records still stop after 40 pages per search, but when the portal has more, `list_labs`, `list_prescriptions` and `list_records` (and `labs` / `prescriptions` / `records --json`) answer `truncated: true` with `oldestDateRead` and `advice`; `data` is the same list, and a complete answer is unchanged. Without `--json` the CLI prints the advice to stderr. An export marks the `list.json` and names it in its README.
- **Empty referrals list**: a member with no referrals gets an empty list, not `PORTAL_TEMPORARY_FAULT` (the portal hides that text with class `DisplayNone`); a referrals page without rows that does not say it is empty is now `REFERRALS_LIST_SHAPE`.
- **Empty prescriptions list**: a member with no prescriptions gets an empty list again, not `PRESCRIPTIONS_LIST_SHAPE`; the mark is now the portal's real one.
- **A failed page is an error, not "no records"**: every list (labs, prescriptions, lab orders, documents, records, appointments, specializations, Clalit Smile services) now fails with a clear message when Clalit answers with an HTTP error, an unexpected redirect, a sign-in page or its own "temporary fault" text. Several of these used to return an empty list. Doctor search, Clalit Smile clinic search and free slots do the same.
- **Empty lab orders and prescriptions** are accepted only when the page itself says there are none; any other page without rows is a shape error.
- **Export**: a labs list that cannot be read no longer ends the export; it is named in `export-errors.json` and the export's README like the other lists.
- **Cancelling and booking** (appointments and pharmacy visits) report done only once the visits list is proven to have come back: a cancel followed by an error page, an unrelated page, a redirect or an answer with no list used to read as done. A booking or cancel request that times out or gets an unreadable answer now says the outcome is unknown and to check `list_appointments` / `list_pharmacy_visits` before trying again.
- **Docker health check**: the image asks `/healthz` on the sign-in port (`CLALIT_LOGIN_PORT`). Healthy means the server process answers, signed in or not; nothing is sent to Clalit.
- **`/healthz`** (MCP): now returns only `{"ok":true}` (the `clalit` sign-in state is gone), to any host name, also while a sign-in is running.
- **MCP over HTTP**: the sign-in page starts with the server, not on the first sign-in request.

## 2026-12-20

- **Sign-in page** (MCP): **Permanent** comes first. Setting it up takes the app username, password and ID and one SMS code; the new trusted device then signs in to the website by itself, with no CAPTCHA and no second SMS. A trusted computer that was signed out gets **Reconnect** (no CAPTCHA or SMS) and **Forget this computer**. If the device can't sign in, the website sign-in follows as before.
- **Self-healing without a previous session**: a session opened from the trusted device after a sign-out, or right after setup, used to start with no Imperva clearance, so appointments and the keep-alive hit the bot wall. It now collects those cookies with the same headless-browser warm-up the website sign-in uses.
- **Assistant-facing text**: the server instructions, `clalit_login` and the not-signed-in message no longer say every sign-in needs a CAPTCHA and an SMS code.
- **Labs and prescriptions without dates**: `list_labs` and `list_prescriptions` (and `labs` / `prescriptions` in the CLI, and prescriptions in `export`) now ask for 01.01.2000 to today (Israel time) when no date is given; `list_prescriptions` still lists only current prescriptions unless `includeExpired`. They used to show whatever range the session last used, which in a new session (every reconnect) is only the last few months, so they often came back empty.

## 2026-12-18

- **Sign-in page** (MCP): the page first asks how you want to sign in, and shows the choice again once you are signed in: **Temporary**, with a length from 1 hour to "as long as Clalit allows" and the end time shown as you pick, or **Permanent**. Mobile-friendly, light and dark, no script. Every sign-in page (the ID, CAPTCHA and SMS steps too) now shares one look. A length picked on the page counts in every running server, not only the one that served it.
- **Permanent sign-in**: the Clalit app's own sign-in (Azure AD B2C). The app username, password and ID, then one SMS code, register this computer as a trusted device; when nobody is signed in yet, the website sign-in follows with the ID filled in, so it is one flow. The server then refreshes its token headlessly, with no CAPTCHA and no SMS. The password is never saved; `b2c.json` (0600) keeps a device key and no ID. The B2C calls were checked against the live service; setup through the page has not run live yet. The tools still read through the website session, so when Clalit ends it you sign in again; reading through the app's gateway is the next step ([docs/AUTH.md](docs/AUTH.md#permanent-sign-in-azure-ad-b2c)).
- **Transport**: the B2C host is reached only by a B2C request, with no cookies; the pharmacy-booking switch cannot reach it.
- **ID, CAPTCHA and SMS page**: now answers only to loopback host names, as the MCP server's own page already did, so a site rebound to `127.0.0.1` reads nothing. A form with a stale or foreign token is ignored instead of stopping the sign-in for its 30 minutes.
- **Timeouts**: the 30-second limit now covers reading a response's body too, so a body that stops arriving no longer holds every later call.
- **Dates**: `list_documents` / `list_records` (and `documents` / `records` in the CLI) refuse a date that is not `dd.MM.yyyy`, which used to return the portal's first 10 rows without saying so.
- **Login diagnostics**: `login-hops-*.json` keeps each hop's path only, not its query.
- **MCP over HTTP**: `GET /mcp` answers 405 (no SSE stream), as the Streamable HTTP transport expects, instead of 404.
- **Skill**: says plainly that the ID, CAPTCHA and SMS code are typed on the sign-in page, never in the chat.
- **README**: rewritten into the shared MCP README format.

## 2026-12-17

- **Clalit Smile (dental)** (MCP): `list_smile_services` and `search_smile_clinics`, and `kind: smile` on `find_appointment_slots` and `book_appointment` (booking needs `CLALIT_ALLOW_BOOKING=1`, preview then confirmation code, as before). The visit is in `list_appointments` and `cancel_appointment` cancels it. Same appointments application as specialists, so no new host or switch. The portal offers each member their own services (not every member gets a hygienist) and refuses a search while the member holds a visit of that kind.
- **Appointments**: `find_appointment_slots` now gives a specialist's clinic address and phone; `list_appointments` no longer returns one empty visit for a member with none; a refusal from the portal reads as its message, without the dialog's close button.
- **Cookies**: a host can no longer set a cookie for another host (only for itself or a parent domain, as a browser allows).
- **Debug folder** (`CLALIT_DEBUG_DIR`): no longer gets the page that signs the member into the appointments application, nor anything else that signs in elsewhere.
- **Pharmacy visits** (MCP), off unless `CLALIT_ALLOW_PHARMACY=1`: `search_pharmacies`, `find_pharmacy_slots` and `list_pharmacy_visits`, and, with `CLALIT_ALLOW_BOOKING=1` too, `book_pharmacy_visit` and `cancel_pharmacy_visit` (preview, then confirmation code). A visit is a booked time at a Clalit pharmacy, not a medicine order. The appointments application hands over to a separate booking service, so these calls also go to `clalitmyvisit.clalit.co.il` and `central.qnomy.com`; the transport sends those hosts no cookies and keeps none of theirs. Checked against the live service, a booking and its cancellation included.

## 2026-11-02

- **Documents**: `documents` / `document` (CLI) and `list_documents` / `get_document` (MCP) read visit summaries (סיכומי ביקור רפואה יועצת), hospital summaries (סיכומים מבתי חולים, searched per hospital), medical approvals (אישורים רפואיים) and Form 17 (התחייבויות) with their PDFs; a search that fills the portal's 10-row page is split by date until every row is found. Ported from [tadnir/clalit-mcp](https://github.com/tadnir/clalit-mcp) by Michael Tadnir.
- **Records**: `records --source` / `record-document` (CLI) and `list_records` / `get_record_document` (MCP) read the portal's grid pages as they are shown, keyed by their Hebrew headers: diagnoses, sensitivities, chronic medications, medicines purchased (since 08.2008, pager walked), medication approvals, imaging reports from clinics, Clalit hospitals and external institutes (with the report PDF), hospital visits, hospital labs (with every draw's result page, read with the lab-detail parser), general referrals (last year only, with the PDF) — the page the roadmap had as "blocked" — plus upcoming appointments (home page), the portal's personalised recommendations (Measures), and vaccinations and blood type from the endpoints the portal's React pages read. Built from a `tools/sitemap.mts` map of a live account and `tools/dump-page.mts` dumps of its pages and bundles.
- **`export`**: the document and record sources too — `documents/<source>/` and `records/<source>/` with `list.json` and `files/*.pdf`; `--no-documents` skips every PDF and keeps the lists.
- **Session**: a saved session now records its last use (`lastUsedAt`), so a fresh process measures idleness from there and not from the sign-in — a session a keep-alive had held for 30+ minutes was being refused.
- **`keep-alive`** (CLI): holds the session open from a second terminal while `export` or the sitemap runs; the portal drops an idle session after ~10 minutes.
- **MCP server**: sign-in and keep-alive live in the server. The keeper ends a session only when the portal demands a sign-in (`ReauthenticationRequired`); a network error or an Imperva hiccup while opening or checking a saved session keeps `session.json` and retries on the next round, and `checkSession()` reports a 5xx as a retryable `UpstreamError`, not a sign-out. `clalit_login` returns a link to a sign-in page the server serves on `localhost:8765` (ID, CAPTCHA and SMS code are typed there, never in the chat, with a chosen session length of 1 hour to 1 week); the session is kept alive with `RefreshSession.aspx` while the server runs; `clalit_session_status`, `clalit_logout`. A session from the CLI is shared. Also from tadnir/clalit-mcp. The `login` pages use relative links, so they also work behind a path prefix ([docs/HOSTING.md](docs/HOSTING.md)).
- **`tools/sitemap.mts`**: a GET-only, paced walk over the signed-in portal that records which pages an account has and their shapes (titles, form field names, dropdown labels, grid headers — never a value), for building new readers from evidence; `--raw` keeps the HTML privately.

## 2026-10-22

- **`export`**: a lab result the portal offers no PDF for is skipped (counted in the README), no longer filed in `export-errors.json`; on a first run it costs no request. `NO_DOCUMENT` has a message of its own.
- **`login --browser`**: sign in in your own Chrome (permanent password or SMS; CAPTCHA by hand) and hand the signed-in cookies to the CLI, checked with one labs-list request before `session.json` is written; the browser's user agent stays with the session. `--keep-open` leaves the window open after the CLI exits. `--record` writes a value-free record of the sign-in's request shapes for building a browserless sign-in.

## 2026-10-21

- **`export`**: everything the client reads into one folder — labs (every result and its PDF), prescriptions, lab orders — with a `README.md` data dictionary for assistants, `export-errors.json`, `CLAUDE.md`/`AGENTS.md`; paced, resumable into the same folder, stops cleanly on an ended session. Layout modeled on Health Records Export for Maccabi.
- **Labs parsers read the live pages.** `LabsTestList.aspx` rows are date | lab section | referring doctor | test number | "הצגה": the section is now the row's name (it was the link's text) and `doctor`/`testNumber` are kept. `LabTestDetails.aspx` is read from its real grid (`tr[trtype=labData]`): one analyte per row with the shown `result`, its leading `value`, `units` or a `qualifier` (Negative), the reference range from the bar (`referenceRange`, `rangeMin`, `rangeMax`), a `flag` (L/H) computed as the page's own script does, `turnaround`, Clalit's `explanation`, and the opaque `compare` link; the lab's remarks become `notes`; microbiology results come from their own grid; the sample's `date`/`time` and the `testNumber` are read from the header, the member's name and ID are not. The old column heuristic had read the range bar's numbers as rows and the explanation's close button as units. Fixtures are now the live layouts (redacted captures), plus `lab-detail-micro.html`.

## 2026-10-05

- Public repo cleanup: agent skill, docs, CI, GitHub-only install (no npm publish).
- **CLI + MCP only** — `@clalit/core` stays a private workspace package, not a public SDK.
- **Reads:** prescriptions list + issue status; lab orders list + detail (fixtures; no PDFs).
- **Login:** browser-only loopback `login` (CAPTCHA + SMS OTP); CAPTCHA/WebForms fixes, OTP diagnostics, session save race fix.
- **Still out:** `MedicalReferrals.aspx`, prescription/lab-order PDFs.

## 0.1.0 — 2026-09-29

- Initial scaffold: `@clalit/core`, `@clalit/cli`, `@clalit/mcp`.
- Labs MVP: `listLabs`, `getLabResult`, `getLabDocument` (WebForms HTML fixtures).
- Interactive login (CAPTCHA + SMS OTP); live verify on a residential machine.
- Roadmap notes for מרשמים / הפניות (no invented endpoints).
