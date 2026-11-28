# Student Academic Analytics Dashboard — backend and wired console

Three-tier implementation of the Chapters 1–5 design: a browser console (`public/`), an
application tier (`server/`), and a relational data tier (SQLite), with no npm dependencies —
the HTTP server, session store, password hashing and CSV reader are all built on Node
standard library modules (`node:http`, `node:crypto`, `node:sqlite`).

The console is no longer the prototype's hardcoded page: it reads everything from the API,
and every number it shows is derived by the server from the current data and configuration.

## Run it

Node **22.5+** (uses built-in `node:sqlite`). No install step — there are no dependencies.

```
npm run seed      # creates data/dashboard.sqlite and loads demonstration data
npm start         # http://localhost:4123 (set PORT to change)
npm test          # the whole suite: 100 tests
```

`npm run reset` deletes and re-seeds the database; `npm run backup` copies it aside.

Demonstration sign-ins (fake accounts over fake records, per 3.13 — remove before any real
deployment, or set `SEED_ADMIN_PASSWORD` / `SEED_LECTURER_PASSWORD` / `SEED_STUDENT_PASSWORD`
before the first seed):

| role          | username     | password        |
|---------------|--------------|-----------------|
| administrator | `admin`      | `Admin#2026`    |
| lecturer      | `lecturer1`  | `Lecturer#2026` |
| student       | `ada.okafor`, `tunde.bello`, `chioma.eze` | `Student#2026` |

The seed loads 3 students, 4 semesters (2023/24 First → 2024/25 Second), 5 courses per
semester, grades, attendance sessions and marks, and lets the alert rules raise the alerts
they genuinely catch on that data.

## Test it

```
npm test                 # node --test tests/*.test.js — exits non-zero on any failure
npm run test:unit        # service-tier arithmetic (TC04–TC13, TC16, FR14, CSV)
npm run test:integration # real server over real HTTP (TC01–TC03, TC11, TC12, TC14–TC16)
```

Observed results and the mutation checks that prove the assertions bite are recorded in
[docs/chapter4-test-results.md](docs/chapter4-test-results.md).

### Editing the register (administrator only)

The admin **Students** view can correct a student's **full name** and **matric number** in
place (`Edit` beside the row → `PATCH /api/admin/students/:id`); grades, enrolments and
attendance stay linked to the student, so renumbering moves the history with them. A matric
number already on the register is refused with the other student named, and every change is
audited as `student.update`. The same endpoint also accepts `department`, `programme`,
`level` and `status`, but the console only sends the two identity fields. New students arrive
by the **Add one student** form or the **Upload records** flow — both administrator-only, as
is every write path on the register; lecturers and students have read-only access to what
their scope allows.

## Map

| Tier | Files |
|---|---|
| Presentation | `public/index.html`, `public/app.js`, `public/styles.css` |
| HTTP + routing + role gate | `server/index.js`, `server/routes/api.js` |
| Services (all business rules) | `server/services/{grading,attendance,trends,alerts,dashboard,records,import,csv,reports,audit,settings}.js` |
| Data | `server/schema.sql`, `server/config.js` (open + migrate), `data/dashboard.sqlite` |
| Entry points | `scripts/start.js`, `scripts/seed.js`, `scripts/reset.js`, `scripts/backup.js` |

## The API

Every `/api/*` route enforces the role on the server before the handler reads a row
(`administrator`, `lecturer`, `student`; `STAFF` = lecturer + administrator). Refusals are
logged as `auth.denied`. Sessions are server-side rows keyed by `sha256(token)`; the cookie
is `HttpOnly`, `SameSite=Strict`, `Path=/` with a bounded `Max-Age`.

```
POST /api/auth/login          POST /api/auth/logout          GET  /api/session
GET  /api/students/:id/dashboard     (own record, or scoped staff)
GET  /api/students/:id/report.csv    (same scope; attachment, no credentials inside)
GET  /api/roster                     (STAFF — only students assigned to you)
POST /api/alerts/:id/review           (STAFF — status: reviewed | dismissed | active)
GET/POST /api/admin/students   PATCH /api/admin/students/:id
POST /api/admin/students/:id/deactivate    POST /api/admin/students/:id/advisers
GET/POST /api/admin/courses   GET/POST /api/admin/semesters
POST /api/admin/grades        GET/POST /api/admin/sessions    POST /api/admin/attendance
GET  /api/admin/audit?action=&limit=&offset=
GET  /api/admin/rules         PUT  /api/admin/rules/:id
PUT  /api/admin/grade-scale   GET/PUT /api/admin/settings(/:key)
POST /api/admin/alerts/evaluate
GET  /api/admin/cohort        GET /api/admin/reports/cohort.csv
GET  /api/admin/import/kinds  GET /api/admin/import/template/:kind
POST /api/admin/import/:kind/preview     POST /api/admin/import/:kind/commit
```

## Upload of student names and records (FR3, FR5, FR7, FR13)

**Preview-then-commit.** `POST /api/admin/import/:kind/preview` parses and validates the
whole file, writes nothing, and returns `totals {dataRows, validRows, rejectedRows}`,
per-row `issues`, a `sample`, and a 64-hex `checksum` of the exact bytes. The console then
calls `POST /api/admin/import/:kind/commit?checksum=…&mode=strict|skip_errors`; the commit
re-runs the same parser and refuses (409) any file whose bytes no longer match the previewed
checksum, so the commit cannot import what the administrator did not see. A file containing
any invalid row is refused in strict mode (422, nothing written); `skip_errors` imports the
valid rows and reports the rest. Each commit is a single transaction. `GET
/api/admin/import/template/:kind` downloads a template that passes its own validator.

CSV handling (RFC4180): quoted commas and newlines, `""` escapes, CRLF and BOM tolerated;
problem rows are reported by the line number the spreadsheet shows.

Kinds and required columns (every column also accepts common aliases — `matric_no`,
`reg_no`, `name`, `units`, `mark`, … — see `IMPORT_KINDS` in `server/services/import.js`):

| kind | required columns | optional |
|---|---|---|
| `students` | student_number, full_name, department, programme, level | status, adviser_username, username, password (creates the sign-in account in the same pass) |
| `courses` | course_code, course_title, credit_units | department |
| `semesters` | academic_year, semester_name | date_started, date_ended, status |
| `enrollments` | student_number, course_code, academic_year, semester_name | status |
| `grades` | student_number, course_code, academic_year, semester_name, score | status (draft/approved/rescinded) |
| `attendance_summary` | student_number, course_code, academic_year, semester_name, sessions_expected, sessions_attended | sessions_excused, session_prefix (expanded into real session rows so percentages stay derived) |
| `attendance_marks` | student_number, course_code, academic_year, semester_name, session_label, status (present/absent/excused/cancelled) | session_date, note |

A blank score cell is **not** a zero: grade import refuses it (as does `POST
/api/admin/grades`), because `Number('') === 0` would otherwise file a missing mark as a
genuine F.


## Security (design 3.13)

- Passwords: `scrypt` (node:crypto) with per-user salt; only the hash is stored. Seed
  accounts use documented demo passwords and are marked as fake.
- Sessions: random 256-bit token, cookie carries only the token, the server stores its
  sha256. Server-side expiry and sign-out; the row behind a signed-out token is deleted.
- Authorisation: role checked in the HTTP tier before the handler runs; data scope (a
  student's own record, a lecturer's assigned students) checked in the service tier; both
  refusal classes are audited.
- State-changing endpoints require a non-simple `Content-Type` (`application/json` /
  `text/csv`), which blocks cross-site form posts on top of `SameSite=Strict`.
- Sign-in throttle: 8 failures per (IP, username) in 10 minutes → 429. Failures are audited
  without ever writing the attempted password.
- Console served with `Content-Security-Policy: default-src 'self'; script-src 'self'` (no
  inline script, no inline handlers) and `X-Content-Type-Options: nosniff`.
- The audit trail records actor, role, action, entity, summary, IP and time for grades,
  attendance, rules, scale, settings, imports, alert review, sign-ins and denials.

  (`matchedColumns[].matchedHeader` / `aliases`, `unmatchedHeaders`) that the console renders
  as a table of what the import needed vs what the file had, above the per-row problems.
- The student sign-in accounts are created by seed or upload with one shared demo password
  pattern; there is no self-service password reset in this build.
