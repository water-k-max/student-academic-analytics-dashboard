/** FR12 / 3.13 - the audit trail for major changes to grades, attendance, roles and settings. */

export function record(db, { actor = null, action, entityType = null, entityId = null, summary, ip = null, now }) {
  const iso = now ?? new Date().toISOString();
  const result = db.prepare(`
    INSERT INTO audit_logs (user_id, username, action, entity_type, entity_id, summary, ip, time)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(actor?.userId ?? null, actor?.username ?? 'anonymous', action, entityType,
      entityId == null ? null : String(entityId), summary, ip, iso);
  return result.lastInsertRowid;
}

export function list(db, { limit = 200, offset = 0, action = null, userId = null } = {}) {
  const where = [];
  const params = [];
  if (action) { where.push('action = ?'); params.push(action); }
  if (userId) { where.push('user_id = ?'); params.push(userId); }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT a.audit_id, a.user_id, a.username, a.action, a.entity_type, a.entity_id,
           a.summary, a.ip, a.time, u.role
    FROM audit_logs a LEFT JOIN users u ON u.user_id = a.user_id
    ${clause}
    ORDER BY a.audit_id DESC
    LIMIT ? OFFSET ?`).all(...params, Math.min(Math.max(Number(limit) || 200, 1), 500), Math.max(Number(offset) || 0, 0));
  return rows;
}
