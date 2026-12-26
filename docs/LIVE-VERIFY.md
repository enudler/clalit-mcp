# Live verify (residential machine)

Datacenter and cloud IPs typically cannot complete Clalit login (Imperva Error 16). First live proof must happen on a residential or normal user network.

## Checklist

1. Clone `https://github.com/enudler/clalit-mcp`, `npm install`, `npm test` (all offline tests green).
2. On your own machine (home/residential network, normal browser already works for Clalit):
   ```sh
   npx tsx packages/cli/src/main.ts login
   ```
   A loopback browser page opens for Israeli ID, CAPTCHA (image from the portal session), and SMS OTP.
3. Enter Israeli ID, type the CAPTCHA shown in the page (not solved automatically), then the SMS OTP.
4. Confirm session file exists: `~/.config/clalit-mcp/session.json` (mode `0600`).
5. Run:
   ```sh
   npx tsx packages/cli/src/main.ts labs --json | head
   ```
6. Pick one `ref`, fetch detail and PDF:
   ```sh
   npx tsx packages/cli/src/main.ts lab --ref '…' --json
   npx tsx packages/cli/src/main.ts lab-document --ref '…' --out /tmp/clalit-lab.pdf
   file /tmp/clalit-lab.pdf   # expect PDF
   ```
7. If HTML shape differs from fixtures, save a **sanitized** HTML sample (strip names/IDs/values) and open a PR to adjust parsers.
8. Delete `/tmp/clalit-lab.pdf` when done. Never commit it.
9. Empty lists. These empty marks are confirmed on the live portal (2026-12-24):
   - no prescriptions: a visible `.NoPrescriptionFound` element (seen after the date filter, with no valid prescriptions and expired ones left out). `prescriptions --json` answers `[]`.
   - no lab orders: a visible `.NoLabOrdersFound` element. `lab-orders --json` answers `[]`.
   - no referrals: a visible `MedicalReferralsList_lblNoResultsMessage` element (MedicalReferrals.aspx, status 200). The same page carries `lblNoDataMessage` and `lblTechErrorMessage`, both hidden with class `DisplayNone`. `records --source referrals --json` answers `[]`.

   `PRESCRIPTIONS_LIST_SHAPE`, `LAB_ORDERS_LIST_SHAPE` or `REFERRALS_LIST_SHAPE` on a member with nothing to list means the portal's page has changed.

10. Long lists cut at the 40-page limit (`truncated: true`). For labs and records the advice is to ask again with `toDate` = `oldestDateRead`.
    - Confirmed on the live portal (2026-12-24, counts only): labs come newest first, and `toDate` filters on the date the row shows, so the advice holds for labs.
    - Not confirmed: the same for prescriptions (too few rows to tell). Their `oldestDateRead` is only the oldest medicine start date seen, not how far back the read reached, so the advice does not offer it as `toDate`: it says to ask again in narrower date ranges that overlap and drop repeats by `prescriptionNo`.
    - Not checked: the row order and `toDate` filtering of paged records and referrals, and next-page detection at page 40.

11. One failing hospital (`incomplete: true`, `failedHospitals`). `records --source hospital_labs --json` should return the other hospitals' rows and name the one that fails.
    - Confirmed on the live portal (2026-12-25, counts only): the menu has 14 hospitals. One faults for the whole range, for the last three years and for the last 60 days, so the probe gives up on it after 4 requests. The other 13 answered.
    - When the first 3 hospitals in the menu all fault and none has answered, the read stops with `PORTAL_TEMPORARY_FAULT` and the others are not asked.

12. Hospital lab result by date. `hospital-lab-result --hospital VALUE --date dd.MM.yyyy` searches with from = to = that day, and from the day before to the day after when that returns no rows.
    - Not checked on the live portal: that the hospital labs search answers a single-day range.

## Live check: empty and unread lists

Run once on 26.12.2026 (read-only, counts only, `main` and the branch side by side), with the same rows everywhere, no errors, and two results:

- `prescriptions --include-expired` failed with `LIST_UNREAD_ROWS: 3 of 6 entries could not be read (prescription medicine)`, where `main` reads the list. Each medicine is two sibling nodes with the same id prefix up to `rptMedicine_ctlNN`: a link (`…_ButtonView`) with the `data-*` attributes and a panel (`…_pnlMedicalDetails`) without them. They are now counted as one medicine.
- Nine really empty lists answered `emptyUnconfirmed` (`form17`, `hospital_summaries`, `diagnoses`, `chronic_medications`, `medication_approvals`, `imaging_clinics`, `imaging_hospitals`, `imaging_external`, `hospital_visits`). The portal does say it: a visible `.NoResultsWrapper` element (in the six pages looked at) whose text starts with "לא נמצאו", on a page with no table. It now confirms an empty record or document list; for a search per hospital, only when every hospital answers and shows it.

**To be repeated on the final version**, before merging.

Sign in, then run from the repository root on the pull request branch (bash):

```sh
npm ci
npx tsx packages/cli/src/main.ts login

counts() {
  printf '%s: ' "$*"
  if out=$(npx tsx packages/cli/src/main.ts "$@" --json 2>/tmp/clalit-live.err); then
    printf '%s' "$out" | node -e 'const a=JSON.parse(require("fs").readFileSync(0,"utf8")),d=a.data;console.log(JSON.stringify({rows:d.length,emptyUnconfirmed:!!a.emptyUnconfirmed,truncated:!!a.truncated,morePages:!!a.morePages,failedHospitals:(a.failedHospitals||[]).length,rules:a.failedHospitalsRules||[],noDocument:d.filter(r=>r.noDocument).length,rowsWithExtraCells:d.filter(r=>Object.keys(r.fields||{}).some(k=>k.startsWith("עמודה "))).length,expiredLeftOut:!!a.expiredLeftOut}))'
  else
    cat /tmp/clalit-live.err
  fi
}

counts labs
counts prescriptions
counts prescriptions --include-expired
counts lab-orders
for s in visit_summaries hospital_summaries medical_approvals form17; do counts documents --source $s; done
for s in diagnoses sensitivities chronic_medications medicines_purchased medication_approvals imaging_clinics imaging_hospitals imaging_external hospital_visits hospital_labs referrals appointments recommendations vaccinations blood_type; do counts records --source $s; done
rm -f /tmp/clalit-live.err
```

To compare rows, run the same function and lines on `main` first (optional, recommended). Optionally repeat with `--member NAME` for a family member; do not write the name down. Send back only the printed lines.

What to check:

| Check | Good | If not |
|---|---|---|
| Errors | No line shows a `LIST_*` or `*_LIST_SHAPE` code | The code and counts name the failed rule. Do not merge; send the line back |
| Rows | Same as `main`; documents may be higher by `noDocument` | A rule drops or adds rows |
| `emptyUnconfirmed` | Only where Clalit Online also shows nothing, without a "לא נמצאו" message (the nine lists above should now be `false` if still empty) | The page was not understood |
| `failedHospitals`, `rules` | 0 and empty, except the hospital already known to fault (no rule) | A rule is too strict for a hospital page |
| `morePages` | Only where the portal page visibly has more pages | The page link test is too wide |
| `noDocument` | 0, or those entries on the portal have no PDF button | A button was not recognised |
| `rowsWithExtraCells` | 0, or the portal shows a column with no heading | A non-data cell is being added |
| `expiredLeftOut` | `true` for `prescriptions`, `false` with `--include-expired` | |

This check does not cover opening a result or the export.

## Live check: pages that were not understood

Run these **one at a time**, waiting for each to finish: parallel requests on one sign-in make Clalit answer "sent the request elsewhere". Stop any MCP server or `keep-alive` using the same sign-in first. Everything is read-only; only the printed lines are needed.

```sh
npm ci
npx tsx packages/cli/src/main.ts login
npx tsx tools/live-check.mts
d=$(mktemp -d)
npx tsx packages/cli/src/main.ts export --only prescriptions,lab-orders --no-documents --out "$d"
npx tsx packages/cli/src/main.ts export --only prescriptions,lab-orders --no-documents --out "$d"
rm -rf "$d"
```

Optionally repeat the script with `--member NAME`; do not send the name.

| Good | If not |
| --- | --- |
| No `LIST_*` or `NO_*` code | The rule and counts name what failed |
| `rows` matches what Clalit Online shows, and 0 only where it shows none | A page was not understood |
| `gateway family` gives rows, or is `skipped` | The validation is too strict |
| The second export prints the same counts as the first | The keep or replace rule is wrong |

The doctor search is tried for up to 5 specializations, one after another, until one has a doctor with a next free date; a refused one prints `APPOINTMENT`, and `specializations tried` is how many were asked.

Seen on the real portal: a doctor search page with a banner row between the results (an `li.diary` holding only a link around an empty block). A row with no text and no result part is left out.

Assumed, not seen on the real portal (the check covers only what the account has):

- a doctor or Smile clinic search with no results still has an `h2`;
- the calendar's `availableDays`, on the slots page and in the monthly answer, holds `d.M.yyyy` text;
- the "no visits" row has no `.clinicDetails` and no date;
- a member with no Smile services still gets the service select;
- a lab order always lists a test, and its grid has `th` headings;
- MyVisit sends `Results: []`, not `null`, when there is nothing.

## Blockers to expect

| Symptom | Meaning |
| --- | --- |
| Imperva Error 16 / `BOT_CHALLENGE` | Wrong network or automation fingerprint — use a residential network, no VPN datacenter. `login` does **not** bypass Imperva |
| Stuck on **Checking CAPTCHA…** / `CAPTCHA_CHECK_TIMEOUT` / `TIMEOUT` | Portal POST hung or CAPTCHA rejected; UI should error within ~30s and auto-refresh. Retry `login` |
| `CAPTCHA_REJECTED` / `OTP_PAGE_MISSING` | Wrong CAPTCHA or unexpected portal HTML — refresh image and retry. On reject, check `~/.config/clalit-mcp/captcha-rejected-*.json` (redacted field/POST keys) |
| `REAUTHENTICATION_REQUIRED` | Idle/session expired — `login` again |
| Empty labs list | Account has no rows in range, or date filter format mismatch |
| `UPSTREAM_ERROR` / `UNEXPECTED_REDIRECT` / `PORTAL_TEMPORARY_FAULT` | Clalit did not serve the page; nothing was read. Try again later |
| `NO_DOCUMENT` / `NOT_PDF` | Portal control id differs — capture sanitized detail HTML |

## HAR hygiene

If you capture a new HAR for מרשמים / הפניות:

- Redact cookies, tokens, IDs, phone numbers, clinical values
- Keep only path + field **names** (update [API-SOURCES.md](API-SOURCES.md) if you extract a map)
- Delete the raw HAR from disk after extracting the map
- Never commit `*.har`
