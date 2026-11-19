import crypto from 'node:crypto';
import * as records from '../services/records.js';
import * as dashboard from '../services/dashboard.js';
import * as alerts from '../services/alerts.js';
import * as audit from '../services/audit.js';
import * as reports from '../services/reports.js';
import * as importer from '../services/import.js';
import { loadScale, scaleIsSane } from '../services/grading.js';
import { attendancePolicy } from '../services/attendance.js';
import { settingsCatalogue, setSetting, DEFAULT_SETTINGS } from '../services/settings.js';
import { HttpError, MAX_UPLOAD_BYTES } from '../http.js';
import { verifyPassword, createSession, destroySession } from '../auth.js';

/**
 * The application tier. Roles are declared here and checked before any handler runs, so the
 * browser is never the authority on permissions (3.13, TC03, TC14).
 */

const ALL = null;
const STAFF = ['lecturer', 'administrator'];
const ADMIN = ['administrator'];

export function buildRoutes(db) {
  const nowIso = () => new Date().toISOString();

  const get = (id, label) => {
    const value = Number(id);
    if (!Number.isInteger(value) || value <= 0) throw new HttpError(400, `That ${label} is not a valid identifier.`);
    return value;
  };

  const requireSemester = query => {
    const { semester, error } = dashboard.resolveSemester(db, query.semester_id);
    if (error) throw new HttpError(400, error);
    if (!semester) throw new HttpError(409, 'No academic session exists yet. Import one before viewing a dashboard.');
    return semester;
  };

  const scopedStudent = (principal, studentId) => {
    const student = records.getStudent(db, studentId);
    if (!student) throw new HttpError(404, 'That student record does not exist.');
    // TC14: the record is not disclosed to someone it is not assigned to. The refusal is
    // logged like a role refusal is, because reaching for a record outside your scope is the
    // attempt an administrator would want to see.
    if (!records.canViewStudent(db, principal, studentId)) {
      try {
        audit.record(db, { actor: principal, action: 'access.denied', entityType: 'student',
          entityId: studentId, now: nowIso(),
          summary: `${principal.role} attempted to read student record ${studentId}` });
      } catch {
        // A failed log write must not turn a refusal into a 500.
      }
      throw new HttpError(403, 'You are not authorised to view that student record.');
    }
    return student;
  };

  /** Re-runs the rules after a data change and returns the alerts that were newly raised. */
  const reEvaluate = (principal, studentId, semester) => {
    if (!studentId || !semester) return [];
    const result = alerts.evaluate(db, studentId, semester, { now: nowIso(), policy: attendancePolicy(db) });
    if (result.created.length) {
      audit.record(db, { actor: principal, action: 'alert.evaluate', entityType: 'student', entityId: studentId,
        summary: `Raised ${result.created.length} new alert(s) for ${result.student?.full_name ?? studentId} in ${result.period}`,
        now: nowIso() });
    }
    return result.created;
  };

  const checksum = text => crypto.createHash('sha256').update(text).digest('hex');

  return [
    // ---------------------------------------------------------------- public
    {
      method: 'POST', path: '/api/auth/login', roles: ALL, anonymous: true,
      handler: ({ body, ip }) => {
        const username = String(body.username ?? '').trim();
        const password = String(body.password ?? '');
        if (!username || !password) throw new HttpError(400, 'Enter both a username and a password.');
        guardBruteForce(ip, username);

        const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
        // TC02: one message for an unknown account and a wrong password, so the endpoint
        // cannot be used to enumerate which usernames exist.
        if (!user || !verifyPassword(password, user.password_hash)) {
          noteFailure(ip, username);
          audit.record(db, { actor: null, action: 'auth.failed', entityType: 'user', entityId: null,
            summary: `Failed sign-in attempt for "${username}"`, ip, now: nowIso() });
          throw new HttpError(401, 'Those credentials were not accepted.');
        }
        if (user.status !== 'active') {
          noteFailure(ip, username);
          audit.record(db, { actor: null, action: 'auth.blocked', entityType: 'user', entityId: user.user_id,
            summary: `Inactive account "${username}" attempted to sign in`, ip, now: nowIso() });
          throw new HttpError(403, 'That account is not active. Contact the administrator.');
        }
        clearFailures(ip, username);
        const session = createSession(db, user.user_id);
        db.prepare('UPDATE users SET last_login_at = ? WHERE user_id = ?').run(nowIso(), user.user_id);
        audit.record(db, {
          actor: { userId: user.user_id, username: user.username }, action: 'auth.login',
          entityType: 'user', entityId: user.user_id,
          summary: `${user.full_name} (${user.role}) signed in`, ip, now: nowIso()
        });
        const studentRow = user.role === 'student'
          ? db.prepare('SELECT student_id FROM students WHERE user_id = ?').get(user.user_id) : null;
        return {
          status: 200,
          body: {
            user: {
              userId: user.user_id, username: user.username, fullName: user.full_name,
              role: user.role, studentId: studentRow?.student_id ?? null
            },
            session: { expiresAt: session.expires }
          },
          cookie: session
        };
      }
    },

    {
      method: 'POST', path: '/api/auth/logout', roles: ALL,
      handler: ({ principal, token }) => {
        destroySession(db, token);
        audit.record(db, { actor: principal, action: 'auth.logout', entityType: 'user',
          entityId: principal.userId, summary: `${principal.fullName} signed out`, now: nowIso() });
        return { status: 200, body: { ok: true }, clearCookie: true };
      }
    },

    // ------------------------------------------------------------- everyone
    {
      method: 'GET', path: '/api/session', roles: ALL,
      handler: ({ principal, query }) => {
        const anySemester = db.prepare('SELECT 1 AS one FROM semesters LIMIT 1').get();
        const semester = anySemester ? requireSemester(query) : null;
        const scope = records.scopedStudentIds(db, principal);
        const ownStudent = principal.role === 'student'
          ? (principal.studentId ? records.getStudent(db, principal.studentId) : null) : null;
        return {
          user: {
            userId: principal.userId, username: principal.username, fullName: principal.fullName,
            role: principal.role, studentId: principal.studentId
          },
          student: ownStudent ? publicStudent(ownStudent) : null,
          scope: {
            kind: scope.all ? 'all' : 'listed',
            studentCount: scope.all
              ? db.prepare("SELECT COUNT(*) AS n FROM students WHERE status = 'active'").get().n
              : scope.ids.length
          },
          periods: dashboard.periodOptions(db, semester?.semester_id ?? null),
          period: semester ? { semesterId: semester.semester_id, label: records.semesterLabel(semester) } : null,
          rules: alerts.listRules(db).map(r => ({
            ruleId: r.rule_id, ruleType: r.rule_type, threshold: r.threshold_value,
            active: r.active === 1, description: r.description
          })),
          settings: settingsCatalogue(db),
          gradeScale: loadScale(db).map(b => ({
            bandId: b.band_id, letter: b.grade_letter, gradePoint: b.grade_point,
            minScore: b.min_score, maxScore: b.max_score
          })),
          attendancePolicy: attendancePolicy(db),
          capabilities: capabilitiesFor(principal.role)
        };
      }
    },

    {
      method: 'GET', path: '/api/students/:id/dashboard', roles: ALL,
      handler: ({ principal, params, query }) => {
        const student = scopedStudent(principal, get(params.id, 'student id'));
        const semester = requireSemester(query);
        const built = dashboard.assemble(db, student.student_id, semester, { policy: attendancePolicy(db) });
        if (!built.ok) throw new HttpError(built.status ?? 400, built.error);
        const open = alerts.listForStudent(db, student.student_id, { status: 'active' });
        const handled = alerts.listForStudent(db, student.student_id).filter(a => a.status !== 'active');
        return { status: 200, body: { ...built, alerts: open, alertHistory: handled } };
      }
    },

    {
      method: 'GET', path: '/api/students/:id/report.csv', roles: ALL,
      handler: ({ principal, params, query }) => {
        const student = scopedStudent(principal, get(params.id, 'student id'));
        const semester = requireSemester(query);
        const csv = reports.studentGradesCsv(db, student, semester, {
          generatedAt: nowIso(), requestedBy: `${principal.username} (${principal.role})`
        });
        return {
          status: 200, raw: csv, contentType: 'text/csv; charset=utf-8',
          headers: { 'Content-Disposition': `attachment; filename="results_${student.student_number.replace(/[^\w.-]/g, '_')}.csv"` }
        };
      }
    },

    // ------------------------------------------------------- adviser + admin
    {
      method: 'GET', path: '/api/roster', roles: STAFF,
      handler: ({ principal, query }) => {
        const semester = requireSemester(query);
        const scope = records.scopedStudentIds(db, principal);
        const students = scope.all
          ? db.prepare("SELECT student_id FROM students WHERE status = 'active' ORDER BY full_name").all()
          : db.prepare(`SELECT s.student_id FROM students s
              JOIN student_advisers sa ON sa.student_id = s.student_id
              WHERE sa.adviser_id = ? AND s.status = 'active' ORDER BY s.full_name`).all(principal.userId);
        const rows = reports.cohortRows(db, semester, students.map(s => s.student_id), { policy: attendancePolicy(db) });
        const counts = alerts.countsForStudents(db, rows.map(r => r.studentId));
        return {
          status: 200,
          body: {
            period: { semesterId: semester.semester_id, label: records.semesterLabel(semester) },
            role: principal.role,
            scope: scope.all ? 'All active students' : 'Students assigned to you',
            students: rows.map(r => ({
              ...r,
              open: counts.get(r.studentId)?.open ?? 0,
              reviewed: counts.get(r.studentId)?.reviewed ?? 0
            })),
            totals: {
              students: rows.length,
              withOpenAlerts: rows.filter(r => r.open_alerts > 0).length,
              critical: rows.reduce((n, r) => n + r.critical_alerts, 0)
            }
          }
        };
      }
    },

    {
      method: 'POST', path: '/api/alerts/:id/review', roles: STAFF,
      handler: ({ principal, params, body }) => {
        const status = String(body.status ?? 'reviewed');
        if (!['reviewed', 'dismissed', 'active'].includes(status)) {
          throw new HttpError(400, 'Alert status must be reviewed, dismissed or active.');
        }
        const alertId = get(params.id, 'alert id');
        const result = alerts.transition(db, alertId, status, principal, nowIso());
        if (!result.ok) throw new HttpError(404, result.error);
        audit.record(db, {
          actor: principal, action: `alert.${status}`, entityType: 'alert', entityId: alertId,
          summary: `Alert ${alertId} for ${result.alert.full_name} (${result.alert.student_number}) marked ${status}`,
          now: nowIso()
        });
        return { status: 200, body: { ok: true, alertId, status, previous: result.previous ?? null } };
      }
    },

    // -------------------------------------------------------------- admin
    {
      method: 'GET', path: '/api/admin/students', roles: ADMIN,
      handler: ({ query }) => {
        const { rows, total } = records.listStudents(db, {
          search: query.q ?? null, department: query.department ?? null,
          status: query.status ?? null, limit: Number(query.limit ?? 100), offset: Number(query.offset ?? 0)
        });
        return {
          status: 200,
          body: {
            total,
            students: rows.map(r => ({
              studentId: r.student_id, studentNumber: r.student_number, fullName: r.full_name,
              department: r.department, programme: r.programme, level: r.level, status: r.status,
              username: r.username ?? null, accountStatus: r.account_status ?? null,
              adviserCount: r.adviser_count
            }))
          }
        };
      }
    },

    {
      method: 'POST', path: '/api/admin/students', roles: ADMIN,
      handler: ({ principal, body }) => {
        const payload = { ...body };
        if (payload.adviserUsername && !payload.adviserUserId) {
          const adviser = db.prepare("SELECT user_id FROM users WHERE username = ? AND status = 'active'")
            .get(String(payload.adviserUsername).trim());
          if (!adviser) throw new HttpError(400, `No active account with the username "${payload.adviserUsername}".`);
          payload.adviserUserId = adviser.user_id;
        }
        const result = records.createStudent(db, payload, principal, { now: nowIso() });
        if (!result.ok) throw new HttpError(400, result.errors.join(' '), result.errors);
        return { status: 201, body: { ok: true, studentId: result.studentId } };
      }
    },

    {
      method: 'PATCH', path: '/api/admin/students/:id', roles: ADMIN,
      handler: ({ principal, params, body }) => {
        const result = records.updateStudent(db, get(params.id, 'student id'), body, principal, { now: nowIso() });
        if (!result.ok) throw new HttpError(400, result.errors.join(' '), result.errors);
        return { status: 200, body: { ok: true, unchanged: result.unchanged ?? false, student: publicStudent(result.student) } };
      }
    },

    {
      method: 'POST', path: '/api/admin/students/:id/deactivate', roles: ADMIN,
      handler: ({ principal, params }) => {
        const result = records.deactivateStudent(db, get(params.id, 'student id'), principal, { now: nowIso() });
        if (!result.ok) throw new HttpError(404, result.error);
        return { status: 200, body: { ok: true } };
      }
    },

    {
      method: 'POST', path: '/api/admin/students/:id/advisers', roles: ADMIN,
      handler: ({ principal, params, body }) => {
        const adviser = body.username
          ? db.prepare('SELECT user_id FROM users WHERE username = ?').get(String(body.username).trim())
          : db.prepare('SELECT user_id FROM users WHERE user_id = ?').get(get(body.userId, 'user id'));
        if (!adviser) throw new HttpError(404, 'No account with that username.');
        const result = records.assignAdviser(db, get(params.id, 'student id'), adviser.user_id, principal, { now: nowIso() });
        if (!result.ok) throw new HttpError(400, result.error);
        return { status: 200, body: { ok: true, assigned: result.assigned } };
      }
    },

    {
      method: 'GET', path: '/api/admin/courses', roles: ADMIN,
      handler: ({ query }) => ({
        status: 200,
        body: { courses: records.listCourses(db, { semesterId: query.semester_id ? get(query.semester_id, 'semester id') : null }) }
      })
    },

    {
      method: 'POST', path: '/api/admin/courses', roles: ADMIN,
      handler: ({ principal, body }) => {
        const result = records.upsertCourse(db, body, principal, { now: nowIso() });
        if (!result.ok) throw new HttpError(400, result.error);
        return { status: 200, body: { ok: true, courseId: result.courseId, created: result.created ?? false } };
      }
    },

    {
      method: 'GET', path: '/api/admin/semesters', roles: ADMIN,
      handler: () => ({ status: 200, body: { semesters: records.listSemesters(db) } })
    },

    {
      method: 'POST', path: '/api/admin/semesters', roles: ADMIN,
      handler: ({ principal, body }) => {
        const result = records.createSemester(db, body, principal, { now: nowIso() });
        if (!result.ok) throw new HttpError(400, result.error);
        return { status: 201, body: { ok: true, semesterId: result.semesterId } };
      }
    },

    {
      method: 'POST', path: '/api/admin/grades', roles: ADMIN,
      handler: ({ principal, body }) => {
        const result = records.setGrade(db, {
          enrollmentId: body.enrollment_id ? get(body.enrollment_id, 'enrolment id') : null,
          studentNumber: body.student_number ?? null,
          courseCode: body.course_code ?? null,
          semesterId: body.semester_id ? get(body.semester_id, 'semester id') : null,
          score: body.score,
          status: body.status ?? 'approved'
        }, principal, { now: nowIso(), reason: body.reason ?? null });
        if (!result.ok) throw new HttpError(400, result.error);

        // Wiring: a grade change moves the indicators, so the rules are re-checked at once
        // (FR10) and the new alerts are returned for the console to surface.
        const semester = records.getSemester(db, result.enrollment.semester_id);
        const created = reEvaluate(principal, result.enrollment.student_id, semester);
        return {
          status: 200,
          body: {
            ok: true, updated: result.updated,
            letter: result.band.grade_letter, gradePoint: result.band.grade_point,
            detail: result.detail, newAlerts: created.map(c => c.title)
          }
        };
      }
    },

    {
      method: 'GET', path: '/api/admin/sessions', roles: ADMIN,
      handler: ({ query }) => {
        const semesterId = query.semester_id ? get(query.semester_id, 'semester id') : null;
        const courseId = query.course_id ? get(query.course_id, 'course id') : null;
        const rows = db.prepare(`
          SELECT s.session_id, s.session_label, s.session_date, s.status,
                 c.course_code, c.course_title, c.course_id, sm.academic_year, sm.semester_name,
                 (SELECT COUNT(*) FROM attendance a WHERE a.session_id = s.session_id) AS marks_recorded,
                 (SELECT COUNT(*) FROM enrollments e WHERE e.course_id = s.course_id AND e.semester_id = s.semester_id AND e.status = 'active') AS enrolled
          FROM attendance_sessions s
          JOIN courses c ON c.course_id = s.course_id
          JOIN semesters sm ON sm.semester_id = s.semester_id
          WHERE (? IS NULL OR s.semester_id = ?) AND (? IS NULL OR s.course_id = ?)
          ORDER BY sm.sort_key DESC, c.course_code, s.session_label`).all(semesterId, semesterId, courseId, courseId);
        return { status: 200, body: { sessions: rows } };
      }
    },

    {
      method: 'POST', path: '/api/admin/sessions', roles: ADMIN,
      handler: ({ principal, body }) => {
        const result = records.createAttendanceSession(db, {
          courseId: get(body.course_id, 'course id'),
          semesterId: get(body.semester_id, 'semester id'),
          sessionLabel: body.session_label,
          sessionDate: body.session_date ?? null
        }, principal, { now: nowIso() });
        if (!result.ok) throw new HttpError(result.sessionId ? 409 : 400, result.error);
        return { status: 201, body: { ok: true, sessionId: result.sessionId } };
      }
    },

    {
      method: 'POST', path: '/api/admin/attendance', roles: ADMIN,
      handler: ({ principal, body }) => {
        const sessionId = get(body.session_id, 'session id');
        const studentId = get(body.student_id, 'student id');
        const result = records.recordAttendance(db, {
          sessionId, studentId,
          status: body.status,
          note: body.note ?? null,
          correctionReason: body.reason ?? null
        }, principal, { now: nowIso() });
        if (!result.ok) throw new HttpError(400, result.error);
        const session = db.prepare('SELECT * FROM attendance_sessions WHERE session_id = ?').get(sessionId);
        const semester = records.getSemester(db, session.semester_id);
        const created = reEvaluate(principal, studentId, semester);
        return {
          status: 200,
          body: {
            ok: true, unchanged: result.unchanged ?? false, corrected: result.corrected ?? false,
            newAlerts: created.map(c => c.title)
          }
        };
      }
    },

    {
      method: 'GET', path: '/api/admin/audit', roles: ADMIN,
      handler: ({ query }) => ({
        status: 200,
        body: {
          entries: audit.list(db, {
            limit: Number(query.limit ?? 200), offset: Number(query.offset ?? 0),
            action: query.action ?? null
          }).map(e => ({
            auditId: e.audit_id, userId: e.user_id, username: e.username, role: e.role,
            action: e.action, entityType: e.entity_type, entityId: e.entity_id,
            summary: e.summary, ip: e.ip, time: e.time
          }))
        }
      })
    },

    {
      method: 'GET', path: '/api/admin/rules', roles: ADMIN,
      handler: () => ({ status: 200, body: { rules: alerts.listRules(db) } })
    },

    {
      method: 'PUT', path: '/api/admin/rules/:id', roles: ADMIN,
      handler: ({ principal, params, body }) => {
        const before = db.prepare('SELECT * FROM alert_rules WHERE rule_id = ?').get(get(params.id, 'rule id'));
        if (!before) throw new HttpError(404, 'That alert rule does not exist.');
        const result = alerts.setRule(db, before.rule_id, {
          thresholdValue: body.threshold ?? body.threshold_value,
          active: body.active === undefined ? Boolean(before.active) : Boolean(body.active),
          description: body.description
        });
        if (!result.ok) throw new HttpError(400, result.error);
        audit.record(db, {
          actor: principal, action: 'rule.update', entityType: 'alert_rule', entityId: result.after.rule_id,
          summary: `Alert rule ${result.after.rule_type} threshold ${result.before.threshold_value} to ${result.after.threshold_value}` +
            (result.before.active !== result.after.active ? `; active ${result.before.active} to ${result.after.active}` : ''),
          now: nowIso()
        });
        // FR10 wiring: the new threshold takes effect immediately for the current period.
        const semester = records.currentSemester(db);
        let raised = [];
        if (semester) {
          const scope = records.scopedStudentIds(db, principal);
          const students = scope.all
            ? db.prepare("SELECT student_id FROM students WHERE status = 'active'").all()
            : [];
          for (const s of students) raised.push(...reEvaluate(principal, s.student_id, semester));
        }
        return { status: 200, body: { ok: true, rule: result.after, newAlerts: raised.map(r => r.title) } };
      }
    },

    {
      method: 'PUT', path: '/api/admin/grade-scale', roles: ADMIN,
      handler: ({ principal, body }) => {
        const bands = Array.isArray(body.bands) ? body.bands : null;
        if (!bands?.length) throw new HttpError(400, 'Send a bands array with letter, gradePoint, minScore and maxScore.');
        const normalised = bands.map(b => ({
          grade_letter: String(b.letter ?? b.grade_letter ?? '').trim().toUpperCase(),
          grade_point: Number(b.gradePoint ?? b.grade_point),
          min_score: Number(b.minScore ?? b.min_score),
          max_score: Number(b.maxScore ?? b.max_score)
        }));
        for (const b of normalised) {
          if (!b.grade_letter || !Number.isFinite(b.grade_point) || !Number.isFinite(b.min_score) || !Number.isFinite(b.max_score)) {
            throw new HttpError(400, 'Every band needs letter, gradePoint, minScore and maxScore.');
          }
          if (b.min_score < 0 || b.max_score > 100 || b.min_score > b.max_score) {
            throw new HttpError(400, `Band ${b.grade_letter} has an invalid score range (${b.min_score}-${b.max_score}).`);
          }
        }
        const problems = scaleIsSane(normalised);
        if (problems.length) throw new HttpError(400, problems.join(' '), problems);

        db.exec('BEGIN');
        try {
          db.prepare('DELETE FROM grade_scale_bands').run();
          const insert = db.prepare('INSERT INTO grade_scale_bands (grade_letter, grade_point, min_score, max_score, eligible) VALUES (?, ?, ?, ?, 1)');
          for (const b of normalised) insert.run(b.grade_letter, b.grade_point, b.min_score, b.max_score);
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw new HttpError(400, `Grade scale was not changed: ${err.message}`);
        }
        audit.record(db, { actor: principal, action: 'grade_scale.update', entityType: 'grade_scale', entityId: null,
          summary: `Replaced the grading scale with ${normalised.length} bands: ${normalised.map(b => `${b.grade_letter}=${b.grade_point} (${b.min_score}-${b.max_score})`).join(', ')}`,
          now: nowIso() });
        return { status: 200, body: { ok: true, bands: loadScale(db) } };
      }
    },

    {
      method: 'GET', path: '/api/admin/settings', roles: ADMIN,
      handler: () => ({ status: 200, body: { settings: settingsCatalogue(db) } })
    },

    {
      method: 'PUT', path: '/api/admin/settings/:key', roles: ADMIN,
      handler: ({ principal, params, body }) => {
        const key = String(params.key);
        const known = DEFAULT_SETTINGS[key] || db.prepare('SELECT key FROM settings WHERE key = ?').get(key);
        if (!known) throw new HttpError(404, `Unknown setting "${key}".`);
        const value = body.value;
        const current = settingsCatalogue(db).find(s => s.key === key);
        if (current?.valueType === 'number' && !Number.isFinite(Number(value))) {
          throw new HttpError(400, `"${key}" must be a number.`);
        }
        if (key === 'attendance.excused_counts_as' && !['present', 'absent', 'excluded'].includes(String(value))) {
          throw new HttpError(400, 'attendance.excused_counts_as must be present, absent or excluded.');
        }
        if (key === 'gpa.round_dp' && (Number(value) < 0 || Number(value) > 4)) {
          throw new HttpError(400, 'gpa.round_dp must be between 0 and 4.');
        }
        setSetting(db, key, value, { valueType: current?.valueType ?? 'string', actor: principal, now: nowIso() });
        audit.record(db, { actor: principal, action: 'setting.update', entityType: 'setting', entityId: key,
          summary: `Setting ${key} changed from ${current?.value ?? 'unset'} to ${value}`, now: nowIso() });
        return { status: 200, body: { ok: true, settings: settingsCatalogue(db) } };
      }
    },

    {
      method: 'POST', path: '/api/admin/alerts/evaluate', roles: ADMIN,
      handler: ({ principal, body }) => {
        const semester = body.semester_id ? getSemesterOrThrow(db, body.semester_id) : records.currentSemester(db);
        if (!semester) throw new HttpError(409, 'No academic session to evaluate.');
        const scope = records.scopedStudentIds(db, principal);
        const students = body.student_id
          ? [get(body.student_id, 'student id')]
          : db.prepare("SELECT student_id FROM students WHERE status = 'active'").all().map(r => r.student_id);
        if (!scope.all && !scope.ids.length) throw new HttpError(403, 'You have no students to evaluate.');
        const created = [];
        let alreadyOpen = 0;
        for (const studentId of students) {
          if (!scope.all && !scope.ids.includes(studentId)) continue;
          const evaluated = alerts.evaluate(db, studentId, semester, { now: nowIso(), policy: attendancePolicy(db) });
          created.push(...evaluated.created);
          alreadyOpen += evaluated.existing.length;
        }
        if (created.length) {
          audit.record(db, { actor: principal, action: 'alert.evaluate', entityType: 'semester', entityId: semester.semester_id,
            summary: `Ran the alert check for ${records.semesterLabel(semester)} and raised ${created.length} new alert(s)`, now: nowIso() });
        }
        return {
          status: 200,
          body: {
            ok: true, period: records.semesterLabel(semester), checked: students.length,
            created: created.length, alreadyOpen, alerts: created
          }
        };
      }
    },

    {
      method: 'GET', path: '/api/admin/cohort', roles: ADMIN,
      handler: ({ query }) => {
        const semester = requireSemester(query);
        const students = db.prepare("SELECT student_id FROM students WHERE status = 'active' ORDER BY full_name").all();
        const rows = reports.cohortRows(db, semester, students.map(s => s.student_id), { policy: attendancePolicy(db) });
        return { status: 200, body: { period: records.semesterLabel(semester), rows, generatedAt: nowIso() } };
      }
    },

    {
      method: 'GET', path: '/api/admin/reports/cohort.csv', roles: ADMIN,
      handler: ({ principal, query }) => {
        const semester = requireSemester(query);
        const students = db.prepare("SELECT student_id FROM students WHERE status = 'active' ORDER BY full_name").all();
        const csv = reports.cohortCsv(db, semester, students.map(s => s.student_id), {
          generatedAt: nowIso(), requestedBy: `${principal.username} (${principal.role})`
        });
        return {
          status: 200, raw: csv, contentType: 'text/csv; charset=utf-8',
          headers: { 'Content-Disposition': `attachment; filename="cohort_${semester.academic_year.replace(/[^\w.-]/g, '')}_${semester.semester_name}.csv"` }
        };
      }
    },

    // ---------------------------------------------------------- upload/import
    {
      method: 'GET', path: '/api/admin/import/kinds', roles: ADMIN,
      handler: () => ({ status: 200, body: { kinds: importer.importKinds() } })
    },

    {
      method: 'GET', path: '/api/admin/import/template/:kind', roles: ADMIN,
      handler: ({ params }) => {
        const csv = importer.templateCsv(params.kind);
        if (!csv) throw new HttpError(404, 'No template for that import kind.');
        return {
          status: 200, raw: csv, contentType: 'text/csv; charset=utf-8',
          headers: { 'Content-Disposition': `attachment; filename="template_${params.kind}.csv"` }
        };
      }
    },

    /**
     * Preview-then-commit, part 1. Validates a whole upload and reports every row problem
     * without writing anything, so FR13's "corrected using an authorised process" has a
     * review step in front of the write.
     */
    {
      method: 'POST', path: '/api/admin/import/:kind/preview', roles: ADMIN, body: 'csv', maxBytes: MAX_UPLOAD_BYTES,
      handler: ({ principal, params, text }) => {
        const report = importer.preview(db, params.kind, text);
        // 415: the bytes are a binary workbook, so no row of it can be read as text at all.
        if (!report.ok) throw new HttpError(report.binary ? 415 : 400, report.error, report);
        report.checksum = checksum(text);
        report.bytes = Buffer.byteLength(text);
        report.uploadedAt = nowIso();
        audit.record(db, { actor: principal, action: 'import.preview', entityType: 'upload', entityId: params.kind,
          summary: `Previewed ${report.totals.dataRows} row(s) of ${params.kind}: ${report.totals.validRows} valid, ${report.totals.rejectedRows} rejected`,
          now: nowIso() });
        return { status: 200, body: report };
      }
    },

    /**
     * Preview-then-commit, part 2. Re-validates and writes in one transaction. The checksum
     * from the preview is required when supplied, so the console cannot commit a file that is
     * not the one an administrator actually reviewed.
     */
    {
      method: 'POST', path: '/api/admin/import/:kind/commit', roles: ADMIN, body: 'csv', maxBytes: MAX_UPLOAD_BYTES,
      handler: ({ principal, params, text, query }) => {
        const expected = query.checksum ?? null;
        const actual = checksum(text);
        if (expected && expected !== actual) {
          throw new HttpError(409, 'The file no longer matches the preview, so nothing was imported. Preview it again.');
        }
        const mode = query.mode === 'skip_errors' ? 'skip_errors' : 'strict';
        const result = importer.commit(db, params.kind, text, principal, { mode, now: nowIso() });
        if (!result.ok) {
          if (result.code === 'validation_failed') throw new HttpError(422, result.error, { totals: result.totals, issues: result.issues });
          throw new HttpError(result.binary ? 415 : 400, result.error);
        }
        return { status: 200, body: { ...result, checksum: actual } };
      }
    }
  ];
}

// ------------------------------------------------------------------ helpers

function capabilitiesFor(role) {
  const common = { canViewOwnDashboard: true, canExportOwn: role === 'student' };
  if (role === 'student') return { ...common, canEnterGrades: false, canRecordAttendance: false, canEditRules: false, canViewAudit: false, canUpload: false, studentsVisible: 'own' };
  if (role === 'lecturer') return { ...common, canEnterGrades: false, canRecordAttendance: false, canEditRules: false, canViewAudit: false, canUpload: false, canReviewAlerts: true, studentsVisible: 'assigned' };
  return { ...common, canEnterGrades: true, canRecordAttendance: true, canEditRules: true, canViewAudit: true, canUpload: true, canReviewAlerts: true, studentsVisible: 'all' };
}

function publicStudent(s) {
  return {
    studentId: s.student_id, studentNumber: s.student_number, fullName: s.full_name,
    department: s.department, programme: s.programme, level: s.level, status: s.status,
    username: s.username ?? null
  };
}

function getSemesterOrThrow(db, id) {
  const semester = records.getSemester(db, Number(id));
  if (!semester) throw new HttpError(404, 'That academic session does not exist.');
  return semester;
}

// --- brute-force guard for the login endpoint (4.3.1) -----------------------
const attempts = new Map();
const WINDOW_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 8;

function guardBruteForce(ip, username) {
  const key = `${ip}|${username}`;
  const entry = attempts.get(key);
  if (entry && entry.blockedUntil && entry.blockedUntil > Date.now()) {
    const seconds = Math.ceil((entry.blockedUntil - Date.now()) / 1000);
    throw new HttpError(429, `Too many failed attempts. Try again in ${seconds} second(s).`);
  }
}

function noteFailure(ip, username) {
  const key = `${ip}|${username}`;
  const entry = attempts.get(key) ?? { count: 0, first: Date.now() };
  entry.count++;
  entry.last = Date.now();
  if (entry.count >= MAX_ATTEMPTS) {
    entry.blockedUntil = Date.now() + WINDOW_MS;
    entry.count = 0;
  }
  attempts.set(key, entry);
  if (attempts.size > 5000) {
    for (const [k, v] of attempts) {
      if ((v.last ?? v.first) < Date.now() - WINDOW_MS) attempts.delete(k);
    }
  }
}

function clearFailures(ip, username) {
  attempts.delete(`${ip}|${username}`);
}
