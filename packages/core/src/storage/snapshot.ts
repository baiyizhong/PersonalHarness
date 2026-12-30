import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

// Require the original schema. Optional columns are added by openDatabase on first use.
const requiredColumns = {
    sessions: ['id', 'created_at', 'updated_at'],
    runs: ['id', 'session_id', 'input', 'status', 'step', 'tool_calls', 'pending_tool_json', 'error', 'created_at', 'updated_at'],
    messages: ['id', 'session_id', 'run_id', 'role', 'content', 'tool_call_id', 'created_at'],
    events: ['id', 'run_id', 'type', 'payload_json', 'created_at'],
    approvals: ['id', 'run_id', 'tool_name', 'args_json', 'args_hash', 'status', 'expires_at', 'resolved_at', 'created_at'],
};

function verify(file: string, source?: string) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
            db.prepare('PRAGMA foreign_key_check').get()) throw new Error('数据库完整性检查失败');
        if (source) db.prepare('ATTACH DATABASE ? AS original').run(source);
        for (const [table, fields] of Object.entries(requiredColumns)) {
            const columns = new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map(row => row.name));
            if (!fields.every(field => columns.has(field))) throw new Error('不是兼容的 PersonalHarness 数据库');
            if (source) {
                for (const [a, b] of [['main', 'original'], ['original', 'main']]) {
                    const diff = 'SELECT * FROM ' + a + '.' + table + ' EXCEPT SELECT * FROM ' + b + '.' + table + ' LIMIT 1';
                    if (db.prepare(diff).get()) throw new Error('迁移期间数据发生变化，请停止旧进程后重试 ' + table);
                }
            }
        }
    } finally {
        db.close();
    }
}

export async function snapshot(source: string, destination: string, { compareSource = false } = {}) {
    if (!lstatSync(source).isFile()) throw new Error('源数据库必须是普通文件');
    if (['', '-wal', '-shm', '-journal'].some(suffix => existsSync(destination + suffix))) {
        throw new Error('目标数据库或日志已存在，拒绝覆盖 ' + destination);
    }
    const parent = path.dirname(destination);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(path.join(parent, '.ph-snapshot-'));
    const temp = path.join(dir, 'snapshot.db');
    try {
        const db = new DatabaseSync(source, { readOnly: true });
        try {
            await backup(db, temp);
        } finally {
            db.close();
        }
        verify(temp, compareSource ? source : undefined);
        chmodSync(temp, 0o600);
        // Publish the verified snapshot without replacing a concurrent writer's file.
        linkSync(temp, destination);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
