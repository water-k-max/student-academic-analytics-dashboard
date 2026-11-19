import { parseCsv, normaliseHeader, toCsv } from './csv.js';
import * as records from './records.js';
import { hashPassword } from '../auth.js';
import { classify, loadScale } from './grading.js';
import * as audit from './audit.js';
import { evaluate as evaluateAlerts } from './alerts.js';

/**
 * Upload of student names and academic records (FR3, FR5, FR7, FR13).
 *
 * analyse() is the single parser/validator. The preview endpoint returns its report and the
 * commit endpoint re-runs it and writes what it returned, so the preview cannot promise rows
 * the commit would not produce.
 */

const SEMESTER_NAMES = { first: 'First', second: 'Second', '1st': 'First', '2nd': 'Second' };
const STUDENT_STATUSES = ['active', 'inactive', 'graduated'];
const ATTENDANCE_STATUSES = ['present', 'absent', 'excused', 'cancelled'];
const GRADE_STATUSES = ['draft', 'approved', 'rescinded'];

export const IMPORT_KINDS = {
  students: {
    label: 'Student names and profiles',
    description: 'Creates or updates the student register. Optionally creates the sign-in account in the same pass.',
    columns: [
      { key: 'student_number', aliases: ['student_number', 'matric_no', 'matriculation_number', 'reg_no', 'id_number'], required: true },
      { key: 'full_name', aliases: ['full_name', 'name', 'student_name'], required: true },
      { key: 'department', aliases: ['department', 'dept', 'faculty'], required: true },
      { key: 'programme', aliases: ['programme', 'program', 'course_of_study'], required: true },
      { key: 'level', aliases: ['level', 'year', 'year_of_study'], required: true },
      { key: 'status', aliases: ['status', 'student_status'] },
      { key: 'adviser_username', aliases: ['adviser_username', 'advisor_username', 'adviser'] },
      { key: 'username', aliases: ['username', 'login', 'account_username'] },
      { key: 'password', aliases: ['password', 'temp_password', 'initial_password'] }
    ],
    dedupe: r => `student:${r.student_number.toLowerCase()}`,
    sensitive: true
  },
  courses: {
    label: 'Courses and credit units',
    description: 'Creates or updates the course catalogue (FR4).',
    columns: [
      { key: 'course_code', aliases: ['course_code', 'code', 'unit_code'], required: true },
      { key: 'course_title', aliases: ['course_title', 'title', 'course_name'], required: true },
      { key: 'credit_units', aliases: ['credit_units', 'units', 'credit_unit', 'cu'], required: true },
      { key: 'department', aliases: ['department', 'dept'] }
    ],
    dedupe: r => `course:${r.course_code.toLowerCase()}`
  },
  semesters: {
    label: 'Academic sessions',
    description: 'Creates the semester rows that the periods are built from (FR4).',
    columns: [
      { key: 'academic_year', aliases: ['academic_year', 'session', 'year'], required: true },
      { key: 'semester_name', aliases: ['semester_name', 'semester', 'term'], required: true },
      { key: 'date_started', aliases: ['date_started', 'start_date', 'date_start'] },
      { key: 'date_ended', aliases: ['date_ended', 'end_date', 'date_end'] },
      { key: 'status', aliases: ['status', 'semester_status'] }
    ],
    dedupe: r => `semester:${r.academic_year}|${r.semester_name}`
  },
  enrollments: {
    label: 'Course enrolments',
    description: 'Links a student to a course in a semester. Grades and attendance need these first.',
    columns: [
      { key: 'student_number', aliases: ['student_number', 'matric_no', 'reg_no'], required: true },
      { key: 'course_code', aliases: ['course_code', 'code', 'unit_code'], required: true },
      { key: 'academic_year', aliases: ['academic_year', 'session', 'year'], required: true },
      { key: 'semester_name', aliases: ['semester_name', 'semester', 'term'], required: true },
      { key: 'status', aliases: ['status', 'enrollment_status'] }
    ],
    dedupe: r => `enroll:${r.student_number.toLowerCase()}|${r.course_code.toLowerCase()}|${r.academic_year}|${r.semester_name}`
  },
  grades: {
    label: 'Course grades',
    description: 'Enters or imports grades (FR5). Scores outside 0-100 are rejected here and by a database constraint.',
    columns: [
      { key: 'student_number', aliases: ['student_number', 'matric_no', 'reg_no'], required: true },
      { key: 'course_code', aliases: ['course_code', 'code', 'unit_code'], required: true },
      { key: 'academic_year', aliases: ['academic_year', 'session', 'year'], required: true },
      { key: 'semester_name', aliases: ['semester_name', 'semester', 'term'], required: true },
      { key: 'score', aliases: ['score', 'mark', 'total_score', 'final_score'], required: true },
      { key: 'status', aliases: ['status', 'grade_status'] }
    ],
    dedupe: r => `grade:${r.student_number.toLowerCase()}|${r.course_code.toLowerCase()}|${r.academic_year}|${r.semester_name}`
  },
  attendance_summary: {
    label: 'Attendance totals',
    description: 'One row per student and course with attended/expected counts. Expanded into real session rows so percentages stay derived (3.11.2).',
    columns: [
      { key: 'student_number', aliases: ['student_number', 'matric_no', 'reg_no'], required: true },
      { key: 'course_code', aliases: ['course_code', 'code', 'unit_code'], required: true },
      { key: 'academic_year', aliases: ['academic_year', 'session', 'year'], required: true },
      { key: 'semester_name', aliases: ['semester_name', 'semester', 'term'], required: true },
      { key: 'sessions_expected', aliases: ['sessions_expected', 'total_sessions', 'sessions_held', 'recorded_sessions'], required: true },
      { key: 'sessions_attended', aliases: ['sessions_attended', 'attended', 'sessions_present'], required: true },
      { key: 'sessions_excused', aliases: ['sessions_excused', 'excused'] },
      { key: 'session_prefix', aliases: ['session_prefix', 'label_prefix'] }
    ],
    dedupe: r => `att:${r.student_number.toLowerCase()}|${r.course_code.toLowerCase()}|${r.academic_year}|${r.semester_name}`
  },
  attendance_marks: {
    label: 'Attendance, session by session',
    description: 'One row per student per session, for when you have the real register.',
    columns: [
      { key: 'student_number', aliases: ['student_number', 'matric_no', 'reg_no'], required: true },
      { key: 'course_code', aliases: ['course_code', 'code', 'unit_code'], required: true },
      { key: 'academic_year', aliases: ['academic_year', 'session', 'year'], required: true },
      { key: 'semester_name', aliases: ['semester_name', 'semester', 'term'], required: true },
      { key: 'session_label', aliases: ['session_label', 'week', 'lecture'], required: true },
      { key: 'status', aliases: ['status', 'attendance_status'], required: true },
      { key: 'session_date', aliases: ['session_date', 'date'] },
      { key: 'note', aliases: ['note', 'comment'] }
    ],
    dedupe: r => `attmark:${r.student_number.toLowerCase()}|${r.course_code.toLowerCase()}|${r.academic_year}|${r.semester_name}|${r.session_label.toLowerCase()}`
  }
};

export function importKinds() {
  return Object.entries(IMPORT_KINDS).map(([key, spec]) => ({
    key,
    label: spec.label,
    description: spec.description,
    columns: spec.columns.map(c => ({ key: c.key, required: Boolean(c.required), accepts: c.aliases }))
  }));
}

/**
 * One worked example per kind, using rows that already exist in the demonstration database so
 * "Download template" and "Preview" round-trip without editing. The status column means a
 * different thing in every kind - a student is active, a grade is approved, a session mark is
 * present - so the examples are written per kind instead of from one shared value list.
 */
const TEMPLATE_EXAMPLES = {
  students: [
    { student_number: 'CSC/25/0101', full_name: 'Bola Adeleke', department: 'Computer Science', programme: 'BSc Computer Science', level: 100, status: 'active', adviser_username: 'lecturer1', username: 'bola.adeleke', password: 'ChangeMe123' },
    { student_number: 'CSC/25/0102', full_name: 'Chidi Ekwueme', department: 'Computer Science', programme: 'BSc Computer Science', level: 100, status: 'active', adviser_username: 'lecturer1', username: 'chidi.ekwueme', password: 'ChangeMe123' }
  ],
  courses: [
    { course_code: 'CSC202', course_title: 'Algorithms', credit_units: 3, department: 'Computer Science' },
    { course_code: 'STA202', course_title: 'Inference', credit_units: 3, department: 'Computer Science' }
  ],
  semesters: [
    { academic_year: '2024/25', semester_name: 'First', date_started: '2024-09-15', date_ended: '2025-04-30', status: 'closed' },
    { academic_year: '2024/25', semester_name: 'Second', date_started: '2025-05-06', date_ended: '2025-09-27', status: 'current' }
  ],
  enrollments: [
    { student_number: 'CSC/21/0412', course_code: 'CSC202', academic_year: '2024/25', semester_name: 'Second', status: 'active' },
    { student_number: 'CSC/21/0388', course_code: 'CSC202', academic_year: '2024/25', semester_name: 'Second', status: 'active' }
  ],
  grades: [
    { student_number: 'CSC/21/0412', course_code: 'CSC202', academic_year: '2024/25', semester_name: 'Second', score: 52, status: 'approved' },
    { student_number: 'CSC/21/0388', course_code: 'CSC202', academic_year: '2024/25', semester_name: 'Second', score: 78, status: 'approved' }
  ],
  attendance_summary: [
    { student_number: 'CSC/21/0412', course_code: 'CSC202', academic_year: '2024/25', semester_name: 'Second', sessions_expected: 12, sessions_attended: 8, sessions_excused: 0, session_prefix: 'Session' },
    { student_number: 'CSC/21/0388', course_code: 'CSC202', academic_year: '2024/25', semester_name: 'Second', sessions_expected: 12, sessions_attended: 12, sessions_excused: 0, session_prefix: 'Session' }
  ],
  attendance_marks: [
    { student_number: 'CSC/21/0412', course_code: 'CSC202', academic_year: '2024/25', semester_name: 'Second', session_label: 'Session 1', status: 'present', session_date: '2025-05-06', note: '' },
    { student_number: 'CSC/21/0412', course_code: 'CSC202', academic_year: '2024/25', semester_name: 'Second', session_label: 'Session 2', status: 'absent', session_date: '2025-05-13', note: 'No reason given' }
  ]
};

export function templateCsv(kind) {
  const spec = IMPORT_KINDS[kind];
  if (!spec) return null;
  const rows = TEMPLATE_EXAMPLES[kind] ?? [{}, {}];
  const columns = spec.columns.map(c => ({ header: c.key, get: row => row[c.key] ?? '' }));
  return toCsv(rows, columns);
}

/**
 * Excel saves .xlsx as a zip container ("PK…"), old workbooks as an OLE compound file. Both
 * arrive here as already-decoded text, so the zip magic survives byte-for-byte while the OLE
 * magic is mangled into replacement characters. A real CSV never contains either, so sniffing
 * before parseCsv() turns a silent mangle into one instruction the user can act on.
 */
function sniffBinary(text) {
  const head = text.slice(0, 8);
  if (head.startsWith('PK\x03\x04') || head.startsWith('PK\x05\x06') || head.startsWith('PK\x07\x08')) return 'zip';
  if (head.startsWith('\xD0\xCF\x11\xE0')) return 'ole';
  const sample = text.slice(0, 512);
  if (sample.includes('\u0000')) return 'nul';
  if ([...sample].filter(ch => ch === '\uFFFD').length >= 2) return 'replacement';
  return null;
}

/** The one parser. Never writes. */
function analyse(db, kind, text) {
  const spec = IMPORT_KINDS[kind];
  if (!spec) {
    return { ok: false, error: `Unknown import kind '${kind}'. Expected one of: ${Object.keys(IMPORT_KINDS).join(', ')}.` };
  }
  const binary = sniffBinary(text);
  if (binary) {
    return { ok: false, binary: true, error:
      'This file looks like an Excel workbook, not a CSV. In Excel choose File > Save As > '
      + '"CSV (Comma delimited) (*.csv)" and upload the .csv file it creates.' };
  }
  const { headers, rows, lineErrors } = parseCsv(text);
  if (!headers.length) {
    return { ok: false, error: 'The file has no header row, so no column can be matched.' };
  }

  const indexes = new Map();
  const headerProblems = [];
  for (const column of spec.columns) {
    const found = column.aliases.map(a => headers.indexOf(normaliseHeader(a))).find(i => i !== -1);
    if (found !== undefined && found !== -1) indexes.set(column.key, found);
    else if (column.required) {
      headerProblems.push({ rowNumber: 1, column: column.key, order: 'header',
        message: `Required column "${column.key}" is missing.`,
        fix: `Add a "${column.key}" header, or one of: ${column.aliases.join(', ')}.` });
    }
    const unknown = headers.filter(h => h && !spec.columns.some(c => c.aliases.map(a => normaliseHeader(a)).includes(h)));
    if (unknown.length && !headerProblems.some(p => p.order === 'unknown')) {
      headerProblems.push({ rowNumber: 1, column: null, order: 'unknown',
        message: `Ignored column(s): ${unknown.join(', ')}.`,
        fix: 'Extra columns are skipped, not an error. Rename them if they should be imported.' });
    }
  }

  const value = (values, key) => {
    const i = indexes.get(key);
    return i === undefined || values[i] === undefined ? '' : String(values[i]).trim();
  };

  const scale = loadScale(db);
  const parsed = [];
  const seen = new Map();

  for (const row of rows) {
    const issues = [];
    const v = key => value(row.values, key);
    const rawValue = v;
    const fail = (column, message, fix) => issues.push({ rowNumber: row.rowNumber, column, message, fix: fix ?? null });

    const record = {
      rowNumber: row.rowNumber,
      student_number: v('student_number'),
      full_name: v('full_name'),
      department: v('department'),
      programme: v('programme'),
      adviser_username: v('adviser_username'),
      username: v('username'),
      password: v('password'),
      course_code: v('course_code').toUpperCase(),
      course_title: v('course_title'),
      academic_year: v('academic_year'),
      semester_name_raw: v('semester_name'),
      session_label: v('session_label'),
      session_date: v('session_date'),
      note: v('note'),
      status_raw: v('status'),
      status: v('status').toLowerCase()
    };
    record.semester_name = SEMESTER_NAMES[record.semester_name_raw.toLowerCase()] ?? null;

    const need = key => {
      const col = spec.columns.find(c => c.key === key);
      if (!col?.required) return true;
      if (rawValue(key) === '') {
        fail(key, `${key} is required.`, `Supply ${key}.`);
        return false;
      }
      return true;
    };

    /** Reads a numeric column once, reports it once, and returns null when it is unusable. */
    function numberField(key, { integer = false, min = 0, max = null, hint = null } = {}) {
      const raw = rawValue(key);
      if (raw === '') return null;
      const value = Number(raw);
      if (!Number.isFinite(value)) {
        fail(key, `${key} "${raw}" is not a number.`, hint ?? 'Use a plain number with no punctuation.');
        return null;
      }
      if (integer && !Number.isInteger(value)) {
        fail(key, `${key} "${raw}" is not a whole number of sessions.`, hint ?? 'Use a count, e.g. 12.');
        return null;
      }
      if (value < min || (max !== null && value > max)) {
        fail(key, `${key} ${value} is outside the allowed range${max !== null ? ` of ${min} to ${max}` : ` of ${min} or more`}.`, hint);
        return null;
      }
      return value;
    }

    switch (kind) {
      case 'students': {
        need('student_number'); need('full_name'); need('department'); need('programme'); need('level');
        record.level = numberField('level', { integer: true, min: 100, max: 700, hint: 'Use 100, 200, 300, 400, 500 or 600.' });
        if (record.status && !STUDENT_STATUSES.includes(record.status)) fail('status', `Unknown status "${record.status_raw}".`, `Use ${STUDENT_STATUSES.join(', ')}.`);
        if (record.adviser_username) {
          const adviser = db.prepare('SELECT user_id, role, full_name FROM users WHERE username = ?').get(record.adviser_username);
          if (!adviser) fail('adviser_username', `No account named "${record.adviser_username}".`, 'Check the username, or create the lecturer account first.');
          else if (adviser.role !== 'lecturer') fail('adviser_username', `"${record.adviser_username}" is a ${adviser.role}, not a lecturer.`, 'Advisers must hold the lecturer role.');
          else record.adviserUserId = adviser.user_id;
        }
        if (record.username && !record.password) {
          fail('password', `Row asks to create account "${record.username}" but supplies no password.`, 'Add a password column, or remove the username column.');
        }
        if (record.username) {
          const taken = db.prepare('SELECT user_id FROM users WHERE username = ?').get(record.username);
          if (taken) fail('username', `Username "${record.username}" is already used by another account.`, 'Pick an unused username.');
        }
        const existing = records.findStudentByNumber(db, record.student_number);
        if (existing) { record.existingStudentId = existing.student_id; record.willUpdate = true; }
        break;
      }
      case 'courses': {
        need('course_code'); need('course_title'); need('credit_units');
        record.credit_units = numberField('credit_units', { min: 0 });
        if (record.credit_units !== null && record.credit_units <= 0) {
          fail('credit_units', `Credit units ${record.credit_units} are invalid.`, 'Credit units must be greater than zero (4.3.2).');
        }
        record.department = record.department || '';
        break;
      }
      case 'semesters': {
        need('academic_year'); need('semester_name');
        if (!record.semester_name) fail('semester_name', `Semester name "${record.semester_name_raw}" is not recognised.`, 'Use First or Second.');
        if (record.status && !['planned', 'current', 'closed'].includes(record.status)) {
          fail('status', `Unknown semester status "${record.status_raw}".`, 'Use planned, current or closed.');
        }
        record.date_started = v('date_started');
        record.date_ended = v('date_ended');
        break;
      }
      case 'enrollments': case 'grades': case 'attendance_summary': case 'attendance_marks': {
        need('student_number'); need('course_code'); need('academic_year'); need('semester_name');
        if (kind === 'grades') need('score');
        if (kind === 'attendance_marks') need('session_label');
        if (kind === 'attendance_summary') { need('sessions_expected'); need('sessions_attended'); }
        if (!record.semester_name) fail('semester_name', `Semester name "${record.semester_name_raw}" is not recognised.`, 'Use First or Second.');

        record.student = records.findStudentByNumber(db, record.student_number);
        if (!record.student) fail('student_number', `No student with number "${record.student_number}".`, 'Import the student register first, or correct the number.');
        record.course = db.prepare('SELECT * FROM courses WHERE course_code = ?').get(record.course_code);
        if (!record.course) fail('course_code', `No course with code "${record.course_code}".`, 'Import the course catalogue first, or correct the code.');
        record.semester = record.semester_name
          ? db.prepare('SELECT * FROM semesters WHERE academic_year = ? AND semester_name = ?').get(record.academic_year, record.semester_name)
          : null;
        if (!record.semester && record.semester_name) {
          fail('academic_year', `No semester matching "${record.academic_year} ${record.semester_name}".`, 'Import the session row first (semesters kind).');
        }
        if (record.student && record.course && record.semester) {
          record.enrollment = db.prepare(
            'SELECT * FROM enrollments WHERE student_id = ? AND course_id = ? AND semester_id = ?'
          ).get(record.student.student_id, record.course.course_id, record.semester.semester_id) ?? null;
          record.willCreateEnrollment = !record.enrollment;
        }

        if (kind === 'grades') {
          record.score = numberField('score', { min: 0, max: 100, hint: 'Enter the total score as a number from 0 to 100 (TC12).' });
          if (record.score !== null && !classify(scale, record.score)) {
            fail('score', `Score ${record.score} matches no band on the configured grade scale.`, 'Adjust the grade scale or the score.');
          }
          if (record.status && !GRADE_STATUSES.includes(record.status)) {
            fail('status', `Unknown grade status "${record.status_raw}".`, `Use ${GRADE_STATUSES.join(', ')}.`);
          }
        }
        if (kind === 'enrollments' && record.status && !['active', 'withdrawn', 'cancelled'].includes(record.status)) {
          fail('status', `Unknown enrolment status "${record.status_raw}".`, 'Use active, withdrawn or cancelled.');
        }
        if (kind === 'attendance_summary') {
          record.sessions_expected = numberField('sessions_expected', { integer: true, min: 0, hint: 'Use the number of scheduled sessions, e.g. 12.' });
          record.sessions_attended = numberField('sessions_attended', { integer: true, min: 0, hint: 'Use the number of sessions attended.' });
          record.sessions_excused = numberField('sessions_excused', { integer: true, min: 0 }) ?? 0;
          record.session_prefix = v('session_prefix') || 'Session';
          if (record.sessions_expected !== null && record.sessions_attended !== null
            && record.sessions_attended > record.sessions_expected) {
            fail('sessions_attended', `${record.sessions_attended} attended exceeds ${record.sessions_expected} expected.`, 'Attendance cannot exceed the sessions held.');
          }
          if (record.sessions_expected !== null && record.sessions_attended !== null
            && record.sessions_attended + record.sessions_excused > record.sessions_expected) {
            fail('sessions_excused', 'attended + excused exceeds the sessions expected.', 'Re-check the counts.');
          }
        }
        if (kind === 'attendance_marks' && !ATTENDANCE_STATUSES.includes(record.status)) {
          fail('status', `Attendance status "${record.status_raw}" is not recognised.`, `Use ${ATTENDANCE_STATUSES.join(', ')}.`);
        }
        break;
      }
      default:
        return { ok: false, error: `Nothing knows how to validate import kind '${kind}'.` };
    }

    const key = spec.dedupe(record);
    if (seen.has(key)) {
      fail(null, `Duplicate of row ${seen.get(key)} in the same file.`, 'Remove the repeated row.');
    } else {
      seen.set(key, row.rowNumber);
    }

    parsed.push({ rowNumber: row.rowNumber, record, issues });
  }

  const errors = [...headerProblems.filter(p => p.order !== 'unknown'), ...lineErrors, ...parsed.flatMap(p => p.issues)];
  const notices = headerProblems.filter(p => p.order === 'unknown');
  const headerErrors = headerProblems.filter(p => p.order !== 'unknown');
  const errorRows = parsed.filter(p => p.issues.length).length;

  return {
    ok: true,
    kind,
    spec,
    parsed,
    headers,
    notices,
    headerErrors,
    totals: {
      dataRows: rows.length,
      validRows: parsed.length - errorRows,
      rejectedRows: errorRows,
      errors: errors.length
    },
    errors
  };
}

/** Serialisable preview report for POST .../preview. Never writes. */
export function preview(db, kind, text) {
  const result = analyse(db, kind, text);
  if (!result.ok) return result;
  const { spec, parsed, headers } = result;
  const normalised = headers.map(h => normaliseHeader(h));
  // The column report is the headline answer to "why did nothing import?": for every column
  // the import needs it names the heading actually found in the file, and every heading in the
  // file that matched no column at all.
  const matchedColumns = spec.columns.map(c => {
    const at = c.aliases.map(a => normalised.indexOf(normaliseHeader(a))).find(i => i !== -1);
    return { key: c.key, required: Boolean(c.required), present: at !== undefined && at !== -1,
      matchedHeader: at !== undefined && at !== -1 ? headers[at] : null, aliases: c.aliases };
  });
  return {
    ok: true,
    kind,
    label: spec.label,
    description: spec.description,
    headers,
    matchedColumns,
    unmatchedHeaders: headers.filter(h => h && !spec.columns.some(c => c.aliases.map(a => normaliseHeader(a)).includes(normaliseHeader(h)))),
    totals: result.totals,
    canCommit: result.totals.dataRows > 0
      && result.totals.rejectedRows === 0
      && result.headerErrors.length === 0,
    summary: summarise(kind, parsed),
    issues: result.errors.slice(0, 200),
    issuesTruncated: result.errors.length > 200,
    notices: result.notices,
    sample: parsed.slice(0, 12).map(p => ({ rowNumber: p.rowNumber, hasIssues: p.issues.length > 0, ...display(p.record) }))
  };
}

const DISPLAY_KEYS = ['student_number', 'full_name', 'department', 'programme', 'level', 'status',
  'adviser_username', 'username', 'course_code', 'course_title', 'credit_units', 'academic_year',
  'semester_name', 'score', 'sessions_expected', 'sessions_attended', 'sessions_excused',
  'session_label', 'session_date', 'note'];

/** Preview rows for humans. Passwords are never echoed back (3.13 privacy). */
function display(record) {
  const out = {};
  for (const key of DISPLAY_KEYS) {
    if (record[key] !== undefined && record[key] !== null && record[key] !== '') out[key] = record[key];
  }
  if (record.willUpdate) out.willUpdate = true;
  if (record.willCreateEnrollment) out.willCreateEnrollment = true;
  return out;
}

function summarise(kind, parsed) {
  const good = parsed.filter(p => !p.issues.length);
  const lines = [];
  if (kind === 'students') {
    lines.push({ label: 'New students', value: good.filter(p => !p.record.willUpdate).length });
    lines.push({ label: 'Already on the register (will be updated)', value: good.filter(p => p.record.willUpdate).length });
    lines.push({ label: 'Sign-in accounts to create', value: good.filter(p => p.record.username).length });
  }
  if (kind === 'courses') lines.push({ label: 'Courses to write', value: good.length });
  if (kind === 'semesters') lines.push({ label: 'Semesters to create', value: good.length });
  if (kind === 'enrollments') lines.push({ label: 'Enrolments to create', value: good.length });
  if (kind === 'grades') {
    lines.push({ label: 'Grades to write', value: good.length });
    lines.push({ label: 'Enrolments that will be created to hold them', value: good.filter(p => p.record.willCreateEnrollment).length });
  }
  if (kind === 'attendance_summary') {
    lines.push({ label: 'Student/course rows', value: good.length });
    lines.push({ label: 'Session records that will be created', value: good.reduce((n, p) => n + (p.record.sessions_expected || 0), 0) });
    lines.push({ label: 'Attendance marks that will be created', value: good.reduce((n, p) => n + (p.record.sessions_expected || 0), 0) });
  }
  if (kind === 'attendance_marks') {
    lines.push({ label: 'Attendance marks', value: good.length });
    lines.push({ label: 'Present', value: good.filter(p => p.record.status === 'present').length });
    lines.push({ label: 'Absent', value: good.filter(p => p.record.status === 'absent').length });
  }
  return lines;
}

/**
 * Re-validates, then writes in one transaction. mode 'strict' (default) refuses to write when
 * any row failed; mode 'skip_errors' writes the clean rows only. After the records are safely
 * committed, the alert rules are re-checked for the students the upload touched (FR10).
 */
export function commit(db, kind, text, actor, { mode = 'strict', now = new Date().toISOString() } = {}) {
  const analysed = analyse(db, kind, text);
  if (!analysed.ok) return analysed;
  if (!analysed.totals.dataRows) return { ok: false, error: 'The file has a header but no data rows.' };

  if (mode !== 'skip_errors' && analysed.totals.rejectedRows > 0) {
    return {
      ok: false,
      error: `${analysed.totals.rejectedRows} row(s) failed validation, so nothing was imported. Correct those rows and upload again, or choose to import the clean rows only.`,
      code: 'validation_failed',
      totals: analysed.totals,
      issues: analysed.errors.slice(0, 200)
    };
  }

  const written = { students: 0, studentUpdates: 0, accounts: 0, courses: 0, semesters: 0, enrollments: 0, grades: 0, sessions: 0, attendance: 0, skippedRows: 0 };
  const touched = new Map();

  db.exec('BEGIN');
  try {
    for (const row of analysed.parsed) {
      if (row.issues.length) { written.skippedRows++; continue; }
      apply(db, kind, row.record, actor, { now, written, touched });
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already unwound */ }
    return { ok: false, error: `Import rolled back; nothing was written. ${err.message}` };
  }

  let alertsRaised = 0;
  if (['grades', 'attendance_summary', 'attendance_marks', 'enrollments'].includes(kind)) {
    for (const { studentId, semester } of touched.values()) {
      const result = evaluateAlerts(db, studentId, semester, { now });
      alertsRaised += result.created.length;
    }
    if (alertsRaised) {
      audit.record(db, { actor, action: 'alert.evaluate', entityType: 'upload', entityId: null,
        summary: `Upload re-checked the alert rules and raised ${alertsRaised} new alert(s)`, now });
    }
  }

  audit.record(db, {
    actor, action: 'import.commit', entityType: 'upload', entityId: kind,
    summary: `Imported ${kind}: ${describe(written)}${written.skippedRows ? `; ${written.skippedRows} row(s) skipped` : ''}`,
    now
  });

  return {
    ok: true, kind, mode, written,
    alertsRaised,
    totals: analysed.totals,
    generatedAt: now
  };
}

function describe(written) {
  return Object.entries(written)
    .filter(([k, v]) => v && k !== 'skippedRows')
    .map(([k, v]) => `${v} ${k.replace(/([A-Z])/g, ' $1').toLowerCase().trim()}`)
    .join(', ') || 'no rows written';
}

function apply(db, kind, record, actor, ctx) {
  const { now, written, touched } = ctx;
  const track = (studentId, semester) => {
    if (studentId && semester) touched.set(`${studentId}|${semester.semester_id}`, { studentId, semester });
  };

  switch (kind) {
    case 'students': {
      const payload = {
        studentNumber: record.student_number, fullName: record.full_name, department: record.department,
        programme: record.programme, level: record.level, status: record.status || 'active'
      };
      let studentId;
      if (record.existingStudentId) {
        studentId = record.existingStudentId;
        records.updateStudent(db, studentId, {
          fullName: record.full_name, department: record.department, programme: record.programme,
          level: record.level, status: payload.status
        }, actor, { now });
        written.studentUpdates++;
      } else {
        const created = records.createStudent(db, payload, actor, { now });
        if (!created.ok) throw new Error(`Row ${record.rowNumber}: ${created.errors.join(' ')}`);
        studentId = created.studentId;
        written.students++;
      }
      if (record.adviserUserId) records.assignAdviser(db, studentId, record.adviserUserId, actor, { now });
      if (record.username) {
        const linked = db.prepare('SELECT user_id FROM students WHERE student_id = ?').get(studentId);
        if (!linked.user_id) {
          const r = db.prepare(`
            INSERT INTO users (username, email, password_hash, full_name, role, status, created_at)
            VALUES (?, NULL, ?, ?, 'student', 'active', ?)`)
            .run(record.username, hashPassword(record.password), record.full_name, now);
          db.prepare('UPDATE students SET user_id = ? WHERE student_id = ?').run(r.lastInsertRowid, studentId);
          written.accounts++;
          audit.record(db, { actor, action: 'user.create', entityType: 'user', entityId: r.lastInsertRowid,
            summary: `Created sign-in account "${record.username}" for ${record.full_name} (${record.student_number})`, now });
        }
      }
      break;
    }
    case 'courses': {
      const r = records.upsertCourse(db, {
        courseCode: record.course_code, courseTitle: record.course_title,
        creditUnits: record.credit_units, department: record.department
      }, actor, { now });
      if (!r.ok) throw new Error(`Row ${record.rowNumber}: ${r.error}`);
      written.courses++;
      break;
    }
    case 'semesters': {
      const r = records.createSemester(db, {
        academicYear: record.academic_year, semesterName: record.semester_name,
        dateStarted: record.date_started || null, dateEnded: record.date_ended || null,
        status: record.status || 'planned'
      }, actor, { now });
      if (!r.ok) throw new Error(`Row ${record.rowNumber}: ${r.error}`);
      written.semesters++;
      break;
    }
    case 'enrollments': {
      const r = records.ensureEnrollment(db, record.student.student_id, record.course.course_id,
        record.semester.semester_id, { now, status: record.status || 'active' });
      if (r.created) written.enrollments++;
      track(record.student.student_id, record.semester);
      break;
    }
    case 'grades': {
      let enrollmentId = record.enrollment?.enrollment_id ?? null;
      if (!enrollmentId) {
        enrollmentId = records.ensureEnrollment(db, record.student.student_id, record.course.course_id,
          record.semester.semester_id, { now }).enrollmentId;
        written.enrollments++;
      }
      const r = records.setGrade(db, { enrollmentId, score: record.score, status: record.status || 'approved' },
        actor, { now });
      if (!r.ok) throw new Error(`Row ${record.rowNumber}: ${r.error}`);
      written.grades++;
      track(record.student.student_id, record.semester);
      break;
    }
    case 'attendance_summary': {
      const { sessions_expected: expected, sessions_attended: attended } = record;
      const excused = record.sessions_excused || 0;
      const sessionIds = [];
      for (let n = 1; n <= expected; n++) {
        const label = `${record.session_prefix} ${n}`;
        const s = records.createAttendanceSession(db, {
          courseId: record.course.course_id, semesterId: record.semester.semester_id, sessionLabel: label
        }, actor, { now });
        if (s.ok) { written.sessions++; sessionIds.push(s.sessionId); }
        else if (s.sessionId) sessionIds.push(s.sessionId);
        else throw new Error(`Row ${record.rowNumber}: ${s.error}`);
      }
      sessionIds.forEach((sessionId, index) => {
        const status = index < attended ? 'present' : (index < attended + excused ? 'excused' : 'absent');
        const r = records.recordAttendance(db, { sessionId, studentId: record.student.student_id, status }, actor, { now });
        if (r.ok && !r.unchanged) written.attendance++;
      });
      track(record.student.student_id, record.semester);
      break;
    }
    case 'attendance_marks': {
      const s = records.createAttendanceSession(db, {
        courseId: record.course.course_id, semesterId: record.semester.semester_id,
        sessionLabel: record.session_label, sessionDate: record.session_date || null
      }, actor, { now });
      if (!s.sessionId) throw new Error(`Row ${record.rowNumber}: ${s.error}`);
      if (s.ok) written.sessions++;
      const r = records.recordAttendance(db, {
        sessionId: s.sessionId, studentId: record.student.student_id, status: record.status, note: record.note || null
      }, actor, { now });
      if (r.ok && !r.unchanged) written.attendance++;
      track(record.student.student_id, record.semester);
      break;
    }
    default:
      throw new Error(`Nothing knows how to write import kind '${kind}'.`);
  }
}
