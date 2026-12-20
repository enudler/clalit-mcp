# Authentication

## Upstream flow (observed, redacted endpoint map)

Host: `https://e-services.clalit.co.il`

1. `POST /onlineweb/general/infootplogin.aspx`  
   Live fields (2026-09): `ctl00$cphBody$tbUserId`, `ctl00$cphBody$tbCaptchaLogin`, BotDetect `LBD_VCID_…` (hidden instance id; image query uses `t=`), `__EVENTTARGET=ctl00$cphBody$btnSendOTP` (LinkButton, not a type=submit), plus `__VIEWSTATE` / `__EVENTVALIDATION`. Older `BDC_VCID_*` + `btnLogin` submit shapes are still accepted when present.
2. `GET/POST /OnlineWeb/General/OTPSMSVerification.aspx`  
   Field `ctl00$cphBody$txtClientOTP`, plus hidden `ctl00$cphBody$hdnRegExp` when present (`^[0-9]{6,6}$`). Continue is the LinkButton `__EVENTTARGET=ctl00$cphBody$btnContinue$lnkSubButton`. Live HTML encodes `__doPostBack` quotes as `&#39;` / `&apos;` — parsers must accept those or EVENTTARGET stays empty and the OTP form redisplays (HTTP 200, no `PostOtpAuth`).
3. Successful postback: **302 → `PersonalDetails.aspx`** (sets `PostOtpAuth` / portal auth). Not a cold `Login.aspx`. A cold `Login.aspx` GET without `PostOtpAuth` only sets `.ONLINEAUTH` and labs still redirects to login.

No JSON auth API was observed. This is ASP.NET WebForms end-to-end.

**Permanent-password road** (from a `login --browser --record` record, 2026-10-14, values never recorded): `GET /OnlineWeb/General/Login.aspx` is one form with `ctl00$cphBody$_loginView$tbUserId`, `tbUserName`, `tbPassword` (type=password), a BotDetect CAPTCHA (`LBD_VCID_c_general_login_ctl00_cphbody__loginview_captchalogin` hidden instance id, image at `/OnlineWeb/general/BotDetectCaptcha.ashx?get=image&c=…&t=…`, answer in `tbCaptchaLogin`), plus `__VIEWSTATE`/`__EVENTVALIDATION`; the page also offers `lbRegisterClientOTP` (the SMS road). The POST answers 302 → `/OnlineWeb/Services/FamilyHomePage.aspx`; the signed-in jar then holds `.ONLINEAUTH`, `ASP.NET_SessionId`, `HasOTP`, `TS…`, the Imperva `visid_incap_*`/`incap_ses_*` set and Glassbox `_cls_*`. The CAPTCHA is on this form too, so a password road cannot run unattended either — which is why `login --browser` hands the browser's sign-in over instead of replaying the form.

## Imperva

The site is fronted by Imperva. Headless datacenter clients often receive **Error 16**. This package:

- Does **not** bypass Imperva
- Does **not** solve CAPTCHA
- Expects a human on a residential / normal user machine

## Browser login (`login`)

`clalit-mcp login` opens a **loopback** page (`http://127.0.0.1:<port>/`) for Israeli ID, CAPTCHA, and SMS OTP. The CAPTCHA image is fetched with the login cookie jar and shown in the page when possible. Writes `session.json`. Does **not** bypass Imperva or solve CAPTCHA. `--http` is accepted as a no-op alias.

Form posts use **303 See Other** (PRG) so Refresh / double-Continue cannot replay a CAPTCHA or OTP POST into a cleared waiter. Answers are buffered if Continue races ahead of the portal prompt. Only one `login` may run at a time (lockfile). Loopback session budget: **~30 minutes**.

After CAPTCHA Continue, the client POSTs to Clalit, follows redirects (or GETs the OTP page), and must reach SMS OTP **or** surface a clear error within **~30 seconds** (transport abort + captcha-check budget). Waiting pages auto-refresh every 2s so OTP / failure UI appears without a manual reload.

## Your own browser, handed over (`login --browser`)

`clalit-mcp login --browser` opens Chrome (or Chromium / Edge; `CHROME_PATH` picks one) on a profile of its own, `browser-profile/` under the config directory, at the portal's own sign-in page, and waits. You sign in there by whichever road Clalit Online gives you — the **permanent password**, or the SMS code — and type the CAPTCHA as on any visit. The CLI watches only which page the browser is on (host, path, and the names and types of the inputs on it; never their values). When a portal page past the sign-in is showing for two polls in a row — or you press Enter in the terminal — it reads the browser's cookies for `clalit.co.il`, imports them into a fresh jar, and checks them with **one** request for `LabsTestList.aspx`: only a 200 that is not a login page is accepted (a redirect anywhere, a bot challenge, or a jar without Imperva cookies fails closed with `BROWSER_SESSION_INCOMPLETE` and nothing is written). On success it writes `session.json` as the loopback login does, with the browser's user agent kept in it so later requests look like the same client; `connect()` sends that user agent from then on.

Nothing is typed into the site for you, and nothing is solved or bypassed: the browser did the sign-in, exactly as it would without the CLI. It is the same handover the Playwright cookie warm already does for the Imperva cookies before the loopback login, taken to its end — which is what makes the permanent-password road usable from the CLI without replaying the password form. Needs Node 22+ (its `WebSocket`); drives the browser over the DevTools Protocol with no automation flag, so the browser is the ordinary one. The window is closed once the session is saved (or the sign-in gave up), and on Ctrl-C; `--keep-open` leaves it open instead — the CLI lets go of it and exits as usual, and you close the window yourself.

`--record` additionally writes `login-record-<time>.json` (mode `0600`) in the config directory: every portal request the browser made during the sign-in (documents, XHR/fetch, form posts, the CAPTCHA image), reduced to shapes — method, path, query **keys** with each value's class and length (`digits(9)`, `alnum(8)`, `base64(2316)`), form **field names** with the same, a few request headers (the referer as a path), status, redirect paths, `Set-Cookie` **names**, and for each HTML page its forms, inputs (name, type, value shape), `__doPostBack` targets, script-set cookie **names**, redirects and sign-in links. Then the cookie names, domains and flags the browser ended with, and the path landed on. No value of yours is in it. It is what someone needs to build a sign-in that needs no browser, and it is safe to share.

## Debugging a reader

`CLALIT_DEBUG_DIR=/some/private/dir` makes the transport write every response body it receives there (`001_GET_200_Services_Labs_LabsTestList.aspx.html`, …; mode 0600; never headers or cookies, and nothing that signs in elsewhere: the portal's hand-over pages, answers from the pharmacy booking hosts, a redirect that leaves the portal), so a parser can be checked against what the portal actually answered. The files hold the member's record: keep the directory private and delete it afterwards.

## What we store

Config directory (mode `0700`), resolved as:

1. `CLALIT_CONFIG_DIR` if set
2. `$XDG_CONFIG_HOME/clalit-mcp`
3. `~/.config/clalit-mcp`

Files:

| File | Contents | Mode |
| --- | --- | --- |
| `session.json` | Serialized cookie jar + `authenticatedAt` (+ `userAgent` after `login --browser`) | `0600` |
| `b2c.json` | Permanent sign-in: device credential — `glassboxId`, `deviceId`, `registerId` (the register token's `sub`), rolling `accessToken`, `registeredAt`. No ID or password | `0600` |
| `browser-profile/` | The browser profile `login --browser` opens (the browser's own cookie store, encrypted by the browser as usual) | `0700` |
| `login-record-*.json` | `login --browser --record`: the sign-in's request **shapes** — paths, query keys, field names, value classes and lengths, cookie **names** (never a value) | `0600` |
| `captcha-rejected-*.json` | Redacted CAPTCHA_REJECTED dump (HTML field shape + POST **keys** only; no ID/captcha/viewstate values) | `0600` |
| `login-hops-*.json` | Redacted OTP→portal hop dump (URL/status/Set-Cookie **names**/jar **names** only) | `0600` |
| `otp-redisplay-*.json` | When OTP POST returns 200 still showing the form: posted **field names**, `__EVENTTARGET` used, and (v2) a redacted `otpPost` summary: page kind, presence flags, missing/unexpected keys, source page, digit-stripped validation text, cookie **names** before/after, timings (never OTP/ID/cookie/viewstate values) | `0600` |

Never log cookie values. Never commit this directory.

## Session completeness (fail-closed)

After SMS OTP, login **does not** write `session.json` unless:

1. The cookie jar contains at least one Imperva/TS-style name (`visid_incap_*`, `incap_ses_*`, `TS…`, or `_cls_*`), and
2. A probe of `LabsTestList.aspx` does **not** 302/HTML-redirect to Login.

A redacted `login-hops-*.json` dump (per-hop URL, status, content-type, Location path, page kind, Set-Cookie **names**, jar **names**, final count) is written under the config directory — never cookie values.

### Reading a failed-login dump

Start with `why.why` in the newest `login-hops-*.json`. The same reason code is on the `login` error page and in the stderr `[clalit login] why:` line.

- `otp_redisplayed_with_error`: the portal showed the OTP form again with a visible error. See `otpPost.validationSnippets[].text` (digits shown as `#`). This is usually a wrong or expired code, so request a new SMS.
- `otp_redisplayed_silent`: the form came back with no visible error. Compare `otpPost.post.missingExpectedKeys` with `otpPost.responseForm`.
- `otp_source_not_otp_form`: the OTP POST was built from a page without the SMS input. `otpPost.source.path` and `otpPost.source.presence` show which page. `otpPost.post.unexpectedLoginKeys` lists login or CAPTCHA keys that leaked into the POST.
- `otp_post_form_action_mismatch`: the page's `<form action>` differs from the POST URL.
- `otp_event_target_empty`: the POST had an empty `__EVENTTARGET`, so Continue never registered as clicked.
- `missing_post_otp_auth`: the client left the OTP form, but no `PostOtpAuth` or `AfterLogin` cookie arrived. See `hops[].pageKind`, `locationPath`, and `setCookieNames`.
- `missing_portal_defense_cookies`: no Imperva or TS defense cookies were found.
- `labs_login_redirect`: auth cookies arrived, but labs still redirects to sign-in.

`why.signals` adds hints such as `otp_entry_slow`, meaning more than 3 minutes passed between the OTP page and the code. `relatedDumps` links the matching `otp-redisplay-*.json`.

On a residential machine, login may optionally warm those defense cookies via **Playwright** (Chrome channel when available) before the Node CAPTCHA/OTP chain, then merges `Domain=.clalit.co.il` cookies into the tough-cookie jar with `loose` parsing. Playwright is a **devDependency** only (`npm install` in this repo). Login works without it; when Playwright is missing, the warm step is skipped.


## Permanent sign-in (Azure AD B2C)

The mobile app does not use the WebForms cookie session. It signs in through **Azure AD B2C** custom ROPC
policies (tenant `clalitb2cprod.onmicrosoft.com`) and reads data from an Azure APIM JSON gateway with a
Bearer token. After one SMS sign-in, B2C registers this machine as a device (the app's fingerprint/Face ID
login), and the device credential then refreshes headlessly, with no CAPTCHA and no SMS.

Set it up from the sign-in page: choose **Permanent** and enter the Clalit app username, password and ID,
then the SMS code ([MCP.md](MCP.md#sign-in-page)). The password is held in memory
between those two steps only and never saved.

Request shapes are rebuilt from the decompiled app's token-request builders (`packages/core/src/b2c.ts`) and
confirmed live (2026-12-18). Every request sends `client_id == scope == <guid>` and a `clalit_glassbox_id`
(a per-install uuid); without them B2C's REST credential step fails.

1. `login(id, username, password)`: the **app username** (not the ID) and password, with the ID as
   `clalit_user_id`. Sends no SMS.
2. `sendOtp`: sends the SMS and returns a new token; the verify step must carry that token, not the login one
   (with the login token B2C answers `OTPCodeExpired`).
3. `verifyOtp(code)`.
4. `registerBio`: ID, username and password again, plus a generated `deviceId`. The register id is the `sub`
   claim of the token it returns, which lasts about 7 days.
5. `refresh(credential)`, headlessly from then on: dummy `username/password = "postVerifyBio"` plus
   `clalit_register_id`, `clalit_device_id`, `clalit_bio_type`, `clalit_device_info` and the rolling
   `access_token`. Each refresh returns a new 24-hour token. B2C sends `expires_in` as a string.

There is no client secret and no refresh token. A revoked device fails the REST credential check →
`REAUTHENTICATION_REQUIRED`; Clalit's own `TechnicalError` (`ReturnCode-1`) does not. The on-device values the
disassembly doesn't show are constants in `b2c.ts`, as they worked live: `clalit_message_type` `1`,
`clalit_os_type` `2`, `clalit_bio_type` `2`, `clalit_device_info` `clalit-mcp`. A registration is bound to them.

The B2C host is a public constant (`B2C_ORIGIN` in `constants.ts`), reached only by a request that sets the
per-request `b2c` flag, and cookieless. No credential, ID or token is in the repo; the device credential lives
only in `b2c.json` (0600), which holds no ID or password.

While the MCP server runs, it looks at the device token every 30 minutes, on its own timer
(not the keep-alive's), and rolls it once it is 12 hours old. When Clalit refuses the device (revoked, or
the token expired), it deletes `b2c.json`, so the page offers the setup again. Whether B2C still refreshes from
an expired token is untested: if it refuses, a day with the server off (a laptop asleep) un-trusts this computer
and setting it up again costs another SMS. The tools read through the WebForms session, which the device opens itself: a fresh
token sent as an `id_token` header to a portal service page sets its cookies (`establish.ts`,
[GATEWAY-NOTES.md](GATEWAY-NOTES.md)). The keeper does this whenever Clalit ends the session, and the page does it
right after setup and on **Reconnect**, so no CAPTCHA or SMS follows. Imperva walls the appointments
application and the keep-alive page for a jar without its clearance cookies: they are carried over from the
session being replaced, or, when there is none (after a sign-out, or a first setup), collected with the same
headless-browser warm-up the website sign-in uses. Choosing **Temporary** or **Forget this computer** on the
page deletes `b2c.json` from this computer only: the registration stays on the Clalit account. Sign out keeps it.

## Idle TTL

Portal session TTL was **not measured** in live validation. Default soft idle hint: **~30 minutes**. Longer idle → expect `REAUTHENTICATION_REQUIRED` and run `login` again.

## Keep-alive

`GET /OnlineWeb/ServicesForAll/RefreshSession.aspx` was observed returning small HTML. Optional CLI: `clalit-mcp refresh-session`. Use sparingly; it does not replace login and must not be used to probe Imperva.

## Whose record

Every signed-in page carries the family tabs (`FamilySliderControl21$au` / `$cu`). A call selects the member it names (the signed-in person when it names none) before it reads, and checks the portal switched; readers still leave both fields out of their own postbacks. Detail refs must come from that member's own list pages, and the MCP server opens a ref only for the member it was listed for.
