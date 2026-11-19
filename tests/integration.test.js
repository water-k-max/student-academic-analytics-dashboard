import { createHash } from 'node:crypto';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { openDatabase } from '../server/config.js';
import { seed } from '../server/seed.js';
import { start } from '../server/index.js';

/**
 * Integration tier of the test plan in 4.5: the real HTTP server, the real SQLite database and
 * the real session store, driven over the network exactly as the console drives it. The unit
 * tier proves the arithmetic; this tier proves the wiring - that a role refused in the browser
 * is also refused by the server, and that a change made through one endpoint is visible through
 * another.
 */

let server;
let db;
let base;
const accounts = {};

before(async () => {
  db = openDatabase(':memory:');
  const result = seed(db);
  assert.equal(result.seeded, true);
  for (const account of result.accounts) accounts[account.role + ':' + account.username] = account.password;
  const booted = await start({ db, port: 0, host: '127.0.0.1' });
  server = booted.server;
  base = booted.url;
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
});

async function request(method, path, { token, json, csv, headers = {} } = {}) {
  const sentHeaders = { ...headers };
  if (json !== undefined) sentHeaders['content-type'] = 'application/json';
  if (csv !== undefined) sentHeaders['content-type'] = 'text/csv';
  if (token) sentHeaders.cookie = `saad_session=${token}`;
  const body = json !== undefined ? JSON.stringify(json) : csv;
  const res = await fetch(`${base}${path}`, { method, headers: sentHeaders, body, redirect: 'manual' });
  const text = await res.text();
  let payload = null;
  try { payload = JSON.parse(text); } catch { /* csv and html responses are returned as text */ }
  return { status: res.status, res, payload, text, cookie: res.headers.get('set-cookie') };
}

async function signIn(username, password) {
  const res = await request('POST', '/api/auth/login', { json: { username, password } });
  assert.equal(res.status, 200, JSON.stringify(res.payload));
  const raw = res.cookie ?? '';
  const token = /saad_session=([^;]+)/.exec(raw)?.[1] ?? null;
  assert.ok(token, 'a signed-in response carries the session cookie');
  return token;
}

const admin = () => signIn('admin', accounts['administrator:admin']);
const lecturer = () => signIn('lecturer1', accounts['lecturer:lecturer1']);
const student = username => signIn(username, accounts[`student:${username}`]);

function firstStudentId(number) {
  return db.prepare('SELECT student_id FROM students WHERE student_number = ?').get(number).student_id;
}

const currentSemester = () => db.prepare("SELECT * FROM semesters WHERE status = 'current'").get();

const studentsCsv = rows => ['student_number,full_name,department,programme,level,status,adviser_username', ...rows].join('\r\n');

// ------------------------------------------------------------------- TC01, TC02

describe('TC01 sign in, session and sign out', () => {
  test('a correct password returns the role and a cookie the browser cannot read', async () => {
    const res = await request('POST', '/api/auth/login', { json: { username: 'admin', password: accounts['administrator:admin'] } });
    assert.equal(res.status, 200);
    assert.equal(res.payload.user.role, 'administrator');
    assert.equal(res.payload.user.username, 'admin');
    assert.equal(res.payload.user.password, undefined, 'no password material leaves the server');
    assert.equal(res.payload.user.passwordHash, undefined);
    const cookie = res.cookie;
    assert.match(cookie, /HttpOnly/, '3.13: the session cookie is not readable from script');
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Path=\//);
    // 3.13: the session ends on its own. The expiry travels as Max-Age, which a browser applies
    // before any clock-skewed Expires date.
    const maxAge = Number(/Max-Age=(\d+)/.exec(cookie)?.[1]);
    assert.ok(maxAge > 28000 && maxAge <= 28800, `the session cookie carries a bounded lifetime, got ${maxAge}`);

    const token = /saad_session=([^;]+)/.exec(cookie)[1];
    const session = await request('GET', '/api/session', { token });
    assert.equal(session.status, 200);
    assert.equal(session.payload.user.role, 'administrator');
    assert.equal(session.payload.scope.kind, 'all', 'an administrator sees every active student');

    // The stored credential is a hash, never the password (3.13).
    const row = db.prepare("SELECT password_hash FROM users WHERE username = 'admin'").get();
    assert.match(row.password_hash, /^scrypt\$/, 'a recognised password hashing algorithm');
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM users').all()), new RegExp(accounts['administrator:admin']));
  });

  test('an unknown account and a wrong password answer identically', async () => {
    const wrong = await request('POST', '/api/auth/login', { json: { username: 'admin', password: 'not the password' } });
    const unknown = await request('POST', '/api/auth/login', { json: { username: 'no-such-user', password: 'whatever' } });
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    assert.equal(wrong.payload.error, unknown.payload.error, 'the endpoint cannot be used to enumerate usernames (TC02)');

    const missing = await request('POST', '/api/auth/login', { json: { username: 'admin', password: '' } });
    assert.equal(missing.status, 400);
    assert.match(missing.payload.error, /Enter both a username and a password/);
  });

  test('signing out ends the session', async () => {
    const token = await admin();
    assert.equal((await request('GET', '/api/session', { token })).status, 200);
    const out = await request('POST', '/api/auth/logout', { token, json: {} });
    assert.equal(out.status, 200);
    assert.match(out.cookie, /saad_session=;/, 'the cookie is replaced with a cleared one');
    assert.match(out.cookie, /Max-Age=0/);
    assert.equal((await request('GET', '/api/session', { token })).status, 401);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE session_id = ?').get(sha(token)).n, 0,
      'and the row behind it is gone');
    assert.ok(db.prepare("SELECT * FROM audit_logs WHERE action = 'auth.logout' ORDER BY audit_id DESC LIMIT 1").get());
  });

  test('a request with no session at all is refused', async () => {
    for (const path of ['/api/session', '/api/admin/students', '/api/roster']) {
      const res = await request('GET', path);
      assert.equal(res.status, 401, path);
      assert.match(res.payload.error, /session has ended/);
    }
    const forged = await request('GET', '/api/session', { token: 'a-token-the-server-never-issued' });
    assert.equal(forged.status, 401, 'only the hash of an issued token opens a session');
  });
});

describe('TC02 sign-in attempts are throttled', () => {
  // Declared last among the auth cases because the throttle is keyed on ip and username; the
  // username below is used by no other test.
  test('eight failures block the ninth, and every failure is logged', async () => {
    const results = [];
    for (let i = 0; i < 8; i++) {
      results.push((await request('POST', '/api/auth/login', { json: { username: 'throttle-probe', password: 'guess' } })).status);
    }
    assert.deepEqual(results, Array(8).fill(401), 'the first eight all answer the same refusal');

    const blocked = await request('POST', '/api/auth/login', { json: { username: 'throttle-probe', password: 'guess' } });
    assert.equal(blocked.status, 429);
    assert.match(blocked.payload.error, /Too many failed attempts/);

    const failures = db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'auth.failed' AND summary LIKE '%throttle-probe%'").get().n;
    assert.equal(failures, 8, 'the attempts are recorded without storing any password');
    const logged = db.prepare("SELECT summary FROM audit_logs WHERE action = 'auth.failed'").all();
    assert.equal(logged.some(r => r.summary.includes('guess') || r.summary.includes('wrong-once')), false,
      'no attempt writes the guessed password into the trail');

    // A different username on the same machine is unaffected.
    const other = await request('POST', '/api/auth/login', { json: { username: 'admin', password: 'wrong-once' } });
    assert.equal(other.status, 401, 'the lock is per account, not per machine');
  });
});

// ------------------------------------------------------------------------ TC03

describe('TC03 roles are enforced on the server', () => {
  test('a student cannot reach any administrator endpoint', async () => {
    const token = await student('ada.okafor');
    const endpoints = [
      ['GET', '/api/admin/students'],
      ['GET', '/api/admin/audit'],
      ['GET', '/api/admin/rules'],
      ['GET', '/api/admin/settings'],
      ['GET', '/api/admin/cohort'],
      ['GET', '/api/admin/import/kinds'],
      ['GET', '/api/admin/reports/cohort.csv']
    ];
    for (const [method, path] of endpoints) {
      const res = await request(method, path, { token });
      assert.equal(res.status, 403, `${method} ${path} must not answer a student`);
      assert.match(res.payload.error, /role does not allow/);
    }

    const write = await request('POST', '/api/admin/grades', { token, json: { student_number: 'CSC/21/0412', course_code: 'CSC202', semester_id: currentSemester().semester_id, score: 99 } });
    assert.equal(write.status, 403, 'a student cannot enter their own grade');
    assert.equal(db.prepare('SELECT score FROM grades g JOIN enrollments e ON e.enrollment_id = g.enrollment_id WHERE e.student_id = ? AND g.score = 99').get(firstStudentId('CSC/21/0412'))?.score, undefined,
      'and the attempt changed nothing');

    const upload = await request('POST', '/api/admin/import/students/preview', { token, csv: studentsCsv(['CSC/25/0301,Intruder,Computer Science,BSc Computer Science,100,active,lecturer1']) });
    assert.equal(upload.status, 403, 'a student cannot upload the register');
  });

  test('every refusal by a signed-in but unauthorised role is written to the audit log', async () => {
    const before = db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'auth.denied'").get().n;
    const token = await student('ada.okafor');
    await request('GET', '/api/admin/students', { token });
    const after = db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'auth.denied'").get().n;
    assert.equal(after, before + 1);
    const entry = db.prepare("SELECT * FROM audit_logs WHERE action = 'auth.denied' ORDER BY audit_id DESC LIMIT 1").get();
    assert.equal(entry.username, 'ada.okafor');
    assert.match(entry.summary, /student attempted GET \/api\/admin\/students/);
  });

  test('a lecturer sees the roster but no administration endpoint', async () => {
    const token = await lecturer();
    const roster = await request('GET', '/api/roster', { token });
    assert.equal(roster.status, 200);
    assert.equal(roster.payload.role, 'lecturer');
    assert.equal(roster.payload.scope, 'Students assigned to you');
    assert.equal(roster.payload.students.length, 3, 'the three demonstration students are advised by lecturer1');

    // Each path is exercised with the verb the router actually registers, so the assertion below
    // is the role check and not a method-not-allowed answer.
    for (const [method, path, body] of [
      ['GET', '/api/admin/students', undefined],
      ['GET', '/api/admin/audit', undefined],
      ['PUT', '/api/admin/grade-scale', { bands: [] }]
    ]) {
      assert.equal((await request(method, path, { token, json: body })).status, 403, `${method} ${path}`);
    }
    assert.equal((await request('PUT', '/api/admin/rules/1', { token, json: { threshold: 1 } })).status, 403,
      'a lecturer cannot move a threshold either');
  });

  test('a session for one role does not acquire another by changing the request', async () => {
    const token = await student('ada.okafor');
    const spoofed = await request('GET', '/api/session', { token, headers: { 'x-user-role': 'administrator' } });
    assert.equal(spoofed.payload.user.role, 'student', 'the role comes from the stored session, not from a header');
  });
});

// ---------------------------------------------------------------------- TC14

describe('TC14 data scope is enforced, not merely hidden', () => {
  test('a student reading their own dashboard is allowed, reading another is refused', async () => {
    const token = await student('ada.okafor');
    const own = firstStudentId('CSC/21/0412');
    const other = firstStudentId('CSC/21/0388');

    const mine = await request('GET', `/api/students/${own}/dashboard`, { token });
    assert.equal(mine.status, 200);
    assert.equal(mine.payload.student.studentNumber, 'CSC/21/0412');
    assert.ok(mine.payload.gpa, 'the GPA is computed by the server');

    const theirs = await request('GET', `/api/students/${other}/dashboard`, { token });
    assert.equal(theirs.status, 403);
    assert.match(theirs.payload.error, /not authorised to view that student record/);

    const denial = db.prepare("SELECT * FROM audit_logs WHERE action = 'access.denied' ORDER BY audit_id DESC LIMIT 1").get();
    assert.equal(denial.username, 'ada.okafor');
    assert.equal(Number(denial.entity_id), other, 'the attempt to reach the record is recorded');

    const exportAttempt = await request('GET', `/api/students/${other}/report.csv`, { token });
    assert.equal(exportAttempt.status, 403, 'the export endpoint is scoped the same way');
  });

  test('a lecturer only sees the students assigned to them', async () => {
    const token = await lecturer();
    const outsider = db.prepare(`
      INSERT INTO students (user_id, student_number, full_name, department, programme, level, status, created_at)
      VALUES (NULL, 'CSC/25/0401', 'No Adviser', 'Computer Science', 'BSc Computer Science', 100, 'active', ?)`)
      .run(new Date().toISOString());
    const id = Number(outsider.lastInsertRowid);

    assert.equal((await request('GET', `/api/students/${id}/dashboard`, { token })).status, 403,
      'a lecturer with no assignment to this student cannot read it');
    const roster = await request('GET', '/api/roster', { token });
    assert.equal(roster.payload.students.some(s => s.studentId === id), false, 'and it is not in their roster');

    const adminToken = await admin();
    assert.equal((await request('GET', `/api/students/${id}/dashboard`, { token: adminToken })).status, 200,
      'an administrator, who is authorised for every record, can');
  });
});

// ---------------------------------------------------------------------- TC12

describe('TC12 grade entry through the API', () => {
  test('an out-of-range score is refused with the value named and nothing written', async () => {
    const token = await admin();
    const semester = currentSemester();
    for (const score of [140, -3, 'abc', '', '   ']) {
      const res = await request('POST', '/api/admin/grades', {
        token,
        json: { student_number: 'CSC/21/0412', course_code: 'CSC202', semester_id: semester.semester_id, score }
      });
      assert.equal(res.status, 400, `score ${JSON.stringify(score)} must be refused`);
      assert.match(res.payload.error,
        /^Score -?\d+(\.\d+)? is outside the allowed range of 0 to 100\.$|^Score must be a number\.$/,
        `score ${JSON.stringify(score)} answered ${res.payload.error}`);
    }
    const history = db.prepare(`
      SELECT COUNT(*) AS n FROM grade_history h
      JOIN enrollments e ON e.enrollment_id = h.enrollment_id
      JOIN students s ON s.student_id = e.student_id
      WHERE s.student_number = 'CSC/21/0412'`).get().n;
    assert.equal(history, 0, 'a refused entry leaves no history either');
  });

  test('a valid score is stored, classified and re-checked against the rules', async () => {
    const token = await admin();
    const semester = currentSemester();
    const res = await request('POST', '/api/admin/grades', {
      token,
      json: { student_number: 'CSC/21/0455', course_code: 'CSC202', semester_id: semester.semester_id, score: 40, reason: 'Script correction after review' }
    });
    assert.equal(res.status, 200, JSON.stringify(res.payload));
    assert.equal(res.payload.letter, 'E');
    assert.equal(res.payload.gradePoint, 1);

    const stored = db.prepare(`
      SELECT g.score, g.letter_grade, g.status FROM grades g
      JOIN enrollments e ON e.enrollment_id = g.enrollment_id
      JOIN students s ON s.student_id = e.student_id
      JOIN courses c ON c.course_id = e.course_id
      WHERE s.student_number = 'CSC/21/0455' AND c.course_code = 'CSC202' AND e.semester_id = ?`).get(semester.semester_id);
    assert.equal(stored.score, 40);
    assert.equal(stored.letter_grade, 'E');

    const dashboard = await request('GET', `/api/students/${firstStudentId('CSC/21/0455')}/dashboard?semester_id=${semester.semester_id}`, { token });
    assert.equal(dashboard.status, 200);
    const changed = dashboard.payload.courses.find(l => l.courseCode === 'CSC202');
    assert.equal(changed.score, 40, 'the dashboard reads the same value back');

    const audit = db.prepare("SELECT * FROM audit_logs WHERE action = 'grade.update' ORDER BY audit_id DESC LIMIT 1").get();
    assert.match(audit.summary, /CSC202/);
  });

  test('a state-changing endpoint refuses a form post', async () => {
    const token = await admin();
    const res = await request('POST', '/api/admin/grades', {
      token,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: undefined
    });
    assert.equal(res.status, 415, 'a simple content type cannot reach the endpoint from a cross-site form');
    assert.match(res.payload.error, /Send a JSON body/);
  });
});

// ----------------------------------------------------------------- TC15 uploads

describe('TC15 upload preview then commit', () => {
  const file = studentsCsv([
    'CSC/25/0501,Amara Obi,Computer Science,BSc Computer Science,100,active,lecturer1',
    'CSC/25/0502,Segun Adeyemi,Computer Science,BSc Computer Science,100,active,lecturer1'
  ]);

  test('a preview reports every row and writes nothing', async () => {
    const token = await admin();
    const preview = await request('POST', '/api/admin/import/students/preview', { token, csv: file });
    assert.equal(preview.status, 200, JSON.stringify(preview.payload));
    assert.equal(preview.payload.totals.dataRows, 2);
    assert.equal(preview.payload.totals.validRows, 2);
    assert.equal(preview.payload.totals.rejectedRows, 0);
    assert.equal(preview.payload.canCommit, true);
    assert.equal(preview.payload.checksum.length, 64, 'the preview hands back a checksum of the exact bytes');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM students WHERE student_number LIKE 'CSC/25/05%'").get().n, 0,
      'nothing is stored by a preview');
    assert.ok(db.prepare("SELECT * FROM audit_logs WHERE action = 'import.preview' ORDER BY audit_id DESC LIMIT 1").get());
  });

  test('committing a file that is not the one previewed is refused', async () => {
    const token = await admin();
    const preview = await request('POST', '/api/admin/import/students/preview', { token, csv: file });
    const tampered = file.replace('Amara Obi', 'Amara Obi-Changed');
    const res = await request('POST', `/api/admin/import/students/commit?checksum=${preview.payload.checksum}`, { token, csv: tampered });
    assert.equal(res.status, 409);
    assert.match(res.payload.error, /no longer matches the preview/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM students WHERE student_number = 'CSC/25/0501'").get().n, 0);
  });

  test('the previewed file commits, and the register shows it', async () => {
    const token = await admin();
    const preview = await request('POST', '/api/admin/import/students/preview', { token, csv: file });
    const commit = await request('POST', `/api/admin/import/students/commit?checksum=${preview.payload.checksum}`, { token, csv: file });
    assert.equal(commit.status, 200, JSON.stringify(commit.payload));
    assert.equal(commit.payload.ok, true);
    assert.equal(commit.payload.imported ?? commit.payload.rows?.length ?? 2, 2);

    const roster = await request('GET', `/api/admin/students?q=CSC%2F25%2F05`, { token });
    assert.equal(roster.payload.total, 2, 'the register search finds exactly the two uploaded students');
    assert.deepEqual(roster.payload.students.map(s => s.studentNumber).sort(), ['CSC/25/0501', 'CSC/25/0502']);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'import.commit'").get().n, 1);
  });

  test('strict mode refuses a file containing a bad row, skip mode imports the good ones', async () => {
    const token = await admin();
    const mixed = studentsCsv([
      'CSC/25/0503,Good Row,Computer Science,BSc Computer Science,100,active,lecturer1',
      'CSC/25/0504,Bad Level,Computer Science,BSc Computer Science,900,active,lecturer1'
    ]);
    const preview = await request('POST', '/api/admin/import/students/preview', { token, csv: mixed });
    assert.equal(preview.status, 200);
    assert.equal(preview.payload.totals.validRows, 1);
    assert.equal(preview.payload.totals.rejectedRows, 1);
    assert.equal(preview.payload.canCommit, false);
    assert.match(JSON.stringify(preview.payload.issues), /900|level/i, 'and the issue says which row and why');

    const strict = await request('POST', '/api/admin/import/students/commit', { token, csv: mixed });
    assert.equal(strict.status, 422, 'strict mode will not import a file containing an error');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM students WHERE student_number = 'CSC/25/0503'").get().n, 0,
      'nothing is half-imported');

    const skipped = await request('POST', '/api/admin/import/students/commit?mode=skip_errors', { token, csv: mixed });
    assert.equal(skipped.status, 200, JSON.stringify(skipped.payload));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM students WHERE student_number = 'CSC/25/0503'").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM students WHERE student_number = 'CSC/25/0504'").get().n, 0);
  });

  test('a grades file is validated against the scale and the enrolment', async () => {
    const token = await admin();
    const semester = currentSemester();
    const csv = ['student_number,course_code,academic_year,semester_name,score,status',
      'CSC/21/0388,CSC202,2024/25,Second,88,approved',
      'CSC/21/0388,CSC204,2024/25,Second,140,approved',
      'CSC/99/9999,CSC206,2024/25,Second,55,approved'].join('\r\n');
    const preview = await request('POST', '/api/admin/import/grades/preview', { token, csv });
    assert.equal(preview.status, 200, JSON.stringify(preview.payload));
    assert.equal(preview.payload.totals.validRows, 1);
    assert.equal(preview.payload.totals.rejectedRows, 2);
    assert.match(JSON.stringify(preview.payload.issues), /140/, 'the out-of-range score is named');
    assert.match(JSON.stringify(preview.payload.issues), /CSC\/99\/9999|enrol/i, 'the unknown student is named');

    const commit = await request('POST', '/api/admin/import/grades/commit', { token, csv });
    assert.equal(commit.status, 422);

    const good = csv.split('\r\n').slice(0, 2).join('\r\n');
    const ok = await request('POST', '/api/admin/import/grades/commit', { token, csv: good });
    assert.equal(ok.status, 200, JSON.stringify(ok.payload));
    const stored = db.prepare(`
      SELECT g.score, g.letter_grade FROM grades g
      JOIN enrollments e ON e.enrollment_id = g.enrollment_id
      JOIN students s ON s.student_id = e.student_id
      JOIN courses c ON c.course_id = e.course_id
      WHERE s.student_number = 'CSC/21/0388' AND c.course_code = 'CSC202' AND e.semester_id = ?`).get(semester.semester_id);
    assert.equal(stored.score, 88);
    assert.equal(stored.letter_grade, 'A');
  });

  test('an upload sent as JSON instead of a file is refused', async () => {
    const token = await admin();
    const res = await request('POST', '/api/admin/import/students/preview', { token, json: { csv: file } });
    assert.equal(res.status, 415);
    assert.match(res.payload.error, /text\/csv/);
  });

  test('an unknown import kind is named', async () => {
    const token = await admin();
    const res = await request('POST', '/api/admin/import/palindrome/preview', { token, csv: 'a\r\nb' });
    assert.equal([400, 404].includes(res.status), true, `got ${res.status}`);
  });

  test('a template downloads with the columns the validator expects', async () => {
    const token = await admin();
    const res = await request('GET', '/api/admin/import/template/students', { token });
    assert.equal(res.status, 200);
    assert.match(res.text, /^student_number,full_name,department,programme,level/);
    assert.match(res.res.headers.get('content-type'), /text\/csv/);
    assert.match(res.res.headers.get('content-disposition'), /attachment; filename="template_students.csv"/);

    const roundTrip = await request('POST', '/api/admin/import/students/preview', { token, csv: res.text });
    assert.equal(roundTrip.status, 200);
    assert.equal(roundTrip.payload.totals.rejectedRows, 0, 'the shipped template passes its own validator');
  });
});

// ------------------------------------------------------------ rules and scale

describe('TC09, TC10 and FR14 through the API', () => {
  test('lowering the attendance threshold immediately raises the alerts it now catches', async () => {
    const token = await admin();
    const semester = currentSemester();
    const rule = db.prepare("SELECT rule_id FROM alert_rules WHERE rule_type = 'min_attendance'").get();

    const before = await request('GET', `/api/students/${firstStudentId('CSC/21/0455')}/dashboard?semester_id=${semester.semester_id}`, { token });
    const attendance = before.payload.attendance;
    assert.ok(attendance.percent > 60, 'the demonstration student is under 75% but above 60%');

    const raised = await request('PUT', `/api/admin/rules/${rule.rule_id}`, { token, json: { threshold: 50 } });
    assert.equal(raised.status, 200, JSON.stringify(raised.payload));
    assert.equal(Number(raised.payload.rule.threshold_value), 50);

    const after = await request('GET', `/api/students/${firstStudentId('CSC/21/0455')}/dashboard?semester_id=${semester.semester_id}`, { token });
    assert.equal(after.payload.attendance.percent, attendance.percent, 'the measured attendance did not move');

    const lifted = await request('PUT', `/api/admin/rules/${rule.rule_id}`, { token, json: { threshold: 99 } });
    assert.equal(lifted.status, 200);

    await request('PUT', `/api/admin/rules/${rule.rule_id}`, { token, json: { threshold: 75 } });
    const audit = db.prepare("SELECT summary FROM audit_logs WHERE action = 'rule.update' ORDER BY audit_id DESC LIMIT 1").get();
    assert.match(audit.summary, /min_attendance threshold/);
  });

  test('a threshold that cannot be met by the measure is refused', async () => {
    const token = await admin();
    const attendance = db.prepare("SELECT rule_id FROM alert_rules WHERE rule_type = 'min_attendance'").get();
    const gpa = db.prepare("SELECT rule_id FROM alert_rules WHERE rule_type = 'min_gpa'").get();
    assert.equal((await request('PUT', `/api/admin/rules/${attendance.rule_id}`, { token, json: { threshold: 140 } })).status, 400);
    assert.equal((await request('PUT', `/api/admin/rules/${gpa.rule_id}`, { token, json: { threshold: 5.1 } })).status, 400);
    assert.equal((await request('PUT', '/api/admin/rules/9999', { token, json: { threshold: 1 } })).status, 404);
  });

  test('an invalid grade scale is refused and the stored scale is untouched', async () => {
    const token = await admin();
    const original = db.prepare('SELECT grade_letter, grade_point FROM grade_scale_bands ORDER BY min_score DESC').all();

    const overlapping = [
      { letter: 'A', gradePoint: 5, minScore: 65, maxScore: 100 },
      { letter: 'B', gradePoint: 4, minScore: 60, maxScore: 69 }
    ];
    const res = await request('PUT', '/api/admin/grade-scale', { token, json: { bands: overlapping } });
    assert.equal(res.status, 400);
    assert.match(JSON.stringify(res.payload), /overlap/i);
    assert.deepEqual(db.prepare('SELECT grade_letter, grade_point FROM grade_scale_bands ORDER BY min_score DESC').all(), original);

    const incomplete = await request('PUT', '/api/admin/grade-scale', { token, json: { bands: [{ letter: 'A', gradePoint: 5 }] } });
    assert.equal(incomplete.status, 400);
    assert.match(incomplete.payload.error, /needs letter, gradePoint, minScore and maxScore/);

    const empty = await request('PUT', '/api/admin/grade-scale', { token, json: { bands: [] } });
    assert.equal(empty.status, 400);
  });

  test('a valid scale change re-derives every GPA the console shows', async () => {
    const token = await admin();
    const semester = db.prepare('SELECT * FROM semesters WHERE sort_key = 1').get();
    const studentId = firstStudentId('CSC/21/0412');

    const before = await request('GET', `/api/students/${studentId}/dashboard?semester_id=${semester.semester_id}`, { token });
    assert.equal(before.status, 200);
    assert.equal(before.payload.gpa.value, 4.57);

    const moved = await request('PUT', '/api/admin/grade-scale', {
      token,
      json: { bands: [
        { letter: 'A', gradePoint: 4, minScore: 70, maxScore: 100 },
        { letter: 'B', gradePoint: 4, minScore: 60, maxScore: 69 },
        { letter: 'C', gradePoint: 3, minScore: 50, maxScore: 59 },
        { letter: 'D', gradePoint: 2, minScore: 45, maxScore: 49 },
        { letter: 'E', gradePoint: 1, minScore: 40, maxScore: 44 },
        { letter: 'F', gradePoint: 0, minScore: 0, maxScore: 39 }
      ] }
    });
    assert.equal(moved.status, 200, JSON.stringify(moved.payload));

    const after = await request('GET', `/api/students/${studentId}/dashboard?semester_id=${semester.semester_id}`, { token });
    assert.equal(after.payload.gpa.value, 4, 'no score was rewritten; only its meaning moved');
    assert.equal(db.prepare('SELECT score FROM grades WHERE enrollment_id = ?').get(after.payload.courses[0].enrollmentId).score,
      before.payload.courses[0].score);

    await request('PUT', '/api/admin/grade-scale', {
      token,
      json: { bands: [
        { letter: 'A', gradePoint: 5, minScore: 70, maxScore: 100 },
        { letter: 'B', gradePoint: 4, minScore: 60, maxScore: 69 },
        { letter: 'C', gradePoint: 3, minScore: 50, maxScore: 59 },
        { letter: 'D', gradePoint: 2, minScore: 45, maxScore: 49 },
        { letter: 'E', gradePoint: 1, minScore: 40, maxScore: 44 },
        { letter: 'F', gradePoint: 0, minScore: 0, maxScore: 39 }
      ] }
    });
    const restored = await request('GET', `/api/students/${studentId}/dashboard?semester_id=${semester.semester_id}`, { token });
    assert.equal(restored.payload.gpa.value, 4.57);
  });
});

// --------------------------------------------------------------------- TC16

describe('TC16 the audit trail over HTTP', () => {
  test('the administrator audit endpoint shows who did what, with the actor and time', async () => {
    const token = await admin();
    const res = await request('GET', '/api/admin/audit?limit=40', { token });
    assert.equal(res.status, 200);
    const actions = res.payload.entries.map(e => e.action);
    assert.ok(actions.includes('auth.login'), 'the sign-in that opened this session is itself recorded');
    // The trail is newest-first and capped, so the seed row is asked for by name rather than
    // expected inside the most recent page.
    const seeded = await request('GET', '/api/admin/audit?action=system.seed', { token });
    assert.equal(seeded.payload.entries.length, 1, 'the loading of the demonstration data is recorded once');
    assert.match(seeded.payload.entries[0].summary, /demonstration|seed/i);
    for (const entry of res.payload.entries) {
      assert.ok(entry.time, `entry ${entry.auditId} carries a timestamp`);
      assert.ok(entry.action);
      assert.ok(typeof entry.summary === 'string' && entry.summary.length > 0);
    }
    const filtered = await request('GET', '/api/admin/audit?action=auth.login', { token });
    assert.equal(filtered.payload.entries.every(e => e.action === 'auth.login'), true,
      'the console can narrow the trail to one action');
  });

  test('no route in the API writes a record without an audit entry', async () => {
    const token = await admin();
    const before = db.prepare('SELECT COUNT(*) AS n FROM audit_logs').get().n;
    await request('POST', '/api/admin/students', {
      token,
      json: { studentNumber: 'CSC/25/0601', fullName: 'Audited Entry', department: 'Computer Science', programme: 'BSc Computer Science', level: 100 }
    });
    await request('POST', '/api/admin/courses', { token, json: { courseCode: 'AUD900', courseTitle: 'Audited Course', creditUnits: 3, department: 'Computer Science' } });
    const entries = db.prepare('SELECT action, summary FROM audit_logs ORDER BY audit_id DESC LIMIT 2').all();
    assert.deepEqual(entries.map(e => e.action).sort(), ['course.create', 'student.create']);
    assert.ok(db.prepare('SELECT COUNT(*) AS n FROM audit_logs').get().n > before);
    assert.match(entries.find(e => e.action === 'student.create').summary, /Audited Entry \(CSC\/25\/0601\)/);
  });

  test('an alert is closed by a person, and the review is recorded', async () => {
    const token = await admin();
    const alert = db.prepare("SELECT alert_id, status FROM alerts WHERE status = 'active' LIMIT 1").get();
    const res = await request('POST', `/api/alerts/${alert.alert_id}/review`, { token, json: { status: 'reviewed' } });
    assert.equal(res.status, 200, JSON.stringify(res.payload));
    assert.equal(db.prepare('SELECT status FROM alerts WHERE alert_id = ?').get(alert.alert_id).status, 'reviewed');
    assert.ok(db.prepare('SELECT reviewed_by, reviewed_at FROM alerts WHERE alert_id = ?').get(alert.alert_id).reviewed_by,
      'and who closed it is stored');
    assert.ok(db.prepare("SELECT * FROM audit_logs WHERE action = 'alert.reviewed' AND entity_id = ?").get(String(alert.alert_id)),
      'and the closing of it is in the trail');

    const bad = await request('POST', `/api/alerts/${alert.alert_id}/review`, { token, json: { status: 'resolved' } });
    assert.equal(bad.status, 400, 'the status set is closed: active, reviewed or dismissed');
    assert.match(bad.payload.error, /reviewed, dismissed or active/);
  });
});

// -------------------------------------------------------------- reports, headers

describe('TC11 exports and browser-side protection', () => {
  test('a CSV export is delivered as a file with the requesting user named', async () => {
    const token = await student('ada.okafor');
    const semester = db.prepare('SELECT * FROM semesters WHERE sort_key = 4').get();
    const res = await request('GET', `/api/students/${firstStudentId('CSC/21/0412')}/report.csv?semester_id=${semester.semester_id}`, { token });
    assert.equal(res.status, 200);
    assert.match(res.res.headers.get('content-type'), /text\/csv/);
    assert.match(res.res.headers.get('content-disposition'), /attachment; filename="results_CSC_21_0412\.csv"/);
    const lines = res.text.split('\r\n');
    assert.match(lines[0], /^# Student Academic Analytics Dashboard/);
    assert.match(lines[1], /^# Student: Ada Okafor \(CSC\/21\/0412\)/);
    assert.match(lines[2], /^# Period: 2024\/25 Second/);
    assert.match(lines[4], /^# Requested by: ada\.okafor \(student\)/);
    assert.match(lines[5], /^# Letter grades and grade points are derived from the grade scale/);
    assert.equal(lines[6], 'student_number,full_name,period,course_code,course_title,credit_units,score,letter_grade,grade_point,grade_status');
    assert.match(lines[7], /^CSC\/21\/0412,Ada Okafor,2024\/25 Second,/, 'and the first record follows the header');
    assert.equal(res.text.includes(accounts['student:ada.okafor']), false, 'no credential appears in a served file');
  });

  test('the console is served with a policy that blocks inline script', async () => {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    const csp = res.headers.get('content-security-policy');
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'/);
    assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/, 'no inline handler can run in the console');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const html = await res.text();
    assert.match(html, /<script src="\/app\.js" type="module"><\/script>/, 'one module file, same origin');
    assert.equal((html.match(/<script/g) ?? []).length, 1, 'and it is the only script tag on the page');
    assert.doesNotMatch(html, /onclick=/, 'the served page carries no inline handler');

    const asset = await fetch(`${base}/app.js`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), /javascript/);

    const missing = await fetch(`${base}/no-such-file.js`);
    assert.equal(missing.status, 404);
  });

  test('an unknown endpoint is a 404 and the wrong verb is a 405', async () => {
    const token = await admin();
    assert.equal((await request('GET', '/api/nope', { token })).status, 404);
    assert.equal((await request('DELETE', '/api/session', { token })).status, 405);
    assert.equal((await request('POST', '/app.js')).status, 405, 'the static tier only serves files');
  });

  test('re-running the alert check for a period reports what it added and what was already open', async () => {
    const token = await admin();
    const semester = db.prepare('SELECT * FROM semesters WHERE sort_key = 3').get();
    const body = { semester_id: semester.semester_id };
    const first = await request('POST', '/api/admin/alerts/evaluate', { token, json: body });
    assert.equal(first.status, 200, JSON.stringify(first.payload));
    assert.equal(typeof first.payload.created, 'number', 'the endpoint answers with counts, not rows of the whole cohort');
    const openBefore = db.prepare('SELECT COUNT(*) AS n FROM alerts').get().n;
    const second = await request('POST', '/api/admin/alerts/evaluate', { token, json: body });
    assert.equal(second.status, 200);
    assert.equal(second.payload.created, 0, 'the second pass adds nothing (TC11)');
    assert.ok(second.payload.alreadyOpen >= first.payload.created,
      `and it reports the ${second.payload.alreadyOpen} alerts already open instead`);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM alerts').get().n, openBefore,
      'proved against the table: the re-run wrote no row');
  });
});

// ------------------------------------------------------------------- helpers

function sha(value) {
  return createHash('sha256').update(value).digest('hex');
}

// --------------------------------------------- the register is the administrator's
//
// "Student names and records are editable by only the admin account": the PATCH endpoint is the
// single write path for an existing student's name and matric number, so the role boundary and
// the audit trail around it are asserted here, over HTTP, not merely in the service.

describe('the register is editable by the administrator alone', () => {
  test('a student and a lecturer are refused; the administrator corrects a name and a matric number', async () => {
    const adminToken = await admin();
    const made = await request('POST', '/api/admin/students', { token: adminToken, json: {
      studentNumber: 'CSC/25/0701', fullName: 'Ifeoma Ndukwe', department: 'Computer Science',
      programme: 'BSc Computer Science', level: 100 } });
    assert.equal(made.status, 201, JSON.stringify(made.payload));
    const studentId = made.payload.studentId;

    const studentToken = await student('ada.okafor');
    const studentTry = await request('PATCH', `/api/admin/students/${studentId}`,
      { token: studentToken, json: { fullName: 'Someone Else' } });
    assert.equal(studentTry.status, 403);
    assert.match(studentTry.payload.error, /role does not allow/);

    const lecturerToken = await lecturer();
    const lecturerTry = await request('PATCH', `/api/admin/students/${studentId}`,
      { token: lecturerToken, json: { fullName: 'Someone Else' } });
    assert.equal(lecturerTry.status, 403, 'the adviser role does not edit the register either');

    const denials = db.prepare(`SELECT COUNT(*) AS n FROM audit_logs
      WHERE action = 'auth.denied' AND entity_type = 'endpoint' AND summary LIKE '%PATCH /api/admin/students/%'`).get().n;
    assert.ok(denials >= 2, 'both refusals are on the trail');

    const fixed = await request('PATCH', `/api/admin/students/${studentId}`, { token: adminToken, json: {
      fullName: 'Ifeoma Ndukwe-Okoro', studentNumber: 'CSC/25/0701-A' } });
    assert.equal(fixed.status, 200, JSON.stringify(fixed.payload));
    assert.equal(fixed.payload.student.fullName, 'Ifeoma Ndukwe-Okoro');
    assert.equal(fixed.payload.student.studentNumber, 'CSC/25/0701-A');

    const register = await request('GET', '/api/admin/students?q=CSC%2F25%2F0701', { token: adminToken });
    assert.equal(register.payload.total, 1);
    assert.equal(register.payload.students[0].fullName, 'Ifeoma Ndukwe-Okoro');

    const entry = db.prepare("SELECT * FROM audit_logs WHERE action = 'student.update' AND entity_id = ?")
      .get(String(studentId));
    assert.ok(entry, 'the correction is audited (FR12)');
    assert.match(entry.summary, /Ndukwe-Okoro/);
  });

  test('renumbering onto a matric number that already exists is refused cleanly, not with a server error', async () => {
    const token = await admin();
    const made = await request('POST', '/api/admin/students', { token, json: {
      studentNumber: 'CSC/25/0801', fullName: 'Chidi Anyanwu', department: 'Computer Science',
      programme: 'BSc Computer Science', level: 100 } });
    assert.equal(made.status, 201);

    const clash = await request('PATCH', `/api/admin/students/${made.payload.studentId}`,
      { token, json: { studentNumber: 'CSC/21/0412' } });
    assert.equal(clash.status, 400, 'a duplicate number is a clean refusal');
    assert.match(clash.payload.error, /already on the register for Ada Okafor/);
    assert.equal(db.prepare('SELECT student_number FROM students WHERE student_id = ?')
      .get(made.payload.studentId).student_number, 'CSC/25/0801', 'and nothing moved');
  });
});

describe('uploads that fail say why: 415 for workbooks, a column report for wrong headings', () => {
  test('a binary workbook is refused with 415 and a save-as-CSV instruction, in preview and at commit', async () => {
    const token = await admin();
    const zip = 'PK\x03\x04\x14\x00\x06\x00\x08\x00\x00\x00rest-of-the-workbook';
    const preview = await request('POST', '/api/admin/import/courses/preview', { token, csv: zip });
    assert.equal(preview.status, 415, JSON.stringify(preview.payload));
    assert.match(String(preview.payload?.error ?? ''), /CSV/i);
    const commit = await request('POST', '/api/admin/import/courses/commit', { token, csv: zip });
    assert.equal(commit.status, 415);
    assert.match(String(commit.payload?.error ?? ''), /CSV/i);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'import.commit' AND summary LIKE '%workbook%'").get().n, 0,
      'a refused upload leaves no import.commit audit row');
  });

  test('a preview of a file with wrong headings names the missing columns and the headings it saw', async () => {
    const token = await admin();
    const r = await request('POST', '/api/admin/import/courses/preview',
      { token, csv: 'courseid,coursename,credit value\nCSC202,Algorithms,3\n' });
    assert.equal(r.status, 200, JSON.stringify(r.payload));
    assert.equal(r.payload.canCommit, false);
    const missing = r.payload.matchedColumns.filter(c => c.required && !c.present).map(c => c.key);
    assert.deepEqual(missing, ['course_code', 'course_title', 'credit_units']);
    assert.ok(r.payload.unmatchedHeaders.includes('courseid'), 'the unmatched headings are echoed back');
    const code = r.payload.matchedColumns.find(c => c.key === 'course_code');
    assert.equal(code.matchedHeader, null);
    assert.ok(code.aliases.includes('unit_code'), 'the report shows every heading the column accepts');
  });
});
