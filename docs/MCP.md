# MCP

`npx tsx packages/cli/src/main.ts mcp` runs the stdio server. Client setup is in the [README](../README.md#install).

## Tools

Every tool except `list_family_members` and the three `clalit_*` tools takes an optional `member`: a first name from `list_family_members`. Without it the call is for the person who signed in. A `ref` or `link` works only with the `member` it was listed for.

1. `list_labs`: optional `fromDate` / `toDate`
2. `get_lab_result`: required `ref` from `list_labs`
3. `get_lab_document`: required `ref`; returns a base64 PDF
4. `list_prescriptions`: optional `fromDate` / `toDate` / `includeExpired`
5. `get_prescription_issue_status`: required `ref` of one medicine row, from `list_prescriptions`' `next` (read status only)
6. `list_lab_orders`: lab orders (הפניות לבדיקות מעבדה); not MedicalReferrals
7. `get_lab_order`: required `ref` from `list_lab_orders`; no PDF
8. `list_documents`: required `source` (`visit_summaries`, `hospital_summaries`, `medical_approvals`, `form17`), optional `fromDate` / `toDate`
9. `get_document`: required `ref` from `list_documents`; returns a base64 PDF
10. `list_records`: required `source` (`diagnoses`, `sensitivities`, `chronic_medications`, `medicines_purchased`, `medication_approvals`, `imaging_clinics`, `imaging_hospitals`, `imaging_external`, `hospital_visits`, `hospital_labs`, `referrals`, `appointments`, `recommendations`, `vaccinations`, `blood_type`), optional `fromDate` / `toDate`; rows keyed by the portal's Hebrew headers (the API-backed sources by the portal's field names)
11. `get_record_document`: required `ref` from `list_records` (imaging reports, referrals); returns a base64 PDF
12. `get_hospital_lab_result`: one of a `hospital_labs` row's `links` as `link`, or the row's `hospital` (its `context.value`) with `testNumber` or `date`, and optionally `section`; the draw's analytes. When several tests match what was given, none is opened (`SEVERAL_TESTS`) and the message lists them
13. `clalit_login`: the sign-in link, or the status when already signed in
14. `clalit_session_status`: `state` (`signed_in`, `signed_out`, `expired`), `signedInAt`, `endsAt`, `lastCheckedAt`, `lastError`, and `signInUrl` when not signed in
15. `clalit_logout`: forgets the saved session
16. `list_family_members`: first names of the people the account can act for
17. `list_appointments`: upcoming visits, from the appointments application
18. `list_specializations`: specialist professions the portal books online
19. `search_doctors`: required `specialization`, optional `city` / `doctorName`
20. `find_appointment_slots`: required `kind`: `family` (the member's family or pediatric clinic), `specialist` (with `specialization` + `doctor`) or `smile` (a Clalit Smile dental clinic, with `service` + `clinic`); optional `city`, `date`
21. `book_appointment`: only with `CLALIT_ALLOW_BOOKING=1`. `kind`, `date`, `time`, optional `doctor` / `visitType` / `specialization` / `service` / `clinic`; the first call previews and returns a confirmation code, a second call with `confirmation` books
22. `cancel_appointment`: only with `CLALIT_ALLOW_BOOKING=1`. `date`, `time`, optional `doctor`; preview, then `confirmation`
23. `list_smile_services`: the Clalit Smile (dental) services the member can book online; they differ by member
24. `search_smile_clinics`: required `service`, optional `city` (the member's home city when omitted) / `page`; clinics in the city's area, nearest first, with address, phone and next free date. Slots and booking go through 20–21 with `kind: smile`; cancelling is 22 as usual
Pharmacy visits (25–29) exist only with `CLALIT_ALLOW_PHARMACY=1`: they sign the member in at a booking service outside Clalit's own hosts.

25. `search_pharmacies`: required `query` (part of a pharmacy's name, or a city, in Hebrew); optional `page`
26. `find_pharmacy_slots`: required `pharmacy` (a name from `search_pharmacies`), optional `city` (when the name is used in several) and `date`
27. `list_pharmacy_visits`: upcoming booked pharmacy visits; they are not in `list_appointments`
28. `book_pharmacy_visit`: also needs `CLALIT_ALLOW_BOOKING=1`. `pharmacy`, `date`, `time`, optional `city`; preview, then `confirmation`
29. `cancel_pharmacy_visit`: also needs `CLALIT_ALLOW_BOOKING=1`. `date`, `time`; preview, then `confirmation`

### Empty and unread lists

A lab, record, document or lab-order list with no rows and no known "no results" mark says `emptyUnconfirmed: true` with `emptyAdvice`: this does not mean there are none. A page that was not understood where this can be told is an error that starts with `LIST_` or ends in `_LIST_SHAPE`, naming the rule and counts only. `truncated: true` with `morePages: true` means the page links to further pages that are not read for this list. `list_prescriptions` without `includeExpired` says `expiredLeftOut: true` with `expiredAdvice`. A `list_documents` row with `noDocument: true` has no PDF here, so no `ref` and no `next`.

### Long histories

`list_labs`, `list_prescriptions` and `list_records` read up to 40 pages per search. When that limit stops a read and the portal has more pages, the answer says `truncated: true`, with `oldestDateRead` (`dd.MM.yyyy`, when a row has a readable date) and `advice` to ask for a narrower range; `data` stays a plain list. For labs and records, with several searches (one per hospital, say), `oldestDateRead` is the newest of the cut searches' oldest dates. So the list is complete back to about that date, and older entries may be missing. For prescriptions, `oldestDateRead` is only the oldest medicine start date seen, not how far back the read reached (one long-running medicine can set it years early), so do not use it as `toDate`: ask again in narrower date ranges that overlap, and drop repeats by `prescriptionNo`. A complete answer has none of these keys.

The document grids, and the record grids without a pager, show at most 10 rows per search, so a full page is split by date down to one day. When a single day still fills it, or `form17` (one page, no search) has 10 rows, `list_documents` and `list_records` say `truncated: true` with `fullPage: true`, `fullDays` (`dd.MM.yyyy`; not for `form17`) and `advice`: there may be more rows, a narrower range will not reach them, and Clalit Online is where to check.

When `list_documents` (`hospital_summaries`) or `list_records` searches per hospital (`hospital_labs`, `hospital_visits`, `imaging_hospitals`) and Clalit answers some hospitals with its temporary fault or a page that was not understood (then `failedHospitalsRules` names the rule), the other hospitals' rows are returned with `incomplete: true`, `failedHospitals` (names from the hospital menu) and `failedHospitalsAdvice`. Never present such a list as complete or as "no records", also when `data` is empty. When every hospital fails, the call is an error; it is also one, and the other hospitals are not asked, when the first 3 in the menu fail before any has answered.

Booking a specialist has not been verified against the live portal yet. Read the preview before confirming, and check `list_appointments` afterwards.

## Sign-in page

The server starts a small page on `CLALIT_LOGIN_HOST:CLALIT_LOGIN_PORT` (default `127.0.0.1:8765`) the first time someone needs to sign in; over HTTP (`--http`), or with `CLALIT_LOGIN_URL` set, it starts with the server. `GET /healthz` there answers `{"ok":true}` while the server runs, signed in or not. The page:

- first asks how you want to sign in. Signed in, it shows the choice again so you can change it. **Permanent** registers this computer as a trusted device with Clalit's app sign-in: app username, password and ID, then the app's SMS code. The device then opens the website session itself, with no CAPTCHA or SMS, right away and whenever Clalit ends it ([AUTH.md](AUTH.md#permanent-sign-in-azure-ad-b2c)); if that fails, the website sign-in follows with the ID filled in. The password is not saved; the device credential is `b2c.json` (0600). **Temporary** runs the same ID, CAPTCHA and SMS code steps as `login` in the CLI ([AUTH.md](AUTH.md)) and ends at a time you pick (1 hour to 1 week, or as long as Clalit allows); `CLALIT_SESSION_LENGTH` (`1h`, `6h`, `12h`, `1d`, `2d`, `1w`, `max`) sets the length applied until you pick, and the length of a session made with the CLI; it is `1d` unless set;
- has "Sign out", which keeps a trusted device: the page then offers **Reconnect** (no CAPTCHA or SMS) and **Forget this computer**, and the next tool call reconnects on its own. Forgetting, or choosing Temporary, deletes `b2c.json` from this computer (the registration stays on the Clalit account).

It answers only to loopback names (`localhost`, `127.0.0.1`), or, when `CLALIT_LOGIN_URL` is set, only to the host in that URL, and every form carries a per-process token, so another website cannot drive it from your browser. Anyone who can open the page can sign in or out, so keep it on loopback, or behind your own authentication when hosted ([HOSTING.md](HOSTING.md)).

A session made with the CLI (`login` or `login --browser`) is picked up too: the server and the CLI share the session file.

They also share the portal's choice of family member, which is one per session. Each call selects its member first and calls inside one process wait for each other, but two processes do not wait for each other. Run **one server process per session**: a second server on the same session file (a second MCP client starting its own stdio copy, or a stdio copy next to `mcp --http`) can switch the member under a call the first one is making. For the same reason, do not run CLI reads or an `export` while a server is answering calls.

## Keep-alive

Clalit has no refresh token: a sign-in gives a cookie session that the portal drops after roughly ten minutes without a request. While signed in, the server:

- requests `RefreshSession.aspx` every 4 minutes (the page the portal's own pages load in a hidden frame);
- checks every 20 minutes that a signed-in page still opens;
- saves the cookies after each round, so a restart picks the session back up;
- signs out when the chosen length runs out, and reports `expired` when Clalit ends the session sooner.

A network error keeps the session and retries on the next round. If another copy of the server or the CLI signs in, the next tool call picks that session up from the file.
