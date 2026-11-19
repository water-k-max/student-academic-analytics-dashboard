import { semesterGpa, loadScale, round } from './grading.js';
import { semesterAttendance } from './attendance.js';
import { getSetting } from './settings.js';

/**
 * 3.11.4 / 4.3.5 alert service.
 *
 * Boundary rule (documented, and what TC10 checks): a "minimum" rule fires when the measured
 * value is strictly below its threshold, so a student sitting exactly on the threshold does
 * not alert. A "drop" rule fires when the fall is greater than or equal to its threshold.
 *
 * Duplicate rule (TC11): one active alert per student, rule, period and course. Re-running
 * the check therefore adds nothing; the database partial unique index enforces it as well as
 * this code does, so the guard survives a future caller that forgets to check.
 */

export const RULE_TYPES = ['min_gpa', 'min_attendance', 'gpa_drop'];

export function listRules(db) {
  return db.prepare(`
    SELECT rule_id, rule_type, threshold_value, active, description,
           (active = 1) AS isActive
    FROM alert_rules ORDER BY rule_id`).all();
}

export function activeRules(db) {
  return db.prepare(
    'SELECT rule_id, rule_type, threshold_value, description FROM alert_rules WHERE active = 1 ORDER BY rule_id'
  ).all();
}

export function setRule(db, ruleId, { thresholdValue, active, description }) {
  const before = db.prepare('SELECT * FROM alert_rules WHERE rule_id = ?').get(ruleId);
  if (!before) return { ok: false, error: 'Rule not found.' };
  const value = thresholdValue == null ? before.threshold_value : Number(thresholdValue);
  if (!Number.isFinite(value) || value < 0) return { ok: false, error: 'Threshold must be a number of 0 or more.' };
  if (before.rule_type === 'min_gpa' && value > Number(getSetting(db, 'gpa.scale_max') ?? 5)) {
    return { ok: false, error: `A minimum GPA threshold cannot exceed the scale maximum of ${getSetting(db, 'gpa.scale_max')}.` };
  }
  if (before.rule_type === 'min_attendance' && value > 100) {
    return { ok: false, error: 'An attendance threshold is a percentage and cannot exceed 100.' };
  }
  db.prepare('UPDATE alert_rules SET threshold_value = ?, active = ?, description = COALESCE(?, description) WHERE rule_id = ?')
    .run(value, active == null ? before.active : (active ? 1 : 0), description ?? null, ruleId);
  return { ok: true, before, after: db.prepare('SELECT * FROM alert_rules WHERE rule_id = ?').get(ruleId) };
}

/**
 * Measures every configured rule against one student in one semester and returns the
 * conditions that are met - whether or not an alert row already exists.
 */
export function conditionsFor(db, studentId, semester, options = {}) {
  const scale = options.scale ?? loadScale(db);
  const roundDp = options.roundDp ?? getSetting(db, 'gpa.round_dp') ?? 2;
  const period = `${semester.academic_year} ${semester.semester_name}`;
  const found = [];

  const gpaResult = semesterGpa(db, studentId, semester, { scale, roundDp });
  const attendance = semesterAttendance(db, studentId, semester.semester_id, { policy: options.policy });

  for (const rule of options.rules ?? activeRules(db)) {
    if (rule.rule_type === 'min_gpa' && gpaResult.available) {
      if (gpaResult.gpa < rule.threshold_value) {
        found.push({
          ruleId: rule.rule_id, period, metricValue: gpaResult.gpa,
          threshold: rule.threshold_value, severity: 'critical',
          title: 'GPA below the support threshold',
          message: `GPA ${fmt(gpaResult.gpa)} is below the ${fmt(rule.threshold_value)} threshold for ${period}.`,
          suggestedStep: 'Meet your academic adviser to review the credit load and support options.'
        });
      }
    }

    if (rule.rule_type === 'min_attendance') {
      for (const course of attendance.perCourse) {
        if (course.eligible > 0 && course.percent !== null && course.percent < rule.threshold_value) {
          const attended = `${course.attended} of ${course.eligible} eligible sessions`;
          found.push({
            ruleId: rule.rule_id, period, courseId: course.courseId,
            metricValue: course.percent, threshold: rule.threshold_value, severity: 'watch',
            title: `Low attendance in ${course.courseCode}`,
            message: `${course.courseCode} ${course.courseTitle}: ${attended} attended (${course.percent}% against the ${rule.threshold_value}% threshold) in ${period}.`,
            suggestedStep: 'Confirm the absence record for this course and contact the lecturer.'
          });
        }
      }
    }

    if (rule.rule_type === 'gpa_drop') {
      const previous = previousSemester(db, semester);
      if (previous) {
        const prior = semesterGpa(db, studentId, previous, { scale, roundDp });
        if (prior.available && gpaResult.available) {
          const drop = round(prior.gpa - gpaResult.gpa, roundDp);
          if (drop >= rule.threshold_value) {
            found.push({
              ruleId: rule.rule_id, period, metricValue: gpaResult.gpa,
              threshold: rule.threshold_value, severity: 'watch',
              title: 'Sharp GPA decline',
              message: `GPA fell from ${fmt(prior.gpa)} (${previousLabel(previous)}) to ${fmt(gpaResult.gpa)} (${period}) - a drop of ${fmt(drop)} against the ${fmt(rule.threshold_value)} threshold.`,
              suggestedStep: 'Book an advising session before the registration window closes.'
            });
          }
        }
      }
    }
  }
  return { found, gpa: gpaResult, attendance, period };
}

export function previousSemester(db, semester) {
  return db.prepare('SELECT * FROM semesters WHERE sort_key < ? ORDER BY sort_key DESC LIMIT 1')
    .get(semester.sort_key) ?? null;
}

function previousLabel(s) { return `${s.academic_year} ${s.semester_name}`; }
function fmt(v) { return v == null ? 'n/a' : Number(v).toFixed(2); }

/**
 * Persists the met conditions as alerts, skipping any that already has an active alert for
 * the same student, rule, period and course (3.11.4). Returns what was created and what was
 * already there, so a repeated run can be reported honestly (TC11).
 */
export function evaluate(db, studentId, semester, options = {}) {
  const student = db.prepare('SELECT student_id, full_name, student_number FROM students WHERE student_id = ?').get(studentId);
  if (!student) return { created: [], existing: [], student: null };
  const { found } = conditionsFor(db, studentId, semester, options);
  const now = options.now ?? new Date().toISOString();
  const created = [];
  const existing = [];

  for (const condition of found) {
    const result = db.prepare(`
      INSERT OR IGNORE INTO alerts
        (student_id, rule_id, course_id, period, metric_value, threshold_snapshot, message, severity, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`)
      .run(studentId, condition.ruleId, condition.courseId ?? null, condition.period,
        condition.metricValue, condition.threshold,
        alertText(condition), condition.severity, now);
    if (result.changes > 0) {
      created.push({ alertId: Number(result.lastInsertRowid), ...condition });
    } else {
      const open = db.prepare(`SELECT alert_id, status FROM alerts
        WHERE student_id = ? AND rule_id = ? AND period = ?
          AND IFNULL(course_id, 0) = IFNULL(?, 0) AND status = 'active'
        ORDER BY alert_id LIMIT 1`).get(studentId, condition.ruleId, condition.period, condition.courseId ?? null);
      existing.push({ alertId: open?.alert_id ?? null, ...condition });
    }
  }
  return { created, existing, student, period: `${semester.academic_year} ${semester.semester_name}` };
}

/** Keeps the stored message self-contained: rule, value, threshold and period (3.11.4). */
function alertText(condition) {
  const step = condition.suggestedStep ? ` Suggested next step: ${condition.suggestedStep}` : '';
  return `${condition.message}${step}`;
}

export function listForStudent(db, studentId, { status = null } = {}) {
  const rows = db.prepare(`
    SELECT a.alert_id, a.student_id, a.rule_id, a.course_id, a.period, a.metric_value,
           a.threshold_snapshot, a.message, a.severity, a.status, a.created_at,
           a.reviewed_by, a.reviewed_at,
           r.rule_type, r.threshold_value AS current_threshold, r.description AS rule_description,
           c.course_code
    FROM alerts a
    JOIN alert_rules r ON r.rule_id = a.rule_id
    LEFT JOIN courses c ON c.course_id = a.course_id
    WHERE a.student_id = ? ${status ? 'AND a.status = ?' : ''}
    ORDER BY CASE a.severity WHEN 'critical' THEN 0 ELSE 1 END, a.alert_id DESC`)
    .all(studentId, ...(status ? [status] : []));

  return rows.map(row => ({
    alertId: row.alert_id,
    ruleId: row.rule_id,
    ruleType: row.rule_type,
    courseId: row.course_id,
    courseCode: row.course_code,
    period: row.period,
    metricValue: row.metric_value,
    thresholdRaisedAs: row.threshold_snapshot,
    thresholdNow: row.current_threshold,
    message: row.message,
    severity: row.severity,
    status: row.status,
    createdAt: row.created_at,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    // Honest note for the console: the threshold may have moved since the alert was raised.
    thresholdChanged: row.threshold_snapshot !== row.current_threshold,
    conditionStillMet: stillBreached(db, row)
  }));
}

/**
 * Whether the rule is breached at today's threshold. A minimum rule stores the measured value
 * in the same units as its threshold, so the row answers it directly. A drop rule stores the
 * GPA that fell, not the size of the fall, so the drop has to be re-measured - comparing the
 * two would ask whether a GPA is below a drop threshold. null means "cannot be re-measured",
 * which the console renders as no statement rather than a reassuring one.
 */
function stillBreached(db, row) {
  if (row.rule_type !== 'gpa_drop') return row.metric_value < row.current_threshold;
  const semester = semesterForPeriod(db, row.period);
  const previous = semester ? previousSemester(db, semester) : null;
  if (!previous) return null;
  const scale = loadScale(db);
  const roundDp = getSetting(db, 'gpa.round_dp') ?? 2;
  const now = semesterGpa(db, row.student_id, semester, { scale, roundDp });
  const before = semesterGpa(db, row.student_id, previous, { scale, roundDp });
  if (!now.available || !before.available) return null;
  return round(before.gpa - now.gpa, roundDp) >= row.current_threshold;
}

function semesterForPeriod(db, period) {
  const cut = String(period ?? '').lastIndexOf(' ');
  if (cut < 0) return null;
  return db.prepare('SELECT * FROM semesters WHERE academic_year = ? AND semester_name = ?')
    .get(String(period).slice(0, cut), String(period).slice(cut + 1)) ?? null;
}

export function countsForStudents(db, studentIds) {
  if (!studentIds.length) return new Map();
  const rows = db.prepare(`
    SELECT student_id,
           SUM(status = 'active') AS open_alerts,
           SUM(status = 'active' AND severity = 'critical') AS critical_alerts,
           SUM(status = 'reviewed') AS reviewed_alerts
    FROM alerts WHERE student_id IN (${studentIds.map(() => '?').join(',')})
    GROUP BY student_id`).all(...studentIds);
  return new Map(rows.map(r => [r.student_id, {
    open: r.open_alerts ?? 0, critical: r.critical_alerts ?? 0, reviewed: r.reviewed_alerts ?? 0
  }]));
}

/** 3.8.2 / 4.3.5 - an authorised user records that they checked the record behind the alert. */
export function transition(db, alertId, nextStatus, actor, now = new Date().toISOString()) {
  const alert = db.prepare(`
    SELECT a.alert_id, a.status, a.period, a.student_id, s.full_name, s.student_number
    FROM alerts a JOIN students s ON s.student_id = a.student_id WHERE a.alert_id = ?`).get(alertId);
  if (!alert) return { ok: false, error: 'Alert not found.' };
  if (alert.status === nextStatus) return { ok: true, unchanged: true, alert };
  db.prepare('UPDATE alerts SET status = ?, reviewed_by = ?, reviewed_at = ? WHERE alert_id = ?')
    .run(nextStatus, actor?.userId ?? null, nextStatus === 'active' ? null : now, alertId);
  return { ok: true, alert, previous: alert.status };
}
