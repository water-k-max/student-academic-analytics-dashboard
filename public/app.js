/**
 * Presentation tier. This file holds no academic data: every number comes from the API and
 * every permission test happens on the server before a handler runs (3.9, 3.13). The
 * prototype's STU / COURSES / SEMS constants are gone - the database is the source.
 *
 * Markup is built as strings and assigned once per render. Every value read from the server
 * passes through esc(), because those strings originate in uploads and could otherwise be
 * stored markup executing in another user's console. Event handlers are registered on #root
 * rather than written into attributes, which is also what CSP "script-src 'self'" requires.
 */

const S = {
  session: null,       // GET /api/session
  semesterId: null,
  view: '',
  studentId: null,     // dashboard a member of staff is looking at
  data: null,          // payload for the current view
  notice: null,
  error: null,
  loading: false,
  loginName: '',
  filters: { students: '', audit: '' },
  editing: null,       // studentId being renamed/renumbered on the register (administrator only)
  upload: { kind: 'students', text: '', name: '', preview: null, result: null, mode: 'strict' }
};

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const f2 = v => (v == null || !Number.isFinite(Number(v)) ? 'n/a' : Number(v).toFixed(2));
const when = t => (t ? new Date(t).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

const ROLE_LABELS = { student: 'Student', lecturer: 'Lecturer / adviser', administrator: 'Administrator' };

const RULE_LABELS = {
  min_gpa: 'GPA below the support threshold',
  min_attendance: 'Low attendance in a course',
  gpa_drop: 'Sharp GPA decline'
};

const NAV = {
  student: [['dash', 'My dashboard'], ['alerts', 'My alerts']],
  lecturer: [['roster', 'Assigned students']],
  administrator: [
    ['cohort', 'Cohort'], ['grades', 'Grade entry'], ['attendance', 'Attendance'],
    ['students', 'Students'], ['courses', 'Courses'], ['upload', 'Upload records'],
    ['rules', 'Alerts & thresholds'], ['scale', 'Grade scale'], ['audit', 'Audit log']
  ]
};

// ---------------------------------------------------------------------- transport

function apiUrl(path, query) {
  const url = new URL(path, document.baseURI);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== null && value !== undefined && value !== '') url.searchParams.set(key, value);
  }
  return `${url.pathname}${url.search}`;
}

async function api(path, { method = 'GET', json = null, csv = null, query = null } = {}) {
  const options = { method, credentials: 'same-origin', headers: {} };
  if (json !== null) { options.headers['Content-Type'] = 'application/json'; options.body = JSON.stringify(json); }
  if (csv !== null) { options.headers['Content-Type'] = 'text/csv'; options.body = csv; }
  const response = await fetch(apiUrl(path, query), options);
  const text = await response.text();
  let payload = null;
  if (text) { try { payload = JSON.parse(text); } catch { payload = { error: text.slice(0, 300) }; } }
  if (!response.ok) {
    const error = new Error(payload?.error || `The request failed (${response.status}).`);
    error.status = response.status;
    error.details = payload?.details ?? null;
    throw error;
  }
  return payload;
}

const periodQuery = () => ({ semester_id: S.semesterId });

// ---------------------------------------------------------------------- loading

function loader(view) {
  const loaders = {
    dash: () => ownDashboard(),
    alerts: () => ownDashboard(),
    student: () => api(`/api/students/${S.studentId}/dashboard`, { query: periodQuery() }),
    roster: () => api('/api/roster', { query: periodQuery() }),
    cohort: () => api('/api/admin/cohort', { query: periodQuery() }),
    grades: () => api('/api/admin/semesters').then(r => ({ semesters: r.semesters })),
    attendance: () => Promise.all([
      api('/api/admin/sessions', { query: periodQuery() }),
      api('/api/admin/students', { query: { limit: 500 } }),
      api('/api/admin/courses', { query: periodQuery() }),
      api('/api/admin/semesters')
    ]).then(([sessions, students, courses, semesters]) => ({
      sessions: sessions.sessions, students: students.students,
      courses: courses.courses, semesters: semesters.semesters
    })),
    students: () => api('/api/admin/students', { query: { q: S.filters.students, limit: 300 } }),
    courses: () => api('/api/admin/courses'),
    upload: () => api('/api/admin/import/kinds'),
    rules: () => api('/api/admin/rules'),
    scale: () => Promise.resolve(null),
    audit: () => api('/api/admin/audit', { query: { limit: 300, action: S.filters.audit } })
  };
  return loaders[view] ?? loaders.dash;
}

function ownDashboard() {
  const id = S.session.user.studentId;
  if (!id) return Promise.reject(new Error('This account is not linked to a student record.'));
  return api(`/api/students/${id}/dashboard`, { query: periodQuery() });
}

async function reload() {
  S.loading = true;
  render();
  try {
    S.data = await loader(S.view)();
    S.error = null;
  } catch (err) {
    S.error = err.status === 401 ? 'Your session has ended. Sign in again.' : err.message;
    S.data = null;
  }
  S.loading = false;
  render();
}

async function refreshSession() {
  S.session = await api('/api/session');
  if (!S.session.periods.length) S.semesterId = null;
}

async function boot() {
  try {
    await refreshSession();
    S.semesterId = S.session.period?.semesterId ?? null;
    S.view = S.view || NAV[S.session.user.role]?.[0]?.[0] || 'dash';
    await reload();
  } catch (err) {
    if (err.status === 401) { S.session = null; S.error = null; }
    else S.error = err.message;
  }
  render();
}

async function goTo(view, studentId = null) {
  S.view = view;
  S.studentId = studentId;
  S.notice = null;
  S.error = null;
  await reload();
}

/** After a write, the numbers on screen must be the numbers in the database. */
async function afterMutation(text, details = null, kind = 'good') {
  S.notice = { kind, text, details };
  await refreshSession();
  await reload();
}

// ---------------------------------------------------------------------- shared pieces

const pill = (kind, label) => `<span class="pill ${kind}">${esc(label)}</span>`;

function statusFor(value, threshold) {
  if (value == null) return pill('warn', 'No data');
  if (threshold == null) return '';
  return value < threshold ? pill('bad', 'Needs review') : pill('ok', 'On track');
}

function periodPicker() {
  const periods = S.session?.periods ?? [];
  if (!periods.length) return '<span class="lbl">No academic session is configured.</span>';
  return `<label class="ctl">Academic session<select data-act="period">
    ${periods.map(p => `<option value="${p.semesterId}" ${p.semesterId === S.semesterId ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}
  </select></label>`;
}

function nav() {
  const items = NAV[S.session.user.role] ?? [];
  return `<aside>
    <div class="t">Academic Analytics</div>
    ${items.map(([key, label]) => `<button data-nav="${key}" ${S.view === key || (key === 'dash' && S.view === 'alerts') ? 'aria-current="page"' : ''}>${esc(label)}</button>`).join('')}
    <div class="sp"></div>
    <div class="who"><span class="lbl">${esc(ROLE_LABELS[S.session.user.role] ?? S.session.user.role)}</span><br>${esc(S.session.user.fullName)}</div>
    <button data-act="theme">Toggle theme</button>
    <button data-act="signout">Sign out</button>
  </aside>`;
}

const noticeBox = () => (S.error ? `<div class="err" role="alert">${esc(S.error)}</div>` : '');

function messageLine() {
  if (!S.notice) return '';
  return `<div class="msg ${S.notice.kind}" role="status">${esc(S.notice.text)}</div>` +
    (S.notice.details?.length ? `<ul class="issue">${S.notice.details.map(d => `<li>${esc(d)}</li>`).join('')}</ul>` : '');
}

// ---------------------------------------------------------------------- trend chart

function trendChart(trend, thresholds, scaleMax) {
  const points = trend.points ?? [];
  if (!points.length) return '<p class="lbl">No academic sessions are configured, so there is no trend to plot.</p>';
  const W = 560, H = 250, L = 40, R = 16, T = 20, B = 44;
  const max = Math.max(1, Number(scaleMax) || 5);
  const x = i => (points.length === 1 ? (L + (W - R)) / 2 : L + ((W - R - L) * i) / (points.length - 1));
  const y = v => T + (H - T - B) * (1 - Math.min(max, Math.max(0, Number(v))) / max);

  let svg = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="GPA by academic session, ${esc(trend.range ?? 'no range')}">`;
  for (let v = 0; v <= max; v += 1) {
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)"/>` +
      `<text x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${v}</text>`;
  }
  if (thresholds?.minGpa != null) {
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(thresholds.minGpa)}" y2="${y(thresholds.minGpa)}" stroke="var(--bad)" stroke-dasharray="5 4"/>` +
      `<text x="${W - R}" y="${y(thresholds.minGpa) - 5}" text-anchor="end" style="fill:var(--bad)">Support threshold ${f2(thresholds.minGpa)}</text>`;
  }

  // A session with no grades is a break in the line, never a point plotted at zero.
  const runs = [];
  let run = null;
  points.forEach((p, i) => {
    if (p.available) { if (!run) { run = []; runs.push(run); } run.push(i); } else run = null;
  });
  for (const indices of runs) {
    if (indices.length > 1) {
      svg += `<polyline fill="none" stroke="var(--brand)" stroke-width="3" points="${indices.map(i => `${x(i)},${y(points[i].gpa)}`).join(' ')}"/>`;
    }
  }

  points.forEach((p, i) => {
    const parts = String(p.label).split(' ');
    svg += `<text x="${x(i)}" y="${H - 26}" text-anchor="middle">${esc(parts[0] ?? '')}</text>` +
      `<text x="${x(i)}" y="${H - 12}" text-anchor="middle">${esc(parts.slice(1).join(' '))}</text>`;
    if (p.available) {
      svg += `<circle cx="${x(i)}" cy="${y(p.gpa)}" r="5" fill="var(--brand)"/>` +
        `<text x="${x(i)}" y="${y(p.gpa) - 10}" text-anchor="middle" style="fill:var(--ink)">${f2(p.gpa)}</text>`;
    } else {
      svg += `<circle cx="${x(i)}" cy="${y(0)}" r="5" fill="none" stroke="var(--warn)" stroke-width="2"/>` +
        `<text x="${x(i)}" y="${y(0) - 10}" text-anchor="middle" style="fill:var(--warn)">no data</text>`;
    }
  });
  return `${svg}</svg>`;
}

function trendTable(trend) {
  const points = trend.points ?? [];
  if (!points.length) return '';
  return `<div class="wide"><table>
      <caption class="lbl" style="text-align:left;padding:6px 10px">The same data as a table</caption>
      <thead><tr>${points.map(p => `<th scope="col">${esc(p.label)}</th>`).join('')}</tr></thead>
      <tr><td class="lbl">GPA</td>${points.map(p => `<td>${p.available ? f2(p.gpa) : 'no data'}</td>`).join('')}</tr>
      <tr><td class="lbl">Change</td>${points.map(p => `<td class="lbl">${p.changeFromPrevious == null ? '-' : `${p.changeFromPrevious > 0 ? '+' : ''}${f2(p.changeFromPrevious)}`}</td>`).join('')}</tr>
      <tr><td class="lbl">Units</td>${points.map(p => `<td class="lbl">${p.available ? p.creditUnits : '-'}</td>`).join('')}</tr>
    </table></div>` +
    (trend.gaps.length
      ? `<p class="note">Gap${trend.gaps.length > 1 ? 's' : ''}: ${trend.gaps.map(g => `${esc(g.label)} (${esc(gapReason(g.reason))})`).join(', ')}.</p>`
      : '<p class="note">Every session in the range has approved grades, so there are no gaps.</p>');
}

const gapReason = reason => ({
  no_courses: 'no courses registered',
  no_approved_grades: 'no approved grades',
  no_eligible_credit_units: 'no eligible credit units'
}[reason] ?? 'no data');

// ---------------------------------------------------------------------- dashboard

function dashboardView(data, back) {
  const { student, period, gpa, cgpa, attendance, courses, trend, thresholds } = data;
  const alerts = data.alerts ?? [];
  const critical = alerts.filter(a => a.severity === 'critical').length;

  return `
  ${back ?? ''}
  <div class="top">
    <div>
      <h2>${esc(student.fullName)}</h2>
      <div class="sub">${esc(student.studentNumber)} · ${esc(student.department)} · ${esc(student.programme)} · ${student.level} level
        ${student.advisers?.length ? ` · adviser ${student.advisers.map(a => esc(a.fullName)).join(', ')}` : ''}</div>
    </div>
    <div class="row">${periodPicker()}
      <a class="btn ghost" href="${apiUrl(`/api/students/${student.studentId}/report.csv`, periodQuery())}">Export results (CSV)</a></div>
  </div>
  ${noticeBox()}${messageLine()}
  <div class="grid">
    <div class="card">
      <div class="lbl">GPA, ${esc(period.label)}</div>
      <div class="big">${gpa.available ? f2(gpa.value) : 'n/a'}</div>
      <div>${statusFor(gpa.value, thresholds.minGpa)}</div>
      <div class="lbl">${gpa.available ? `${gpa.gradedCourses} of ${gpa.courses} courses graded · ${gpa.totalCreditUnits} units` : esc(gpa.message)}</div>
    </div>
    <div class="card">
      <div class="lbl">CGPA to date</div>
      <div class="big">${cgpa.available ? f2(cgpa.value) : 'n/a'}</div>
      <div class="lbl">${cgpa.available ? `through ${esc(cgpa.through)} · ${cgpa.totalCreditUnits} units weighted` : esc(cgpa.message)}</div>
    </div>
    <div class="card">
      <div class="lbl">Attendance, ${esc(period.label)}</div>
      <div class="big">${attendance.available ? `${attendance.percent}%` : 'n/a'}</div>
      <div class="lbl">${attendance.available ? `${attendance.attended} attended of ${attendance.eligible} eligible` : esc(attendance.message)}</div>
      ${attendance.notRecorded ? `<div class="lbl">${attendance.notRecorded} session(s) not yet marked</div>` : ''}
    </div>
    <div class="card">
      <div class="lbl">Open alerts</div>
      <div class="big">${alerts.length}</div>
      <div class="lbl">${critical ? `${critical} critical` : 'none critical'}</div>
    </div>
  </div>

  <div class="card">
    <h3>Performance trend</h3>
    <div class="wide">${trendChart(trend, thresholds, thresholds.scaleMax)}</div>
    ${trendTable(trend)}
    <p class="note">Each point is the credit-weighted GPA of that session, plotted oldest to newest (3.11.3).</p>
  </div>

  <div class="card wide">
    <h3>Results, ${esc(period.label)}</h3>
    ${courses.length ? `<table>
      <thead><tr><th scope="col">Course</th><th scope="col">Title</th><th scope="col">Units</th><th scope="col">Score</th>
      <th scope="col">Grade</th><th scope="col">Points</th><th scope="col">Attendance</th></tr></thead>
      ${courses.map(courseRow).join('')}</table>` : '<p class="lbl">No courses are registered for this session.</p>'}
    <p class="note">GPA = Σ(grade point × credit units) ÷ Σ credit units, over approved grades only${
      gpa.available ? `: ${gpa.totalWeightedPoints} ÷ ${gpa.totalCreditUnits} = ${f2(gpa.value)}` : ''}.</p>
  </div>

  <div class="card">
    <h3>Attendance detail</h3>
    <div class="kv">
      <div><span class="lbl">Attended</span><b>${attendance.attended}</b></div>
      <div><span class="lbl">Missed</span><b>${attendance.missed}</b></div>
      <div><span class="lbl">Not recorded</span><b>${attendance.notRecorded}</b></div>
      <div><span class="lbl">Excluded</span><b>${attendance.excluded}</b></div>
      <div><span class="lbl">Denominator</span><b>${attendance.eligible}</b></div>
    </div>
    <p class="note">The denominator is the sessions scheduled for the courses this student is actively enrolled in
      for ${esc(period.label)}${attendance.dateRange?.from ? `, ${esc(attendance.dateRange.from)} to ${esc(attendance.dateRange.to)}` : ''}.
      Cancelled sessions are excluded, excused sessions count as ${esc(attendance.policy?.excusedCountsAs ?? 'excluded')},
      and a session nobody marked still counts in the denominator and is listed as not recorded (3.11.2).</p>
    ${(attendance.absences ?? []).length ? `<details><summary>Absence records (${attendance.absences.length})</summary>
      <div class="wide"><table><thead><tr><th scope="col">Course</th><th scope="col">Session</th><th scope="col">Date</th><th scope="col">Note</th></tr></thead>
      ${attendance.absences.map(a => `<tr><td class="mono">${esc(a.courseCode)}</td><td>${esc(a.label)}</td>
        <td>${esc(a.date ?? '')}</td><td>${esc(a.note ?? '')}</td></tr>`).join('')}</table></div></details>` : ''}
  </div>

  ${alertsSection(data)}`;
}

function courseRow(course) {
  const att = course.attendance;
  const shown = att && att.eligible > 0;
  return `<tr>
    <td class="mono">${esc(course.courseCode)}</td>
    <td>${esc(course.courseTitle)}</td>
    <td>${course.creditUnits}</td>
    <td>${course.score == null ? '<span class="lbl">not graded</span>' : esc(course.score)}</td>
    <td>${course.letterGrade ? esc(course.letterGrade) : `<span class="lbl">${esc(gradeState(course))}</span>`}</td>
    <td>${course.gradePoint == null ? '' : esc(course.gradePoint)}</td>
    <td>${shown
      ? `<div style="display:flex;gap:8px;align-items:center"><div class="bar"><i style="width:${Math.max(0, Math.min(100, att.percent))}%"></i></div>${att.attended}/${att.eligible} (${att.percent}%)</div>`
      : '<span class="lbl">no sessions</span>'}</td>
  </tr>`;
}

const gradeState = course => ({
  no_grade: 'pending',
  grade_not_approved: 'not approved',
  score_outside_scale: 'outside the scale'
}[course.excludedReason] ?? '');

function alertsSection(data) {
  const canReview = S.session.user.role !== 'student';
  const open = data.alerts ?? [];
  const history = data.alertHistory ?? [];
  return `<div class="card">
    <h3>Academic alerts, ${esc(data.period.label)}</h3>
    ${open.length ? open.map(a => alertCard(a, canReview)).join('')
      : '<p class="lbl">No open alerts. Every indicator is within its threshold for this session.</p>'}
    ${history.length ? `<details><summary>Handled alerts (${history.length})</summary>${history.map(a => alertCard(a, canReview)).join('')}</details>` : ''}
    <p class="note">Alerts prompt a conversation. They do not label a student or decide an outcome (4.7).</p>
  </div>`;
}

function alertCard(alert, canReview) {
  const handled = alert.status !== 'active';
  return `<div class="alert ${handled ? 'rev' : ''}">
    <div>
      <b>${esc(RULE_LABELS[alert.ruleType] ?? alert.ruleType)}</b>
      ${pill(handled ? 'ok' : (alert.severity === 'critical' ? 'bad' : 'warn'), alert.status)}
      ${alert.courseCode ? `<span class="badge">${esc(alert.courseCode)}</span>` : ''}
      <p>${esc(alert.message)}</p>
      <p class="lbl">Raised ${esc(when(alert.createdAt))} for ${esc(alert.period)}${alert.reviewedAt ? ` · handled ${esc(when(alert.reviewedAt))}` : ''}</p>
      ${alert.thresholdChanged ? `<p class="lbl">The threshold moved after this alert was raised: ${f2(alert.thresholdRaisedAs)} then, ${f2(alert.thresholdNow)} now.</p>` : ''}
      ${alert.conditionStillMet === false && !handled ? '<p class="lbl">The value is back inside the current threshold. The alert stays open until a member of staff handles it.</p>' : ''}
    </div>
    ${canReview ? `<div class="row">${handled
      ? `<button class="btn ghost" data-reopen="${alert.alertId}">Reopen</button>`
      : `<button class="btn ghost" data-review="${alert.alertId}" data-status="reviewed">Mark reviewed</button>
         <button class="btn ghost" data-review="${alert.alertId}" data-status="dismissed">Dismiss</button>`}</div>` : ''}
  </div>`;
}

// ---------------------------------------------------------------------- staff views

function rosterView() {
  const d = S.data;
  return `
  <div class="top"><div><h2>Assigned students</h2>
    <div class="sub">${esc(d.scope)} · ${d.totals.students} students · ${d.totals.withOpenAlerts} with open alerts · ${d.totals.critical} critical</div></div>
    <div class="row">${periodPicker()}</div></div>
  ${noticeBox()}${messageLine()}
  <div class="card wide">
    <table>
      <thead><tr><th scope="col">Student</th><th scope="col">Matric no.</th><th scope="col">Level</th><th scope="col">GPA</th>
      <th scope="col">Attendance</th><th scope="col">Open alerts</th><th scope="col">Handled</th></tr></thead>
      ${d.students.map(r => `<tr class="click" tabindex="0" data-open="${r.studentId}">
        <td>${esc(r.full_name)}</td><td class="mono">${esc(r.student_number)}</td><td>${r.level}</td>
        <td>${r.gpa === '' ? `<span class="lbl">${esc(r.gpa_status)}</span>` : f2(r.gpa)}</td>
        <td>${r.attendance_percent === '' ? '<span class="lbl">no sessions</span>' : `${r.attendance_percent}%`}</td>
        <td>${r.open ? pill(r.critical_alerts ? 'bad' : 'warn', `${r.open} open`) : pill('ok', 'none')}</td>
        <td>${r.reviewed}</td></tr>`).join('')}
    </table>
    <p class="note">Select a student for the same dashboard they see, produced by the same service (4.2). You can only
    open students assigned to you; the check is made on the server (TC14).</p>
  </div>`;
}

function cohortView() {
  const d = S.data;
  return `
  <div class="top"><div><h2>Cohort summary</h2>
    <div class="sub">${esc(d.period)} · Semester </div></div>
    <div class="row">${periodPicker()}
      <a class="btn ghost" href="${apiUrl('/api/admin/reports/cohort.csv', periodQuery())}">Export cohort (CSV)</a></div></div>
  ${noticeBox()}${messageLine()}
  <div class="card wide">
    <table>
      <thead><tr><th scope="col">Student</th><th scope="col">Matric no.</th><th scope="col">Department</th><th scope="col">GPA</th>
      <th scope="col">Units</th><th scope="col">Attendance</th><th scope="col">Unmarked</th><th scope="col">Alerts</th></tr></thead>
      ${d.rows.map(r => `<tr class="click" tabindex="0" data-open="${r.studentId}">
        <td>${esc(r.full_name)}</td><td class="mono">${esc(r.student_number)}</td><td>${esc(r.department)}</td>
        <td>${r.gpa === '' ? `<span class="lbl">${esc(r.gpa_status)}</span>` : f2(r.gpa)}</td>
        <td>${r.credit_units}</td>
        <td>${r.attendance_percent === '' ? '<span class="lbl">n/a</span>' : `${r.attendance_percent}%`}</td>
        <td>${r.attendance_unrecorded}</td>
        <td>${r.open_alerts ? pill(r.critical_alerts ? 'bad' : 'warn', `${r.open_alerts} (${r.critical_alerts} critical)`) : pill('ok', '0')}</td></tr>`).join('')}
    </table>
    <p class="note">Select a row for that student's dashboard. The CSV carries the same rows with the period, the data
      source and the generation date on its face (4.3.6), and never includes records outside the requester's scope.</p>
  </div>
  <div class="card">
    <h3>Run the alert check now</h3>
    <p class="lbl">Re-evaluates every active student for the selected session. An alert already open for the same
      student, rule, period and course is not raised twice (3.11.4, TC11).</p>
    <button class="btn" data-act="evaluate">Check every student</button>
  </div>`;
}

// ---------------------------------------------------------------------- admin forms

function gradesView() {
  return `
  <div class="top"><h2>Grade entry</h2><div class="row">${periodPicker()}</div></div>
  ${noticeBox()}${messageLine()}
  <div class="card">
    <form class="f" id="grade-form">
      <label>Student number<input name="student_number" required placeholder="CSC/21/0412" autocomplete="off"></label>
      <label>Course code<input name="course_code" required placeholder="CSC201" autocomplete="off"></label>
      <label>Session<select name="semester_id">${semesterOptions(S.data?.semesters ?? [])}</select></label>
      <label>Total score (0–100)<input name="score" type="number" min="0" max="100" step="any" required></label>
      <label>Status<select name="status"><option value="approved">approved</option><option value="draft">draft</option><option value="rescinded">rescinded</option></select></label>
      <label>Reason for a correction<input name="reason" autocomplete="off"></label>
      <button class="btn">Save grade</button>
    </form>
    <p class="note">A score outside 0–100 is refused here and again by a CHECK constraint in the database, so no caller
      can store one (TC12). Only approved grades enter the GPA. Each save is written to the audit log and the alert
      rules are re-checked for that student immediately.</p>
  </div>`;
}

function semesterOptions(semesters) {
  return semesters.map(s => {
    const label = `${s.academic_year} ${s.semester_name}`;
    return `<option value="${s.semester_id}" ${s.semester_id === S.semesterId ? 'selected' : ''}>${esc(label)}</option>`;
  }).join('');
}

function attendanceView() {
  const { sessions = [], students = [], courses = [], semesters = [] } = S.data ?? {};
  return `
  <div class="top"><h2>Attendance</h2><div class="row">${periodPicker()}</div></div>
  ${noticeBox()}${messageLine()}
  <div class="card">
    <h3>Mark one student</h3>
    ${sessions.length && students.length ? `<form class="f" id="attendance-form">
      <label>Session<select name="session_id">
        ${sessions.map(s => `<option value="${s.session_id}">${esc(s.course_code)} · ${esc(s.session_label)} (${esc(s.status)})</option>`).join('')}</select></label>
      <label>Student<select name="student_id">
        ${students.map(s => `<option value="${s.studentId}">${esc(s.fullName)} (${esc(s.studentNumber)})</option>`).join('')}</select></label>
      <label>Status<select name="status">${['present', 'absent', 'excused', 'cancelled'].map(v => `<option value="${v}">${v}</option>`).join('')}</select></label>
      <label>Note<input name="note" autocomplete="off"></label>
      <label>Correction reason<input name="reason" placeholder="needed to change an existing mark" autocomplete="off"></label>
      <button class="btn">Save mark</button>
    </form>` : '<p class="lbl">At least one session and one active student are needed before a mark can be recorded.</p>'}
    <p class="note">A second mark for the same student and session is refused unless a correction reason is given, and
      the reason is stored with the change (TC13, FR13). ${sessions.length ? '' : 'No sessions are scheduled for this session yet — add one below.'}</p>
  </div>
  <div class="card">
    <h3>Schedule a session</h3>
    <form class="f" id="session-form">
      <label>Course<select name="course_id">${courses.map(c => `<option value="${c.course_id}">${esc(c.course_code)} — ${esc(c.course_title)}</option>`).join('')}</select></label>
      <label>Session<select name="semester_id">${semesterOptions(semesters)}</select></label>
      <label>Label<input name="session_label" required placeholder="Week 5" autocomplete="off"></label>
      <label>Date<input name="session_date" type="date"></label>
      <button class="btn">Open session</button>
    </form>
  </div>
  <div class="card wide">
    <h3>Sessions in this period</h3>
    ${sessions.length ? `<table>
      <thead><tr><th scope="col">Course</th><th scope="col">Session</th><th scope="col">Date</th><th scope="col">Status</th><th scope="col">Enrolled</th><th scope="col">Marked</th></tr></thead>
      ${sessions.map(s => `<tr><td class="mono">${esc(s.course_code)}</td><td>${esc(s.session_label)}</td>
        <td>${esc(s.session_date ?? '')}</td><td>${esc(s.status)}</td><td>${s.enrolled}</td>
        <td>${s.marks_recorded < s.enrolled ? pill('warn', `${s.marks_recorded} of ${s.enrolled}`) : pill('ok', 'complete')}</td></tr>`).join('')}</table>`
      : '<p class="lbl">No attendance sessions are scheduled for this period.</p>'}
  </div>`;
}

function studentsView() {
  const d = S.data;
  return `
  <div class="top"><h2>Students</h2><div class="row">${periodPicker()}</div></div>
  ${noticeBox()}${messageLine()}
  <div class="card">
    <form class="f" id="student-search">
      <label>Search by name or matric number<input name="q" value="${esc(S.filters.students)}" autocomplete="off"></label>
      <button class="btn ghost">Search</button>
    </form>
  </div>
  <div class="card wide">
    <h3>${d.students.length} shown of ${d.total} on the register</h3>
    <table>
      <thead><tr><th scope="col">Matric no.</th><th scope="col">Name</th><th scope="col">Department</th><th scope="col">Level</th>
      <th scope="col">Status</th><th scope="col">Account</th><th scope="col">Advisers</th><th scope="col"></th></tr></thead>
      ${d.students.map(s => `<tr>
        <td class="mono">${esc(s.studentNumber)}</td>
        <td><button class="mini" data-open="${s.studentId}">${esc(s.fullName)}</button></td>
        <td>${esc(s.department)}</td><td>${s.level}</td>
        <td>${pill(s.status === 'active' ? 'ok' : 'warn', s.status)}</td>
        <td>${s.username ? `${esc(s.username)} (${esc(s.accountStatus ?? '')})` : '<span class="lbl">no account</span>'}</td>
        <td>${s.adviserCount}</td>
        <td>${s.status === 'active' ? `
          <button class="mini" data-edit="${s.studentId}" aria-label="Edit name and matric number of ${esc(s.fullName)}">Edit</button>
          <button class="mini" data-deactivate="${s.studentId}">Deactivate</button>` : ''}</td></tr>`).join('')}
    </table>
    <p class="note">Deactivating closes the sign-in and keeps the academic history, because records are never deleted (FR3).</p>
  </div>
  ${editStudentCard()}
  <div class="card">
    <h3>Add one student</h3>
    <form class="f" id="student-form">
      <label>Student number<input name="studentNumber" required autocomplete="off"></label>
      <label>Full name<input name="fullName" required autocomplete="off"></label>
      <label>Department<input name="department" required autocomplete="off"></label>
      <label>Programme<input name="programme" required autocomplete="off"></label>
      <label>Level<input name="level" type="number" min="100" max="700" step="100" required></label>
      <label>Adviser username<input name="adviserUsername" placeholder="lecturer1" autocomplete="off"></label>
      <button class="btn">Create student</button>
    </form>
    <p class="note">For a class list use <button class="mini" data-nav="upload">Upload records</button>, which previews
      every row before anything is written.</p>
  </div>`;
}

// The course catalogue, so an uploaded file can be seen to have landed. Reuses the endpoint the
// attendance forms already read; new or updated rows arrive through the upload (FR4).
function coursesView() {
  const courses = (S.data?.courses ?? []);
  const byDept = new Map();
  for (const c of courses) byDept.set(c.department || '—', (byDept.get(c.department || '—') ?? 0) + 1);
  return `
  <div class="top"><h2>Course catalogue</h2></div>
  ${noticeBox()}${messageLine()}
  <div class="card">
    <h3>${courses.length} course${courses.length === 1 ? '' : 's'} on file</h3>
    <table>
      <caption class="lbl" style="text-align:left;padding:6px 10px">Sorted by course code · credit units drive the GPA weighting (3.11.1)</caption>
      <thead><tr><th scope="col">Course code</th><th scope="col">Title</th><th scope="col">Credit units</th><th scope="col">Department</th></tr></thead>
      ${courses.map(c => `<tr>
        <td class="mono">${esc(c.course_code)}</td>
        <td>${esc(c.course_title)}</td>
        <td>${esc(String(c.credit_units))}</td>
        <td>${esc(c.department || '—')}</td></tr>`).join('')}
    </table>
    ${courses.length ? '' : '<p class="lbl">No courses yet. Add them one by one on Grade entry, or upload a courses file.</p>'}
    <p class="note">Add or update the catalogue from a spreadsheet with
      <button class="mini" data-nav="upload">Upload records</button> — choose "Courses and credit units".
      A course code already on file is updated, not duplicated. ${courses.length
        ? `Departments here: ${[...byDept.entries()].map(([d, n]) => `${esc(d)} (${n})`).join(', ')}.` : ''}</p>
  </div>`;
}

// The register card for a name/matric correction. Only name and number are offered here — the
// academic columns (department, programme, level) belong to the same PATCH endpoint but stay
// untouched unless a later change asks for them.
function editStudentCard() {
  const student = (S.data?.students ?? []).find(s => s.studentId === S.editing);
  if (!student) return '';
  return `
  <div class="card" aria-label="Edit student record">
    <h3>Edit ${esc(student.fullName)} (${esc(student.studentNumber)})</h3>
    <form class="f" id="student-edit-form">
      <label>Full name<input name="fullName" value="${esc(student.fullName)}" required autocomplete="off"></label>
      <label>Matric number<input name="studentNumber" value="${esc(student.studentNumber)}" required autocomplete="off"></label>
      <div class="row">
        <button class="btn">Save changes</button>
        <button class="btn ghost" type="button" data-edit-cancel>Cancel</button>
      </div>
    </form>
    <p class="note">Grades and attendance are linked to the student, not the number, so renumbering moves the history
      with the student. A number already on the register is refused. The change is written to the audit log (FR12).</p>
  </div>`;
}

// ---------------------------------------------------------------------- upload

function uploadView() {
  const kinds = S.data?.kinds ?? [];
  const kind = kinds.find(k => k.key === S.upload.kind) ?? kinds[0];
  const p = S.upload.preview;
  return `
  <div class="top"><h2>Upload student names and records</h2><div class="row">${periodPicker()}</div></div>
  ${noticeBox()}${messageLine()}
  <div class="card">
    <h3>1. Choose what the file contains</h3>
    <label>Import type<select data-act="kind">
      ${kinds.map(k => `<option value="${k.key}" ${k.key === S.upload.kind ? 'selected' : ''}>${esc(k.label)}</option>`).join('')}</select></label>
    <p class="note">${esc(kind?.description ?? '')}</p>
    ${kind ? `<p class="lbl">Columns: ${kind.columns.map(c => `<span class="badge${c.required ? ' miss' : ''}">${esc(c.key)}${c.required ? ' *' : ''}</span>`).join(' ')}</p>
      <a class="btn ghost" href="${apiUrl(`/api/admin/import/template/${kind.key}`)}" download>Download template</a>` : ''}
  </div>
  <div class="card">
    <h3>2. Select the CSV file</h3>
    <input class="drop" type="file" id="upload-file" accept=".csv,text/csv">
    <p class="lbl">${S.upload.name
      ? `Loaded ${esc(S.upload.name)} — ${S.upload.text.length} characters read.`
      : 'A comma-separated file with a header row, up to 8 MB. Quoted fields may contain commas and newlines.'}</p>
    <div class="row">
      <button class="btn" data-act="preview">Preview without writing</button>
      ${p ? `<button class="btn" data-act="commit" ${canCommitNow(p) ? '' : 'disabled'}
        aria-describedby="preview-verdict">Commit this file</button>
        <label class="ctl">If rows fail
          <select data-act="mode">
            <option value="strict" ${S.upload.mode === 'strict' ? 'selected' : ''}>refuse the whole file</option>
            <option value="skip_errors" ${S.upload.mode === 'skip_errors' ? 'selected' : ''}>skip them, import the rest</option>
          </select></label>` : ''}
    </div>
    <p class="note">Nothing is written in step 2. Preview and commit call the same validator, so a preview cannot
      promise rows the import would not write, and a commit is refused if the file no longer matches the previewed checksum.</p>
  </div>
  ${p ? previewCard(p) : ''}
  ${S.upload.result ? commitResultCard(S.upload.result) : ''}`;
}

function canCommitNow(p) {
  return p.canCommit || (S.upload.mode === 'skip_errors' && p.totals.validRows > 0);
}

// The verdict has to agree with the button next to it. In "skip them" mode a file with bad
// rows still commits the good ones, so "fix the problems first" would be a lie.
function verdict(p) {
  if (p.canCommit) return pill('ok', 'Ready to commit');
  if (S.upload.mode === 'skip_errors') {
    return p.totals.validRows
      ? pill('warn', `${p.totals.validRows} row(s) will be imported and ${p.totals.rejectedRows} skipped`)
      : pill('bad', 'No row in this file is valid, so there is nothing to import');
  }
  return pill('bad', 'Fix the problems below before committing');
}

function previewCard(p) {
  const keys = p.sample.length ? Object.keys(p.sample[0]).filter(k => k !== 'hasIssues') : [];
  // A wholesale rejection is almost always a heading problem, so the column report goes above
  // the per-row table: what the import needed, what heading the file actually used for it.
  const missing = (p.matchedColumns ?? []).filter(c => c.required && !c.present);
  const allRejected = p.totals.dataRows > 0 && p.totals.validRows === 0;
  return `<div class="card">
    <h3>3. Review the preview</h3>
    <div class="kv">
      <div><span class="lbl">Data rows</span><b>${p.totals.dataRows}</b></div>
      <div><span class="lbl">Valid</span><b>${p.totals.validRows}</b></div>
      <div><span class="lbl">Rejected</span><b>${p.totals.rejectedRows}</b></div>
      <div><span class="lbl">Checksum</span><b class="mono">${esc(String(p.checksum).slice(0, 16))}…</b></div>
      <div><span class="lbl">Previewed</span><b>${esc(when(p.uploadedAt))}</b></div>
    </div>
    <p id="preview-verdict">${verdict(p)}</p>
    ${missing.length ? `<div class="err" role="alert">The column headings in this file do not match what
      a ${esc(p.label)} import needs — no row can be read until they are fixed. Missing required
      column${missing.length === 1 ? '' : 's'}: ${missing.map(c => esc(c.key)).join(', ')}.</div>
      <div class="wide"><table>
        <caption class="lbl" style="text-align:left;padding:6px 10px">What the import looked for in this file</caption>
        <thead><tr><th scope="col">Column</th><th scope="col">Required</th><th scope="col">Heading found in the file</th>
          <th scope="col">Headings accepted</th></tr></thead>
        ${p.matchedColumns.map(c => `<tr${c.required && !c.present ? ' class="issue-row"' : ''}>
          <td class="mono">${esc(c.key)}</td><td>${c.required ? 'yes' : 'no'}</td>
          <td>${c.present ? esc(c.matchedHeader) : '<span class="lbl">not found</span>'}</td>
          <td class="lbl">${esc(c.aliases.join(', '))}</td></tr>`).join('')}
      </table></div>`
      : allRejected ? '<div class="err" role="alert">Every row was rejected, so nothing would be imported. '
        + 'The per-row problems below give the reason for each.</div>' : ''}
    <p class="row">${p.matchedColumns.map(c => `<span class="badge${c.present ? '' : ' miss'}" title="${c.required ? 'required' : 'optional'}${c.matchedHeader ? ` — found as "${esc(c.matchedHeader)}"` : ''}">${esc(c.key)}${c.required ? ' *' : ''}</span>`).join(' ')}</p>
    ${p.summary.length ? `<ul class="issue">${p.summary.map(s => `<li><b>${esc(String(s.value))}</b> ${esc(s.label)}</li>`).join('')}</ul>` : ''}
    ${p.issues.length
      ? `<div class="wide"><table>
          <thead><tr><th scope="col">Row</th><th scope="col">Column</th><th scope="col">Problem</th><th scope="col">How to fix</th></tr></thead>
          ${p.issues.map(i => `<tr class="issue-row"><td>${esc(i.rowNumber ?? 1)}</td><td class="mono">${esc(i.column ?? '')}</td>
            <td>${esc(i.message)}</td><td class="lbl">${esc(i.fix ?? '')}</td></tr>`).join('')}</table></div>` +
        (p.issuesTruncated ? '<p class="lbl">Only the first 200 problems are listed.</p>' : '')
      : '<p class="lbl">No row problems found.</p>'}
    ${p.notices.length ? `<p class="lbl">${p.notices.map(n => esc(n.message)).join(' ')}</p>` : ''}
    ${keys.length ? `<details><summary>The first ${p.sample.length} row(s) as the server read them</summary>
      <div class="wide"><table>
        <thead><tr>${keys.map(k => `<th scope="col">${esc(k)}</th>`).join('')}</tr></thead>
        ${p.sample.map(r => `<tr>${keys.map(k => `<td>${esc(r[k] ?? '')}${k === 'rowNumber' && r.hasIssues ? ' ⚠' : ''}</td>`).join('')}</tr>`).join('')}
      </table></div></details>` : ''}
  </div>`;
}

function commitResultCard(r) {
  return `<div class="card">
    <h3>Import finished</h3>
    <div class="good" role="status">${esc(describeWritten(r.written))}${r.written.skippedRows ? ` · ${r.written.skippedRows} row(s) skipped` : ''}</div>
    <p class="lbl">Mode: ${esc(r.mode)} · rows read: ${r.totals.dataRows} · finished ${esc(when(r.generatedAt))}</p>
    ${r.alertsRaised ? `<p class="lbl">The alert rules were re-checked for the students this upload touched and ${r.alertsRaised} new alert(s) were raised.</p>` : ''}
  </div>`;
}

const describeWritten = written =>
  Object.entries(written).filter(([k, v]) => v && k !== 'skippedRows')
    .map(([k, v]) => `${v} ${k.replace(/([A-Z])/g, ' $1').toLowerCase().trim()}`).join(', ') || 'no rows were written';

// ---------------------------------------------------------------------- rules, scale, audit

function rulesView() {
  const rules = S.data?.rules ?? [];
  const settings = S.session.settings ?? [];
  return `
  <div class="top"><h2>Alerts and calculation rules</h2><div class="row">${periodPicker()}</div></div>
  ${noticeBox()}${messageLine()}
  <div class="card wide">
    <h3>Alert rules</h3>
    <table>
      <thead><tr><th scope="col">Rule</th><th scope="col">Threshold</th><th scope="col">State</th><th scope="col">Boundary</th><th scope="col">Description</th></tr></thead>
      ${rules.map(r => `<tr>
        <td>${esc(RULE_LABELS[r.rule_type] ?? r.rule_type)}</td>
        <td><form class="row" id="rule-${r.rule_id}">
          <input name="threshold" type="number" step="any" min="0" value="${r.threshold_value}" style="width:110px" aria-label="${esc(RULE_LABELS[r.rule_type] ?? r.rule_type)} threshold">
          <input type="checkbox" name="active" ${r.active ? 'checked' : ''} style="width:auto" aria-label="enabled">
          <button class="mini">Save</button></form></td>
        <td>${r.active ? pill('ok', 'on') : pill('warn', 'off')}</td>
        <td class="lbl">${r.rule_type === 'gpa_drop' ? 'fires at or above' : 'fires strictly below'}</td>
        <td class="lbl">${esc(r.description ?? '')}</td></tr>`).join('')}
    </table>
    <p class="note">This is the boundary rule TC10 records: a value exactly on a minimum threshold does not alert, and a
      drop exactly equal to the threshold does. Saving re-checks the current session and logs the change (FR10, FR12).</p>
  </div>
  <div class="card">
    <h3>Calculation settings</h3>
    ${settings.map(s => `<form class="row" id="setting-${esc(s.key)}">
      <label style="flex:1;min-width:220px">${esc(s.label)}
        <span class="lbl">${esc(s.description ?? '')}</span></label>
      ${s.options ? `<select name="value" style="width:140px">${s.options.map(o => `<option value="${esc(o)}" ${String(o) === String(s.value) ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`
        : `<input name="value" type="${s.valueType === 'number' ? 'number' : 'text'}" step="any" value="${esc(s.value)}" style="width:140px">`}
      <button class="mini">Save</button>
      <span class="lbl mono">${esc(s.key)} = ${esc(s.value)}</span>
    </form>`).join('')}
  </div>`;
}

function scaleView() {
  const bands = S.session.gradeScale ?? [];
  const problems = scaleProblems(bands);
  return `
  <div class="top"><h2>Grade scale</h2><div class="row">${periodPicker()}</div></div>
  ${noticeBox()}${messageLine()}
  <div class="card wide">
    <h3>Bands used by every GPA calculation</h3>
    <p class="lbl">The prototype hard-coded this mapping. Here it is data, so an institution on a different scale edits
      the table instead of the code (FR14).</p>
    <form id="scale-form">
      <table>
        <thead><tr><th scope="col">Letter</th><th scope="col">Grade points</th><th scope="col">Lowest score</th><th scope="col">Highest score</th></tr></thead>
        ${bands.map((b, i) => `<tr>
          <td><input name="letter-${i}" value="${esc(b.letter)}" style="width:80px" aria-label="letter of band ${i + 1}"></td>
          <td><input name="point-${i}" type="number" step="0.1" value="${b.gradePoint}" style="width:100px" aria-label="grade points of band ${i + 1}"></td>
          <td><input name="min-${i}" type="number" step="1" min="0" max="100" value="${b.minScore}" style="width:100px" aria-label="lowest score of band ${i + 1}"></td>
          <td><input name="max-${i}" type="number" step="1" min="0" max="100" value="${b.maxScore}" style="width:100px" aria-label="highest score of band ${i + 1}"></td></tr>`).join('')}
      </table>
      <div class="row" style="margin-top:10px">
        <button class="btn">Replace the scale</button>
        <button class="mini" data-act="add-band">Add a band</button>
      </div>
    </form>
    ${problems.length ? `<p class="err">${problems.map(esc).join(' ')}</p>` : '<p class="lbl">The bands cover 0 to 100 with no gaps and no overlaps.</p>'}
    <p class="note">Saving replaces the whole scale in one transaction and writes an audit entry. Stored scores are
      re-classified when they are read next, so a historical GPA can move after a scale change.</p>
  </div>`;
}

function scaleProblems(bands) {
  if (!bands.length) return ['The scale has no bands.'];
  const sorted = [...bands].sort((a, b) => a.minScore - b.minScore);
  const errors = [];
  if (sorted[0].minScore > 0) errors.push(`Scores below ${sorted[0].minScore} have no band.`);
  if (sorted.at(-1).maxScore < 100) errors.push(`Scores above ${sorted.at(-1).maxScore} have no band.`);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].minScore <= sorted[i - 1].maxScore) {
      // A band added with "Add a band" has no letter yet, so "F and  overlap." is unreadable.
      const name = (b) => b.letter || 'the untitled band';
      errors.push(`${name(sorted[i - 1])} and ${name(sorted[i])} overlap.`);
    }
  }
  return errors;
}

function auditView() {
  const entries = S.data?.entries ?? [];
  return `
  <div class="top"><h2>Audit log</h2><div class="row">${periodPicker()}</div></div>
  ${noticeBox()}${messageLine()}
  <div class="card">
    <form class="f" id="audit-filter">
      <label>Filter by action<input name="action" value="${esc(S.filters.audit)}" placeholder="grade.update, import.commit, auth.login" autocomplete="off"></label>
      <button class="btn ghost">Filter</button>
    </form>
  </div>
  <div class="card wide">
    <h3>${entries.length} entries</h3>
    <table>
      <thead><tr><th scope="col">Time</th><th scope="col">User</th><th scope="col">Role</th><th scope="col">Action</th><th scope="col">Detail</th><th scope="col">IP</th></tr></thead>
      ${entries.map(e => `<tr><td>${esc(when(e.time))}</td><td>${esc(e.username ?? 'anonymous')}</td>
        <td>${esc(e.role ?? '')}</td><td class="mono">${esc(e.action)}</td><td>${esc(e.summary)}</td>
        <td class="lbl mono">${esc(e.ip ?? '')}</td></tr>`).join('')}
    </table>
    <p class="note">Sign-ins, failed and blocked attempts, endpoint denials, grade and attendance changes, threshold and
      settings changes, uploads and alert handling are all recorded with the actor and the time (FR12, TC16).</p>
  </div>`;
}

// ---------------------------------------------------------------------- login

function loginView() {
  return `<div class="login">
    <h1>Student Academic Analytics Dashboard</h1>
    <p>Sign in with the account issued by your institution. The role on the account decides which console opens.</p>
    ${S.error ? `<div class="err" role="alert">${esc(S.error)}</div>` : ''}
    ${S.notice ? `<div class="msg ${S.notice.kind}" role="status">${esc(S.notice.text)}</div>` : ''}
    <form id="login-form" class="stack">
      <label>Username<input name="username" autocomplete="username" required value="${esc(S.loginName ?? '')}"></label>
      <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
      <button class="btn" type="submit">Sign in</button>
    </form>
    <p class="note">Passwords are verified against a scrypt hash and never read by the page. Sessions expire after eight
      hours or on sign-out, inactive accounts are refused even with the right password, and repeated failures are
      throttled (4.3.1).</p>
  </div>`;
}

// ---------------------------------------------------------------------- render

function render() {
  const root = document.getElementById('root');
  if (!S.session) { root.innerHTML = loginView(); return; }

  let body = '';
  if (S.loading) body = '<div class="loading" role="status">Loading…</div>';
  else if (!S.data && S.view !== 'scale') body = noticeBox() + messageLine();
  else {
    switch (S.view) {
      case 'dash': body = dashboardView(S.data, ''); break;
      case 'alerts': body = alertsSection(S.data); break;
      case 'student': body = dashboardView(S.data,
        `<button class="btn ghost" data-act="back">Back to the list</button>`); break;
      case 'roster': body = rosterView(); break;
      case 'cohort': body = cohortView(); break;
      case 'grades': body = gradesView(); break;
      case 'attendance': body = attendanceView(); break;
      case 'students': body = studentsView(); break;
      case 'courses': body = coursesView(); break;
      case 'upload': body = uploadView(); break;
      case 'rules': body = rulesView(); break;
      case 'scale': body = scaleView(); break;
      case 'audit': body = auditView(); break;
      default: body = noticeBox();
    }
  }
  root.innerHTML = `<div class="app">${nav()}<main id="main">${body}</main></div>`;
}

// ---------------------------------------------------------------------- actions

async function run(action) {
  S.loading = true;
  render();
  try {
    await action();
  } catch (err) {
    S.notice = null;
    // A 401 only means an ended session when a signed-in console loses it. On the sign-in
    // endpoint it means the credentials were refused, and the server's own wording is kept.
    if (err.status === 401 && S.session) {
      S.session = null;
      S.error = 'Your session has ended. Sign in again.';
    } else {
      S.error = err.message;
    }
  }
  S.loading = false;
  render();
}

const fields = form => Object.fromEntries(new FormData(form).entries());

async function onSubmit(event) {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  event.preventDefault();
  const data = fields(form);

  if (form.id === 'login-form') {
    return run(async () => {
      S.error = null;
      S.loginName = data.username;
      const result = await api('/api/auth/login', { method: 'POST', json: { username: data.username, password: data.password } });
      S.session = null;
      S.loginName = '';
      await boot();
      if (S.session) S.notice = { kind: 'good', text: `Signed in as ${result.user.fullName} (${ROLE_LABELS[result.user.role]}).`, details: null };
    });
  }

  if (form.id === 'grade-form') {
    return run(async () => {
      const r = await api('/api/admin/grades', { method: 'POST', json: {
        student_number: data.student_number, course_code: data.course_code, semester_id: data.semester_id,
        score: data.score, status: data.status, reason: data.reason || null
      } });
      await afterMutation(
        `${r.detail.full_name} · ${r.detail.course_code} saved as ${data.score} (${r.letter} = ${r.gradePoint} point${r.gradePoint === 1 ? '' : 's'})${r.updated ? ', corrected' : ''}.`,
        r.newAlerts.length ? [`Raised: ${r.newAlerts.join('; ')}`] : null);
    });
  }

  if (form.id === 'attendance-form') {
    return run(async () => {
      const r = await api('/api/admin/attendance', { method: 'POST', json: {
        session_id: data.session_id, student_id: data.student_id, status: data.status,
        note: data.note || null, reason: data.reason || null
      } });
      await afterMutation(r.unchanged ? 'Nothing changed - that mark was already recorded.' : 'Attendance saved.',
        r.newAlerts.length ? [`Raised: ${r.newAlerts.join('; ')}`] : null,
        r.unchanged ? 'note' : 'good');
    });
  }

  if (form.id === 'session-form') {
    if (!data.course_id) { S.error = 'Schedule a course first — there is no course to attach a session to.'; render(); return; }
    return run(async () => {
      const r = await api('/api/admin/sessions', { method: 'POST', json: {
        course_id: data.course_id, semester_id: data.semester_id, session_label: data.session_label,
        session_date: data.session_date || null
      } });
      await afterMutation(`Session "${data.session_label}" opened (id ${r.sessionId}).`);
    });
  }

  if (form.id === 'student-form') {
    return run(async () => {
      const r = await api('/api/admin/students', { method: 'POST', json: {
        studentNumber: data.studentNumber, fullName: data.fullName, department: data.department,
        programme: data.programme, level: Number(data.level), status: 'active',
        adviserUsername: data.adviserUsername || null
      } });
      await afterMutation(`Student ${data.fullName} created (id ${r.studentId}).`);
    });
  }

  if (form.id === 'student-edit-form') {
    return run(async () => {
      const r = await api(`/api/admin/students/${S.editing}`, { method: 'PATCH', json: {
        fullName: data.fullName, studentNumber: data.studentNumber } });
      S.editing = null;
      await afterMutation(r.unchanged ? 'Nothing changed - that name and number were already on the register.'
        : `Register updated: ${r.student.fullName} (${r.student.studentNumber}).`);
    });
  }

  if (form.id === 'student-search') {
    S.filters.students = data.q ?? '';
    return run(() => reload());
  }

  if (form.id === 'audit-filter') {
    S.filters.audit = data.action ?? '';
    return run(() => reload());
  }

  if (form.id.startsWith('rule-')) {
    return run(async () => {
      const r = await api(`/api/admin/rules/${form.id.slice(5)}`, { method: 'PUT',
        json: { threshold: Number(data.threshold), active: data.active === 'on' } });
      await afterMutation(`Rule ${r.rule.rule_type} saved at ${r.rule.threshold_value}.`,
        r.newAlerts.length ? [`${r.newAlerts.length} new alert(s) raised across the current session.`] : null);
    });
  }

  if (form.id.startsWith('setting-')) {
    const key = form.id.slice('setting-'.length);
    return run(async () => {
      await api(`/api/admin/settings/${encodeURIComponent(key)}`, { method: 'PUT', json: { value: data.value } });
      await afterMutation(`Setting ${key} saved.`);
    });
  }

  if (form.id === 'scale-form') {
    return run(async () => {
      const bands = Object.keys(data).filter(k => k.startsWith('letter-')).map(k => {
        const i = k.slice('letter-'.length);
        return { letter: String(data[k]).trim(), gradePoint: Number(data[`point-${i}`]),
          minScore: Number(data[`min-${i}`]), maxScore: Number(data[`max-${i}`]) };
      });
      const r = await api('/api/admin/grade-scale', { method: 'PUT', json: { bands } });
      await refreshSession();
      S.notice = { kind: 'good', text: `Grade scale replaced with ${r.bands.length} bands.`, details: null };
      await reload();
    });
  }
}

async function onClick(event) {
  const navButton = event.target.closest('[data-nav]');
  if (navButton) return goTo(navButton.dataset.nav);

  const openRow = event.target.closest('[data-open]');
  if (openRow) return goTo('student', Number(openRow.dataset.open));

  const review = event.target.closest('[data-review]');
  if (review) {
    return run(async () => {
      await api(`/api/alerts/${review.dataset.review}/review`, { method: 'POST', json: { status: review.dataset.status } });
      await afterMutation(`Alert ${review.dataset.review} marked ${review.dataset.status}.`);
    });
  }

  const reopen = event.target.closest('[data-reopen]');
  if (reopen) {
    return run(async () => {
      await api(`/api/alerts/${reopen.dataset.reopen}/review`, { method: 'POST', json: { status: 'active' } });
      await afterMutation(`Alert ${reopen.dataset.reopen} reopened.`);
    });
  }

  const editStudent = event.target.closest('[data-edit]');
  if (editStudent) {
    S.editing = Number(editStudent.dataset.edit);
    render();
    document.querySelector('#student-edit-form input[name=fullName]')?.focus();
    return;
  }

  if (event.target.closest('[data-edit-cancel]')) {
    S.editing = null;
    render();
    return;
  }

  const deactivate = event.target.closest('[data-deactivate]');
  if (deactivate) {
    if (!confirm('Deactivate this student? Their sign-in is closed and the academic history is kept.')) return;
    return run(async () => {
      await api(`/api/admin/students/${deactivate.dataset.deactivate}/deactivate`, { method: 'POST' });
      await afterMutation('Student deactivated.');
    });
  }

  const act = event.target.closest('[data-act]')?.dataset.act;
  if (!act) return;

  if (act === 'signout') {
    return run(async () => {
      await api('/api/auth/logout', { method: 'POST' });
      S.session = null; S.data = null; S.notice = null; S.error = null; S.view = '';
    });
  }
  if (act === 'theme') {
    const root = document.documentElement;
    const dark = getComputedStyle(root).getPropertyValue('--bg').trim().toLowerCase() === '#0e1a1c';
    root.dataset.theme = dark ? 'light' : 'dark';
    localStorage.setItem('saad-theme', root.dataset.theme);
    return;
  }
  if (act === 'back') return goTo(S.session.user.role === 'administrator' ? 'cohort' : 'roster');
  if (act === 'evaluate') {
    return run(async () => {
      const r = await api('/api/admin/alerts/evaluate', { method: 'POST', json: { semester_id: S.semesterId } });
      await afterMutation(`Checked ${r.checked} students for ${r.period}: ${r.created} raised, ${r.alreadyOpen} already open.`);
    });
  }
  if (act === 'add-band') {
    S.session.gradeScale.push({ bandId: null, letter: '', gradePoint: 0, minScore: 0, maxScore: 0 });
    render();
    return;
  }
  if (act === 'preview') {
    if (!S.upload.text) { S.error = 'Choose a CSV file first.'; render(); return; }
    return run(async () => {
      try {
        S.upload.preview = await api(`/api/admin/import/${S.upload.kind}/preview`, { method: 'POST', csv: S.upload.text });
        S.upload.result = null;
        S.error = null;
        S.notice = { kind: 'good', text: `Previewed ${S.upload.preview.totals.dataRows} row(s). Nothing has been written.`, details: null };
      } catch (err) {
        S.upload.preview = null;
        S.error = err.message;
      }
    });
  }
  if (act === 'commit') {
    const p = S.upload.preview;
    if (!p) return;
    if (S.upload.mode === 'strict' && !p.canCommit) {
      S.error = `${p.totals.rejectedRows} row(s) failed validation, so nothing was written. Correct the file, or choose to skip those rows.`;
      render();
      return;
    }
    if (!confirm(`Write ${p.totals.validRows} valid row(s) of "${p.label}" to the database?`)) return;
    return run(async () => {
      try {
        const r = await api(`/api/admin/import/${S.upload.kind}/commit`, {
          method: 'POST', csv: S.upload.text, query: { checksum: p.checksum, mode: S.upload.mode }
        });
        S.upload.result = r;
        S.upload.preview = null;
        S.error = null;
        await refreshSession();
        S.notice = { kind: 'good', text: `Imported ${p.label}.`, details: null };
        await reload();
      } catch (err) {
        S.error = err.message;
        if (err.details?.issues) S.upload.preview = { ...p, issues: err.details.issues, totals: err.details.totals ?? p.totals, canCommit: false };
      }
    });
  }
}

async function onChange(event) {
  const target = event.target;
  if (target.dataset.act === 'period') {
    S.semesterId = Number(target.value);
    return run(() => reload());
  }
  if (target.dataset.act === 'kind') {
    S.upload.kind = target.value;
    S.upload.preview = null;
    S.upload.result = null;
    return render();
  }
  if (target.dataset.act === 'mode') {
    S.upload.mode = target.value;
    return render();
  }
  if (target.id === 'upload-file') {
    const file = target.files?.[0];
    if (!file) return;
    // Refuse workbooks before reading them as text, which would mangle every byte silently.
    const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    if ((head[0] === 0x50 && head[1] === 0x4B && head[2] === 0x03 && head[3] === 0x04)
      || (head[0] === 0xD0 && head[1] === 0xCF && head[2] === 0x11 && head[3] === 0xE0)) {
      S.upload.text = ''; S.upload.name = ''; S.upload.preview = null; S.upload.result = null;
      S.error = `"${file.name}" is an Excel workbook, not a CSV. In Excel choose File > Save As > `
        + '"CSV (Comma delimited) (*.csv)" and upload the .csv file it creates.';
      render();
      return;
    }
    S.upload.text = await file.text();
    S.upload.name = file.name;
    S.upload.preview = null;
    S.upload.result = null;
    S.error = null;
    render();
  }
}

// ---------------------------------------------------------------------- start

const savedTheme = localStorage.getItem('saad-theme');
if (savedTheme) document.documentElement.dataset.theme = savedTheme;

const root = document.getElementById('root');
root.addEventListener('submit', onSubmit);
root.addEventListener('click', onClick);
root.addEventListener('change', onChange);
document.addEventListener('keydown', event => {
  const row = event.target instanceof Element ? event.target.closest('tr.click') : null;
  if (row && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault();
    goTo('student', Number(row.dataset.open));
  }
});

boot();
