import { closeSync, mkdirSync, openSync } from 'node:fs';
import { migrateSessions } from './sessions.ts';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDatabase(file: string) {
    if (file !== ':memory:' && file !== '') {
        mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        // SQLite inherits the mode of an existing file, including for its WAL sidecars.
        try {
            closeSync(openSync(file, 'wx', 0o600));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
    }
    const db = new DatabaseSync(file);
    try {
        db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
        db.exec(`
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS runs (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL REFERENCES sessions(id),
                input TEXT NOT NULL,
                status TEXT NOT NULL,
                step INTEGER NOT NULL DEFAULT 0,
                tool_calls INTEGER NOT NULL DEFAULT 0,
                pending_tool_json TEXT,
                error TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL REFERENCES sessions(id),
                run_id TEXT REFERENCES runs(id),
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                tool_call_id TEXT,
                tool_name TEXT,
                tool_args_json TEXT,
                tool_calls_json TEXT,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                run_id TEXT NOT NULL REFERENCES runs(id),
                type TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS approvals (
                id TEXT PRIMARY KEY,
                run_id TEXT NOT NULL REFERENCES runs(id),
                tool_name TEXT NOT NULL,
                args_json TEXT NOT NULL,
                args_hash TEXT NOT NULL,
                call_id TEXT NOT NULL,
                status TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                resolved_at TEXT,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id);
            CREATE INDEX IF NOT EXISTS idx_events_run ON events(run_id, id);
            CREATE INDEX IF NOT EXISTS idx_approvals_run ON approvals(run_id, created_at);
        `);
        // Only add missing columns on older databases. Surface real migration errors.
        for (const [table, columns] of Object.entries({
            messages: ['tool_name', 'tool_args_json', 'tool_calls_json'],
            approvals: ['call_id'],
        })) {
            const names = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
            for (const column of columns) {
                if (!names.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
            }
        }
        migrateSessions(db);
        db.exec(`CREATE TABLE IF NOT EXISTS jsonl_sync (
            session_id TEXT PRIMARY KEY REFERENCES sessions(id),
            last_id INTEGER NOT NULL, seq INTEGER NOT NULL, bytes INTEGER NOT NULL,
            mtime TEXT NOT NULL, policy TEXT NOT NULL
        )`);
        return db;
    } catch (error) {
        db.close();
        throw error;
    }
}
