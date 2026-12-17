# Security

## Reporting

Do **not** open a public issue for vulnerabilities that could expose medical records, session cookies, or authentication weaknesses.

Report privately through this repository: `Security` → `Report a vulnerability`.

Include:

- Description and impact
- Reproduction **without** real PHI, real cookies, or full HAR dumps
- Sanitized HTML snippets or redacted maps only

## Project rules

- No CAPTCHA, Imperva, or SMS OTP bypass code will be accepted.
- No commits of `*.har`, cookies, `session.json`, or personal lab PDFs.
- It acts only for the signed-in person and the family members Clalit Online already links to them.
- The only writes are booking and cancelling an appointment or a pharmacy visit, off unless `CLALIT_ALLOW_BOOKING=1`.
- Requests go to the Clalit portal only, except pharmacy visits, off unless `CLALIT_ALLOW_PHARMACY=1`: those also go to `clalitmyvisit.clalit.co.il` and `central.qnomy.com`, the booking service the portal hands the member over to, with the hand-over the portal issued and no portal cookies. The token that buys is never written to disk.
