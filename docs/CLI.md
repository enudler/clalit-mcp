# CLI

```sh
npx tsx packages/cli/src/main.ts help
npx tsx packages/cli/src/main.ts login
npx tsx packages/cli/src/main.ts labs --json
npx tsx packages/cli/src/main.ts lab --ref TOKEN --json
npx tsx packages/cli/src/main.ts lab-document --ref TOKEN --out file.pdf
npx tsx packages/cli/src/main.ts prescriptions --json
npx tsx packages/cli/src/main.ts prescription-status --prescription NO --medication ID --form NAME --start DATE --section ID --json
npx tsx packages/cli/src/main.ts lab-orders --json
npx tsx packages/cli/src/main.ts lab-order --ref TOKEN --json
npx tsx packages/cli/src/main.ts documents --source (visit_summaries|hospital_summaries|medical_approvals|form17) [--from dd.MM.yyyy] [--to dd.MM.yyyy] [--json]
npx tsx packages/cli/src/main.ts document --ref TOKEN --out FILE
npx tsx packages/cli/src/main.ts records --source (diagnoses|sensitivities|chronic_medications|medicines_purchased|medication_approvals|imaging_clinics|imaging_hospitals|imaging_external|hospital_visits|hospital_labs|referrals|appointments|recommendations|vaccinations|blood_type) [--from dd.MM.yyyy] [--to dd.MM.yyyy] [--json]
npx tsx packages/cli/src/main.ts hospital-lab-result (--link PATH | --hospital VALUE (--test NUMBER | --date dd.MM.yyyy)) [--section NAME] [--json]
npx tsx packages/cli/src/main.ts record-document --ref TOKEN --out FILE
npx tsx packages/cli/src/main.ts export [--out DIR] [--from dd.MM.yyyy] [--to dd.MM.yyyy] [--no-documents] [--current-only]
npx tsx packages/cli/src/main.ts refresh-session
npx tsx packages/cli/src/main.ts logout
npx tsx packages/cli/src/main.ts mcp
```

`login` opens a loopback browser page for CAPTCHA + SMS OTP. `--http` is accepted as a no-op alias. `login --browser` instead opens your own Chrome at the portal's sign-in page, lets you sign in there by any road the site offers (permanent password, or SMS), and takes the signed-in cookies as the session once the labs list opens with them; `--record` also writes a value-free record of the sign-in's request shapes (see [AUTH.md](AUTH.md)); `--keep-open` leaves the browser window open afterwards (the CLI exits either way).

A lab, record, document or lab-order list with no rows and no known "no results" mark says `emptyUnconfirmed: true` with `emptyAdvice`: this does not mean there are none (an empty `records --source appointments` always says so). `--json` carries the keys, and the advice goes to stderr with and without it; the exit code stays `0`. `truncated: true` with `morePages: true` means the page links to further pages that are not read. `prescriptions` without `--include-expired` says `expiredLeftOut: true`. A document with no PDF has `noDocument: true` (`(no PDF)` in text output) and no ref. A page that was not understood where this can be told is an error (`LIST_*`, `*_LIST_SHAPE`), exit `1`.

`labs`, `prescriptions` and `records` read up to 40 pages per search. A cut answer says `truncated: true` in `--json`, with `oldestDateRead` and `advice`; without `--json` the advice goes to stderr. The exit code stays `0`.

`documents` and `records` also say `truncated: true`, with `fullPage: true`, `fullDays` (not for `form17`) and `advice`, when a single day (or `form17`) fills the portal's 10-row page and more rows may be hidden.

`hospital-lab-result` opens a result only when exactly one test matches `--test`, `--date` and `--section`; several fail with `SEVERAL_TESTS`, listing them.

When `documents` (`hospital_summaries`) or `records` searches per hospital and some hospitals answer with Clalit's temporary fault or a page that was not understood, `--json` says `incomplete: true` with `failedHospitals` and `failedHospitalsAdvice` (without `--json`, the advice goes to stderr), and the exit code stays `0`. Such a list is not complete, and an empty one is not "no records". When every hospital fails, it is an error; it is also one, and the other hospitals are not asked, when the first 3 in the menu fail before any has answered.

Exit codes: `0` success, `1` operation failure, `2` usage, `3` login / Imperva block.

`export` writes `clalit-export-<today>/` (Israel's calendar; `clalit-export-<member>-<today>/` with `--member`, and its README names the member) with `labs/`, `prescriptions/`, `lab-orders/`, `documents/<source>/` and `records/<source>/` (a `list.json` and, where the portal offers PDFs, `files/*.pdf` per source; `hospital_labs/details/` holds each draw's results; when two share a name, such as two tests without a number on one day in one section, the second file's name ends in a hash of its content, and results without a test number, or whose name comes up again in a run, are read again on each run to find that out) and the
root files `README.md` (the export's data dictionary, for an assistant), `export-errors.json`, `CLAUDE.md`, `AGENTS.md`.
Requests are paced 300 ms apart; a failed item is filed and the export continues (a result the portal has no PDF for is
skipped, not filed: its detail says `hasDocument: false`); an ended session stops it with
exit `3` and keeps what was collected (rerun into the same folder to continue). `--from`/`--to` filter labs only
(default `01.01.1990` to today); prescriptions, lab orders, documents and records are always exported in full; `--no-documents` skips every PDF. A list cut at the 40-page limit is not a failure: its `list.json` says `truncated: true`, and the export's README names it with a command that reads the older rows (for prescriptions, you add the date ranges). A list with a full page that cannot be split says `truncated: true` with `fullPage`, and the README says to check Clalit Online. A per-hospital list with hospitals that could not be read says `incomplete: true` with `failedHospitals`, keeps the rows an earlier run had for them, and is named in the README and `export-errors.json`. A list that came back empty without confirmation says `emptyUnconfirmed: true` (an earlier list with rows is kept), and the README and stderr name it. A confirmed empty list replaces an earlier one, unless this run asked for less: with `--from`/`--to` earlier labs, documents and records lists are kept, and with `--current-only` the earlier prescriptions list, and `export-errors.json` says a narrower range was asked for. Rerun without the option to replace them (documents and records are read in full either way). A run that finds some rows replaces the list as usual, however narrow it was. Documents with no PDF stay in `list.json` with `noDocument: true`. Reads only; `--member <first name>` reads a linked family member's record.
