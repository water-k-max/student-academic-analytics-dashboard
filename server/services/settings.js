/** FR14: rules that change what the numbers mean live in the database, not in the code. */
export const DEFAULT_SETTINGS = {
  'gpa.scale_max': { value: '5', value_type: 'number', label: 'Highest grade point',
    description: 'Highest grade point on the institutional scale (design 3.11.1).' },
  'gpa.round_dp': { value: '2', value_type: 'number', label: 'GPA decimal places',
    description: 'Decimal places applied to GPA/CGPA before display and alerting (3.11.1 "apply rounding rules").' },
  'attendance.excused_counts_as': {
    value: 'excluded', value_type: 'string', label: 'An excused absence counts as', options: ['present', 'absent', 'excluded'],
    description: 'How an excused absence is treated in the 3.11.2 percentage: "present" counts it as attended, "absent" counts it as missed, "excluded" removes it from both numerator and denominator.'
  }
};

function coerce(row) {
  if (row.value_type === 'number') return Number(row.value);
  if (row.value_type === 'boolean') return row.value === 'true';
  return row.value;
}

export function getSetting(db, key) {
  const row = db.prepare('SELECT key, value, value_type, description FROM settings WHERE key = ?').get(key);
  if (row) return coerce(row);
  const d = DEFAULT_SETTINGS[key];
  return d ? (d.value_type === 'number' ? Number(d.value) : d.value) : undefined;
}

export function settingsCatalogue(db) {
  const rows = db.prepare('SELECT key, value, value_type, description, updated_at FROM settings').all();
  const byKey = new Map(rows.map(r => [r.key, r]));
  return [...Object.entries(DEFAULT_SETTINGS), ...rows.filter(r => !DEFAULT_SETTINGS[r.key]).map(r => [r.key, r])]
    .map(([key, seed]) => {
      const live = byKey.get(key);
      return {
        key,
        value: live ? coerce(live) : (seed.value_type === 'number' ? Number(seed.value) : seed.value),
        valueType: (live ?? seed).value_type,
        label: seed.label ?? key,
        options: seed.options ?? null,
        description: (live?.description ?? seed.description) ?? null,
        updatedAt: live?.updated_at ?? null
      };
    });
}

export function setSetting(db, key, value, { valueType = 'string', actor = null, description, now } = {}) {
  const iso = now ?? new Date().toISOString();
  db.prepare(`
    INSERT INTO settings (key, value, value_type, description, updated_at, updated_by)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      value_type = excluded.value_type,
      description = COALESCE(excluded.description, settings.description),
      updated_at = excluded.updated_at,
      updated_by = excluded.updated_by`)
    .run(key, String(value), valueType, description ?? DEFAULT_SETTINGS[key]?.description ?? null, iso, actor?.userId ?? null);
}

export function ensureDefaultSettings(db) {
  for (const [key, d] of Object.entries(DEFAULT_SETTINGS)) {
    db.prepare(`INSERT INTO settings (key, value, value_type, description)
                VALUES (?, ?, ?, ?) ON CONFLICT(key) DO NOTHING`)
      .run(key, d.value, d.value_type, d.description);
  }
}
