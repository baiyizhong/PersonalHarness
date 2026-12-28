import type { Session } from '../agent/types.ts';
import { nowIso } from '../shared.ts';
import type { DatabaseSync } from 'node:sqlite';

const recentSessionLimit = 200;

export function ensureSession(db: DatabaseSync, id: string) {
    const now = nowIso();
    db.prepare(`
        INSERT INTO sessions(id, created_at, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at
    `).run(id, now, now);
}

export function sessions(db: DatabaseSync): Session[] {
    const rows = db.prepare(`
        SELECT s.id,
               (SELECT input FROM runs WHERE session_id = s.id ORDER BY rowid LIMIT 1) AS title,
               s.updated_at AS updatedAt,
               EXISTS(SELECT 1 FROM runs WHERE session_id = s.id AND status = 'waiting_approval') AS pending
        FROM sessions s
        ORDER BY s.updated_at DESC
        LIMIT ?
    `).all(recentSessionLimit);
    return rows.map(row => ({
        id: String(row.id),
        title: row.title === null ? null : String(row.title),
        updatedAt: String(row.updatedAt),
        pending: row.pending === 1 ? 1 : 0,
    }));
}
