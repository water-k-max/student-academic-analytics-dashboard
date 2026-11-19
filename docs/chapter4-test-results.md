# Chapter 4 — recorded test results (observed, not assumed)

Everything below was executed on this machine on 5 November 2026 against the code in this
repository. Nothing is copied from the plan's expected results; where an expectation existed
in the plan, it was converted into an executable assertion first, then the suite was run.
Hand-computed expectations (e.g. 30 ÷ 14 = 2.14) were derived from the seed tables on paper
before the run, so the tests do not merely echo the implementation.

Environment: Node v24.18.0 (runtime reported v24.19.0 in the suite banner), Windows 11,
zero-dependency stack, in-memory SQLite per test, real HTTP over 127.0.0.1 for the
integration tier.

## Suite results

| tier | command | tests | pass | fail | exit code |
|---|---|---|---|---|---|
| unit (services) | `node --test tests/unit.test.js` | 63 | 63 | 0 | 0 |
| integration (HTTP) | `node --test tests/integration.test.js` | 37 | 37 | 0 | 0 |
| both | `npm test` | 100 | 100 | 0 | 0 |

*Counts current as of 6 November 2026. Two additions were each recorded after an observed
run: (1) the register-edit capability ("student names and records editable by only the admin
account") — 3 service-tier tests and 2 HTTP tests, run at 59/59 and 35/35, `npm test` 94/94;
(2) upload failure explanations — a preview column report (`matchedHeader`/`aliases`/
`unmatchedHeaders`), a binary-workbook sniff refusing zip/OLE bytes with 415 in preview and
commit, and an admin Courses view so an imported catalogue is visible. Four service tests and
two HTTP tests cover them; two of my new assertions were corrected against the real contract
first (parseCsv normalises headings to snake_case, and header problems surface in `issues`,
not a separate field), then the run above was observed: 63/63 and 37/37, `npm test` 100/100
exit 0.*

The first integration run answered **20 pass / 13 fail**: every failure was one of my test's
wrong assumptions about the real contract (response field names, cookie `Max-Age` vs
`Expires`, the audit endpoint's newest-first paging, an upload search parameter named `q`),
not a product defect. Each was corrected against the actual handler before re-running; the
one genuine product defect the suites caught — a blank score cell accepted as a real zero —
was fixed in `records.setGrade` and is covered by TC12.

## Cases per plan section 4.5

| TC | What was exercised | tier | tests | result |
|---|---|---|---|---|
| TC01 | sign-in returns role + HttpOnly/SameSite=Strict cookie with bounded Max-Age; no password material in the payload; stored hash is `scrypt$…`; sign-out deletes the session row; unknown/forged token refused; unknown account and wrong password answer identically (no username enumeration) | integration | 4 | pass |
| TC02 | 8 failed attempts on one username → 9th answered 429; all 8 failures audited as `auth.failed` without the password; a different username on the same IP unaffected | integration | 1 | pass |
| TC03 | student refused on 7 admin GETs + grade POST + upload preview (403 `role does not allow`), each refusal audited `auth.denied`; lecturer sees roster of 3, 403 on admin data; role taken from the stored session, a spoofed header changes nothing | integration | 4 | pass |
| TC04 | GPA by hand: 30/14 = 2.14; 3-course weighted 36/9 = 4.00; rounding to 2 dp (2.1428→2.14) and 1 dp; CGPA 205/56 = 3.66; CGPA ≠ mean of GPAs after a rescind (3.61 vs 3.64) | unit | 5 | pass |
| TC05 | GPA unavailable cases, each with its reason: no courses, no approved grades, draft-only, score outside every band | unit | 4 | pass |
| TC06 | 8/10 = 80%; unmarked session counts in the denominator (2/4 = 50%); excused as excluded 66.7% / present 75% / absent 50%; cancelled session excluded (1/2 = 50%) | unit | 5 | pass |
| TC07 | no sessions, no eligible sessions (all cancelled), no enrolment → attendance unavailable with reasons | unit | 3 | pass |
| TC08 | trend labels; GPAs 4.57 → 4.57 → 3.36 → 2.14; changes `-, 0.00, -1.21, -1.22`; a gap period shows no point and the next change is measured from the last period with data; empty student → all null | unit | 3 | pass |
| TC09 | 70% vs 75% raises one course-scoped watch alert; GPA 0.00 raises critical; a clean student raises nothing | unit + integration | 3 + 4 | pass |
| TC10 | exactly 75% does not alert, one step below fires; GPA drop of exactly 1.00 fires (`>=`); impossible thresholds refused, stored rules untouched | unit + integration | 3 + (shared) | pass |
| TC11 | re-running the check raises nothing and reports the open alerts; duplicate insert blocked by the partial unique index; cohort CSV export with meta lines and no credentials; CSP `script-src 'self'`, nosniff, no inline handlers; 404/405 handling | unit + integration | 3 + 4 | pass |
| TC12 | scores refused: 140, −3, `abc`, `''`, `'   '` (value named in the error, no grade row, no history); DB CHECK rejects `UPDATE grades SET score = 140` outright; valid entry via API stored, classified E/1, visible on the dashboard, audited `grade.update`; form-encoded POST refused 415 | unit + integration | 5 + 3 | pass |
| TC13 | re-marking the same session is a no-op; a correction needs a reason; the session label is unique per course; marking a non-enrolled student refused | unit | 5 | pass |
| TC14 | student reads own dashboard 200, another student 403 with `access.denied` audited; report.csv scoped the same; lecturer cannot open an unassigned student (403, not in roster); administrator can | integration | 2 | pass |
| TC15 | preview returns totals + 64-hex checksum and writes nothing (`import.preview` audited); commit of tampered bytes → 409; committed file appears in the register (search `q=CSC/25/05` → total 2); strict 422 vs `skip_errors` importing the good row; grades file with 140 and an unknown student rejected; JSON to a CSV endpoint → 415; unknown kind 400/404; template round-trips through its own validator | integration | 8 | pass |
| TC16 | audit endpoint returns actor, role, action, entity, summary, IP, time; `auth.login` and `system.seed` present (seed by action filter — the trail is newest-first); `action=` filter; student/course writes audited; alert review stores reviewer + `alert.reviewed`; bad review status 400 | unit + integration | 4 + 3 | pass |
| FR14 | switching A from 5 to 4 re-derives GPA 4.57 → 4.00 on read with no score rewritten; CSV export agrees with the dashboard line-for-line; unclassifiable approved rows export score with empty letter/point; scale sanity messages (gaps, overlaps, minimum); classify boundaries 70/69/45/39 | unit + integration | 5 + (shared) | pass |

## The assertion-bite check (mutation testing)

Three temporary defects were injected into the server, the suite re-run, and the change
reverted each time (verified byte-identical afterwards). The point: a suite that passes with
a broken guard proves nothing. Logs retained in `.scratch/`.

| injected defect | expected to catch | observed |
|---|---|---|
| role gate disabled in `server/index.js` | TC03 | 30/33 — TC03's three tests failed |
| sign-in throttle limit multiplied ×100 | TC02 | 32/33 — the throttle test failed |
| commit endpoint ignoring the preview checksum | TC15 | 31/33 — both commit-integrity tests failed |

After reverting, the clean tree passed 89/89 (`npm test`, exit 0).

## Click-through of the console (by hand, in the browser)

Signed in as administrator against the running server (`npm start`), then:

1. **Changed a score** — Grade entry: Ada Okafor / CSC202 / 2024/25 Second, 52 → 82, with a
   correction reason. The console answered "saved as 82 (A = 5 points), corrected."
2. **Student view recalculated** — her cohort row moved GPA 2.14 → 2.57 (hand-check: CSC202
   was C/3; an A/5 raises Σ points 30 → 36; 36 ÷ 14 = 2.57). Her dashboard shows GPA 2.57,
   CGPA 3.77 (was 3.66), trend table −0.79 for the final period, and the results table shows
   CSC202 82 / A / 5 with the formula line "36 ÷ 14 = 2.57".
3. **Changed a threshold** — Alerts & thresholds: GPA support threshold 2.00 → 3.00. The
   console confirmed "Rule min_gpa saved at 3." and the server re-checked the current period
   at once (FR10).
4. **Adviser view recalculated** — signed in as the adviser: Ada now shows **6 open** alerts
   (the new low-GPA alert caught her 2.57 against 3.00) and the roster header reports
   "3 students · 2 with open alerts · 1 critical".
5. No browser console errors during any step; every table on the console now carries a real
   `<thead>` (12 of 12, verified by count and by re-render).

The GPA-drop alert raised earlier still quotes the 2.14 it was raised against — by design,
alerts snapshot their evidence and are never auto-resolved; a person closes them.

## What the prototype's hand-runnable cases became

The plan said TC04, TC06, TC09, TC10 and TC12 could be run by hand in the prototype. They
were all executed *by hand* first (the arithmetic above is hand-derived), and then encoded as
permanent assertions so the same cases run on every `npm test`.
