# App data gateway (APIM) — reverse-engineering + live validation

From the Clalit Android app (`clalit.android`, React Native / Hermes bytecode),
decompiled 2026-12-19, then probed live from the homelab against the real account.
Public constants only; no secret, ID, or token is recorded here.

## Why this matters
The MCP tools today read through the WebForms website session, which Clalit ends
after ~a day, forcing a fresh CAPTCHA + SMS. The app's data gateway is reached with
**only the B2C Bearer token** the permanent sign-in already mints and refreshes
headlessly. Moving the reads here removes the daily human sign-in entirely.

## Client (validated live 2026-12-19)
- Base URL: `https://apimprod-cloud.clalit.co.il/` (`APIM_BASE_URL`)
- Auth: **`Authorization: Bearer <B2C access token>` only.** No subscription key,
  no `Ocp-Apim-*`, no per-call device header. The request interceptor adds nothing
  but `Authorization` + `Content-Type: application/json`.
- App config constants: `APPLICATION_ID` `42`, `PRODUCT_VERSION` `32`,
  B2C scope/client = the public client guid already in `constants.ts`.

## Session lifecycle (the key finding)
The gateway keeps a **server-side session with a short TTL**, separate from the JWT:
- A **freshly minted** B2C token (bio-verify = the repo's `refresh()`, policy
  `B2C_1A_Clalit_ROPC_BIO_PlainText`) **opens the gateway session**. Data calls then
  return 200.
- A stale token (session already timed out) returns **HTTP 401 `"No active session found"`**
  on data endpoints, even though the JWT itself is still valid (<24h) and
  `oauth/login/keepalive` still returns 200 for it. Keepalive alone does NOT open a
  session; it only extends an open one.
- `POST oauth/login/keepalive` (no body) → the standard envelope
  (`messageResponseHeader` + `messageResponseBody:{operationSuccess}`), the app calls it periodically.
  `POST oauth/login/logout` ends it. (The decompiled app only reads `operationSuccess`; the wire response
  still carries the header, so the strict envelope parse in `ClalitGateway.call` is fine — verified live.)

Implication for the keeper: open = `refresh()` then immediately make one authed call;
keep warm with `keepalive` on an interval well inside the TTL (TTL not yet measured —
the WebForms one is ~10 min; measure before trusting a number).

## Envelope
Request: `{ messageRequestHeader: { requestId, requestDateTime }, messageRequestBody: {...} }`
Response: `{ messageResponseHeader: { requestId, statusCode, statusDesc, fromCache },
            messageResponseBody: {...} }`
A 404 instead returns a bare `{ statusCode, message }` (wrong path/method).

## Validated endpoints (live 200, shapes confirmed)
- `familydata` → `messageResponseBody.family[]`: `{isParent, clientId, dedicatedID,
  firstName, lastName, birthDate, age, sex, active, avatar, appRoles[], clinicCode,
  doctorProfessionDesc, cityName, emailAddress, ...}` plus `loginClientId`. Replaces
  the WebForms family-tab scraping with structured data.
- `clinicresults` (body `{resultsAmount:N}`) → `messageResponseBody.orders[]` +
  `activeClientId`. Returned 0 orders in the probe — likely needs the active member
  set first (see `familydata/updateactiveuser`) or a different `resultsAmount`; confirm.

## Endpoint map (literal paths in the bundle; POST unless noted)
- Session: `oauth/login/keepalive`, `oauth/login/logout`, `administration/ping` (GET, public)
- Labs/results: `clinicresults`, `labresultsgeneticsitem` (orderNo, orderDateTime),
  `imagingdocument` (instituteAtdCode, imgProcedureID, requestDate)
- Requests/approvals: `approvalsandsummaries`, `medicalapprovalletter`,
  `medicalprescriptions/ValidPrescriptionsForPatient`,
  `medicalrequests/AltorInquiries/{prescriptions,referals,CertificatesAndSummaries}`
  (the `/AltorInquiries/prescriptions` POST gave 404 in the probe — recheck method/body)
- Referrals: `medicalreferrals/LabTestsReferrals` (GET seen too), `medicalreferrals/medicalReferralLetter`
- Hospitals: `hospitals/hospitals/{hospitals,hospitalData,hospitalDepartments}`,
  `hospitals/visitedDepartments/visitedDepartments`, `hospitalization/getHospAndUnitData`,
  `hospitalletters/{MedicalApprovalPDF,SummaryLetterPDF}`, `surgery/SurgeryAppointmentPDF`
- Appointments: `zimunet/mydoctor/{AvailableQueues,createvisit,updatevisit,cancelvisit,clinicdetails}`,
  `zimunet/myclinic`, `zimunetpro/myprodoctor/{patientvisits,professionalservices}`,
  `zimuntorim/{availablequeues,createvisit,diaries}`,
  `zimuntorimhospital/{ClinicAvailableQueues,ClinicsForReturnVisit,createvisit,updateVisit,cancelvisit}`
- Family/home: `familydata`, `familydata/updateactiveuser`, `healthmanagerv6/getcards`,
  `familyonlinedoctor/DisplayOnlineFamilyDoctor`
- Most `messageRequestBody` field names per endpoint are captured in scratch notes.

## Headless portal session from the B2C token (the real non-stop fix)
The records data (diagnoses, sensitivities, vaccinations, blood type, medications) has **no** gateway
endpoint — the app gets it from an e-services WebView page via `postMessage`. And the gateway data reads
carry no member id; member selection is server-side state via `familydata/updateactiveuser`, which did not
switch on a headless Bearer-only token. So per-endpoint gateway porting is a dead end for most readers.

The app authenticates its e-services WebViews by sending the B2C token as an HTTP request header
**`id_token: <token>`** to the portal URL; the portal validates it and sets the WebForms session cookies
(`.ONLINEAUTH`, `ASP.NET_SessionId`, …), then posts back `SESSION_SUCCESS`. Validated live from the
homelab: `GET /OnlineWeb/Services/Labs/LabsTestList.aspx` with only the `id_token` header, from a clean
jar, returns the authenticated page and sets the session; subsequent reads work with the cookies alone.
Reads through such a session returned real records (blood type, 11 vaccinations, a sensitivity).

So the daily CAPTCHA/SMS is removed without porting any endpoint: when the portal ends the session, mint a
fresh B2C token (the trusted device, headless) and re-establish via the `id_token` header. **Every existing
reader then works non-stop, records included.** This is `core/establish.ts` + the keeper's self-heal.
Needs `/OnlineWeb/Services/...` (a service page); `RefreshSession.aspx` and `/` do not trigger the exchange.
Only auth is the token — no cookie injection, no prior interactive login, no gateway exchange endpoint.

A session opened this way starts with an empty jar, and Imperva then walls the appointments application
and `RefreshSession.aspx` (the keep-alive). Carrying the replaced session's clearance cookies
(`visid_incap_*`, `incap_ses_*`, `nlbi_*`, `TS*`) into the new jar avoids it; `establishSession` takes the
previous session for that. Such a session also gets the pharmacy hand-over as a script redirect, not a 302.

## Still to find
Records/diagnoses, vaccinations, sensitivities, documents/visit-summary lists did not
surface as literal endpoint strings; their thunks build paths differently — trace
`getMedicalRequests`, `medicalRecords`, `diagnoses` in the bundle.

## How probing was done
Decompile: `hbc-decompiler` on `assets/index.android.bundle` (Hermes v96). Live probe:
inside the `clalit-mcp` container on VM 100, importing the repo's `ClalitB2C.refresh`
to mint a fresh token, then `fetch` to the gateway; shapes/counts printed, never values.
