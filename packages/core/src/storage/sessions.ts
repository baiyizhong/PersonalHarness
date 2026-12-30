import { randomUUID } from 'node:crypto';
import type { Session } from '../agent/types.ts';
import { nowIso } from '../shared.ts';
import type { DatabaseSync } from 'node:sqlite';

const recentSessionLimit = 200;

export function migrateSessions(db: DatabaseSync) {
    if (db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='alias'").get()) return;
    db.exec('BEGIN IMMEDIATE');
    try {
        if (!db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='alias'").get()) {
            db.exec(`
                PRAGMA defer_foreign_keys = ON;
                ALTER TABLE sessions ADD COLUMN alias TEXT;
                INSERT OR IGNORE INTO sessions(id, created_at, updated_at)
                    SELECT session_id, MIN(created_at), MAX(created_at) FROM messages GROUP BY session_id;
                UPDATE sessions SET alias = id;
                CREATE UNIQUE INDEX idx_session_alias ON sessions(alias);
            `);
            const change = ['sessions', 'runs', 'messages'].map(table => {
                const key = table === 'sessions' ? 'id' : 'session_id';
                return db.prepare('UPDATE ' + table + ' SET ' + key + ' = ? WHERE ' + key + ' = ?');
            });
            for (const { id } of db.prepare('SELECT id FROM sessions').all()) {
                const uuid = randomUUID();
                for (const statement of change) statement.run(uuid, String(id));
            }
            if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('会话迁移外键检查失败');
        }
        db.exec('COMMIT');
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
}

export function findSession(db: DatabaseSync, key: string) {
    return db.prepare('SELECT id, alias FROM sessions WHERE alias = ? OR id = ?').get(key, key) as
        { id: string; alias: string } | undefined;
}

export function ensureSession(db: DatabaseSync, alias: string) {
    const now = nowIso();
    const existing = findSession(db, alias);
    if (existing) {
        db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, existing.id);
        return existing.id;
    }
    const row = db.prepare(`
        INSERT INTO sessions(id, alias, created_at, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(alias) DO UPDATE SET updated_at = excluded.updated_at RETURNING id
    `).get(randomUUID(), alias, now, now);
    return String(row!.id);
}

export function renameSession(db: DatabaseSync, key: string, alias: string) {
    const session = findSession(db, key);
    if (!session) throw new Error('会话不存在');
    if (!alias.trim()) throw new Error('会话名不能为空');
    if (session.alias === alias) return session;
    if (findSession(db, alias)) throw new Error('会话名已存在');
    if (db.prepare("SELECT 1 FROM runs WHERE session_id=? AND status IN ('running','waiting_approval')").get(session.id)) {
        throw new Error('请先结束正在运行或待审批的任务');
    }
    db.prepare('UPDATE sessions SET alias = ? WHERE id = ?').run(alias, session.id);
    return { id: session.id, alias };
}

export function sessions(db: DatabaseSync): Session[] {
    const rows = db.prepare(`
        SELECT s.id, s.alias,
               (SELECT input FROM runs WHERE session_id = s.id ORDER BY rowid LIMIT 1) AS title,
               s.updated_at AS updatedAt,
               EXISTS(SELECT 1 FROM runs WHERE session_id = s.id AND status = 'waiting_approval') AS pending
        FROM sessions s
        ORDER BY s.updated_at DESC
        LIMIT ?
    `).all(recentSessionLimit);
    return rows.map(row => ({
        id: String(row.id), alias: String(row.alias),
        title: row.title === null ? null : String(row.title),
        updatedAt: String(row.updatedAt),
        pending: row.pending === 1 ? 1 : 0,
    }));
}
