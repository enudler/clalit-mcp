---
name: clalit-mcp
description: Reads the user's Clalit Health Services records and those of linked family members (lab results, prescriptions, lab orders). Use when the user mentions Clalit, כללית, their Israeli health-fund records, blood tests, lab results, or asks an agent to look at those records. The user types their תעודת זהות, the portal CAPTCHA and the SMS code on a local sign-in page, never in the chat.
license: MIT
compatibility: Shell and internet, on the user's own residential machine. Use the clalit-mcp CLI from a git checkout (not npm).
metadata:
  version: "0.1.0"
---

# Clalit Health (clalit-mcp)

Read the user's Clalit e-services records, and those of linked family members (`--member <first name>` on the CLI, `member` on the MCP tools). Unofficial. The MCP server can also find, book and cancel appointments (family, specialists, Clalit Smile dental) and, where the host turned them on, pharmacy visits (a booked time at a pharmacy, not a medicine order); a booking or a cancellation is previewed first and confirmed by the user before it is sent.

Use the CLI when you can run shell commands on the **user's machine** with a normal residential network. Clalit sits behind Imperva; datacenter and cloud agent hosts usually get Error 16 and cannot log in.

## Setup (checkout)

```sh
git clone https://github.com/enudler/clalit-mcp.git
cd clalit-mcp
npm install
npm test
```

Every command below is run from the repo root:

```sh
npx tsx packages/cli/src/main.ts help
```

`npx skills add enudler/clalit-mcp` installs this skill for Cursor, Claude Code, Codex, and other agents that support skills.

## Login

The user must solve the portal CAPTCHA and enter the SMS OTP in a loopback browser page. Nothing is solved automatically.

```sh
npx tsx packages/cli/src/main.ts login
```

Session cookies are stored at `~/.config/clalit-mcp/session.json` (mode `0600`). Never commit or paste that file.

Never ask for the ID, the CAPTCHA or the SMS code in the chat, and never pass the ID on the command line (`login --id`): the user types them on that page.

## Reads (after login)

Use `--json` for machine-readable output.

```sh
npx tsx packages/cli/src/main.ts labs --json
npx tsx packages/cli/src/main.ts lab --ref TOKEN --json
npx tsx packages/cli/src/main.ts lab-document --ref TOKEN --out /tmp/clalit-lab.pdf
npx tsx packages/cli/src/main.ts prescriptions --json
npx tsx packages/cli/src/main.ts prescription-status --prescription NO --medication ID --form NAME --start DATE --section ID --json
npx tsx packages/cli/src/main.ts lab-orders --json
npx tsx packages/cli/src/main.ts lab-order --ref TOKEN --json
npx tsx packages/cli/src/main.ts documents --source visit_summaries --json   # hospital_summaries | medical_approvals | form17
npx tsx packages/cli/src/main.ts document --ref TOKEN --out /tmp/clalit-doc.pdf
npx tsx packages/cli/src/main.ts records --source diagnoses --json   # sensitivities | chronic_medications | medicines_purchased | medication_approvals | imaging_clinics | imaging_hospitals | imaging_external | hospital_visits | hospital_labs | referrals | appointments | recommendations | vaccinations | blood_type
npx tsx packages/cli/src/main.ts record-document --ref TOKEN --out /tmp/clalit-report.pdf
npx tsx packages/cli/src/main.ts export --out DIR      # everything above into one folder, with a README for you to read first
npx tsx packages/cli/src/main.ts refresh-session
npx tsx packages/cli/src/main.ts logout
```

An error from a list means nothing was read. Never tell the user there are none (no allergies, diagnoses, medicines, results or visits) after an error; say the list could not be read and try again later. In an export, the same goes for every list named in `export-errors.json`.

A list may say `emptyUnconfirmed: true` (on stderr without `--json`; in an export, under "Lists that came back empty without confirmation"). Never report "none" when it is set: say nothing could be confirmed and to check Clalit Online. `truncated: true` with `morePages: true` means the page links to further pages that are not read. `expiredLeftOut: true` on prescriptions means expired ones are not in the answer: ask with `--include-expired` before saying there is none. A document row with `noDocument: true` exists but has no PDF here and no ref: check Clalit Online for the file.

Labs, prescriptions and records are read up to 40 pages per search. A cut answer says `truncated: true` (in `--json` and MCP answers; on stderr otherwise; in an export, under "Lists that are not complete" in its README). Never present a cut list as complete: say it is not, and ask for a narrower range to read the rest. For labs and records, give `oldestDateRead` as about how far back the list is complete. For prescriptions it is only the oldest medicine start date seen, not how far back the read reached: ask again in narrower date ranges that overlap, and drop repeats by `prescriptionNo`.

A document or record list may say `truncated: true` with `fullPage: true`: a single day (`fullDays`), or `form17`, filled the portal's 10-row page. Say there may be more, that a narrower range will not show it, and to check Clalit Online.

A hospital lab result asked for by date or test number fails with `SEVERAL_TESTS` when several tests match: ask which one is meant, or narrow it with the test number, section (`--section`) or date; never pick one yourself. Tests that share all three can only be read from an `export`.

A per-hospital list (`hospital_summaries` documents; `hospital_labs`, `hospital_visits`, `imaging_hospitals` records) may say `incomplete: true` with `failedHospitals` (on stderr without `--json`; in an export, under "Lists that are not complete"). Never present it as complete, and never as "no records", also when it has no rows: name the hospitals that could not be read and suggest trying again later. The hospitals failed with a temporary fault or a page that was not understood (`failedHospitalsRules` names the rule).

Take `ref` and prescription row fields from list output. Do not invent tokens.

When the user wants their whole history, a copy to keep, or many results at once, run `export` once and read the
folder (its `README.md` first) instead of calling `lab` per result: one sign-in covers everything, and the folder
outlives the session.

Exit codes: `0` success, `1` operation failure, `2` usage, `3` login / Imperva block.

## MCP

Only when clalit-mcp MCP tools are already configured in the host. From a checkout, stdio MCP:

```json
{
  "mcpServers": {
    "clalit-mcp": {
      "command": "npx",
      "args": ["tsx", "packages/cli/src/main.ts", "mcp"],
      "cwd": "/absolute/path/to/clalit-mcp"
    }
  }
}
```

Tools: `list_labs`, `get_lab_result`, `get_lab_document`, `list_prescriptions`, `get_prescription_issue_status`, `list_lab_orders`, `get_lab_order`, `list_documents`, `get_document`, `list_records`, `get_record_document`, `get_hospital_lab_result`, plus `clalit_login`, `clalit_session_status` and `clalit_logout`.

When a tool says nobody is signed in, call `clalit_login` and give the user the link it returns. The user signs in on that page; with MCP, never ask for the ID, CAPTCHA or SMS code in the chat. The server keeps the session alive while it runs, until the length the user picked on the page.

## Privacy

Every record is real medical data. Anything you send to a model becomes part of that model's context.

Never paste ID numbers, cookies, session files, SMS codes, captcha images, lab PDFs, or HAR files into GitHub issues. Prefer a PR with a **sanitized** HTML fixture.

Security: see the repo [SECURITY.md](https://github.com/enudler/clalit-mcp/blob/main/SECURITY.md).
