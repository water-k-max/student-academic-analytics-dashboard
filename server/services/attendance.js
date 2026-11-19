import { getSetting } from './settings.js';

/**
 * 3.11.2 attendance percentage, with the denominator the document asks to be defined made
 * explicit and reported:
 *
 *   eligible sessions = scheduled sessions of the courses the student is actively enrolled
 *   in for the period. Cancelled sessions are removed. A session with no record still counts
 *   in the denominator and is reported separately as "not recorded", because the document
 *   defines the denominator as the sessions in the period, not the sessions marked.
 *   Excused absences follow the configurable attendance.excused_counts_as setting.
 */

export function attendancePolicy(db) {
  return {
    excusedCountsAs: getSetting(db, 'attendance.excused_counts_as') ?? 'excluded',
    cancelledSessionsExcluded: true,
    unmarkedCountsAsMissed: true
  };
}

function bucketFor(status, excusedCountsAs) {
  switch (status) {
    case 'present': return 'attended';
    case 'absent': return 'missed';
    case 'cancelled': return 'excluded';
    case 'excused': return excusedCountsAs === 'present' ? 'attended'
      : excusedCountsAs === 'absent' ? 'missed' : 'excluded';
    default: return 'notRecorded';
  }
}

/** One student, one semester. Optionally narrowed to a single course. */
export function semesterAttendance(db, studentId, semesterId, options = {}) {
  const policy = options.policy ?? attendancePolicy(db);
  const courseId = options.courseId ?? null;

  const sessions = db.prepare(`
    SELECT s.session_id, s.session_label, s.session_date, s.status AS session_status,
           c.course_id, c.course_code, c.course_title
    FROM attendance_sessions s
    JOIN courses c ON c.course_id = s.course_id
    JOIN enrollments e ON e.course_id = s.course_id AND e.semester_id = s.semester_id
    WHERE e.student_id = ? AND s.semester_id = ? AND e.status = 'active'
      AND (? IS NULL OR s.course_id = ?)
    ORDER BY c.course_code, s.session_label, s.session_id`).all(studentId, semesterId, courseId, courseId);

  const ids = sessions.map(s => s.session_id);
  const records = ids.length
    ? db.prepare(`SELECT session_id, status, note FROM attendance
                  WHERE student_id = ? AND session_id IN (${ids.map(() => '?').join(',')})`)
      .all(studentId, ...ids)
    : [];
  const bySession = new Map(records.map(r => [r.session_id, r]));

  const tally = { attended: 0, missed: 0, excluded: 0, notRecorded: 0 };
  const perCourse = new Map();
  const absences = [];

  for (const session of sessions) {
    const course = perCourse.get(session.course_id) ?? {
      courseId: session.course_id, courseCode: session.course_code, courseTitle: session.course_title,
      attended: 0, missed: 0, excluded: 0, notRecorded: 0, eligible: 0
    };
    const record = bySession.get(session.session_id);
    let bucket;
    if (session.session_status === 'cancelled') {
      bucket = 'excluded';                       // whole session called off
    } else if (record) {
      bucket = bucketFor(record.status, policy.excusedCountsAs);
    } else {
      bucket = 'notRecorded';
    }
    tally[bucket]++;
    course[bucket]++;
    if (bucket !== 'excluded') course.eligible++;
    if ((bucket === 'missed' || bucket === 'notRecorded') && record?.status === 'absent') {
      absences.push({ sessionId: session.session_id, courseCode: session.course_code,
        label: session.session_label, date: session.session_date, note: record.note ?? null });
    }
    perCourse.set(session.course_id, course);
  }

  const eligible = tally.attended + tally.missed + tally.notRecorded;
  const available = eligible > 0;
  const percent = available ? (tally.attended / eligible) * 100 : null;

  return {
    available,
    reason: available ? null : (sessions.length === 0 ? 'no_sessions' : 'no_eligible_sessions'),
    percent: available ? Math.round(percent * 10) / 10 : null,
    attended: tally.attended,
    eligible,
    missed: tally.missed,
    notRecorded: tally.notRecorded,
    excluded: tally.excluded,
    policy,
    dateRange: { from: sessions[0]?.session_date ?? null, to: sessions.at(-1)?.session_date ?? null },
    perCourse: [...perCourse.values()].map(c => ({
      ...c,
      percent: c.eligible > 0 ? Math.round((c.attended / c.eligible) * 1000) / 10 : null
    })),
    absences
  };
}

/** TC06 must hold on an explicit set: 8 attended of 10 eligible is 80%. */
export function percentFromCounts(attended, eligible) {
  if (!Number.isFinite(attended) || !Number.isFinite(eligible) || eligible <= 0) return null;
  return Math.round((attended / eligible) * 1000) / 10;
}
