import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Settings } from '../config/settings.ts';
import { findSession } from './sessions.ts';
import { decodeMessage, type MessageRow } from './messages.ts';

export type TranscriptOptions = Settings['storage'] & {
    directory: string;
};

export function transcriptFile(directory: string, id: string) {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw new Error('无效的会话 UUID');
    return path.join(directory, id + '.jsonl');
}

type Row = MessageRow & { id: number; createdAt: string; runId: string | null };

function writeChanges(db: DatabaseSync, options: TranscriptOptions, id: string, force: boolean) {
    const file = transcriptFile(options.directory, id);
    const policy = JSON.stringify([2, options.includeToolResults, options.includeSessionTitle]);
    const saved = db.prepare('SELECT * FROM jsonl_sync WHERE session_id = ?').get(id);
    const stat = lstatSync(file, { throwIfNoEntry: false, bigint: true });
    if (stat && (!stat.isFile() || stat.nlink !== 1n)) throw new Error('会话文件必须是独立的普通文件');
    if (stat && process.platform !== 'win32' && (stat.mode & 0o777n) !== 0o600n) chmodSync(file, 0o600);
    const append = !force && stat && saved && saved.policy === policy &&
        saved.bytes === Number(stat.size) && saved.mtime === String(stat.mtimeNs);
    let last = append ? Number(saved!.last_id) : 0;
    let seq = append ? Number(saved!.seq) : 0;
    if (append && !db.prepare('SELECT 1 FROM messages WHERE session_id = ? AND id > ? LIMIT 1').get(id, last)) return;

    const target = append ? file : path.join(options.directory, '.' + randomUUID() + '.tmp');
    const flags = append ? constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0) : 'wx';
    const fd = openSync(target, flags, 0o600);
    try {
        try {
            if (!append) {
                const title = options.includeSessionTitle
                    ? db.prepare('SELECT input FROM runs WHERE session_id=? ORDER BY rowid LIMIT 1').get(id)?.input
                    : undefined;
                writeFileSync(fd, JSON.stringify({ type: 'session', version: 2, id, title }) + '\n');
            }
            const rows = db.prepare(`SELECT id, created_at AS createdAt, run_id AS runId, role, content,
                tool_name AS toolName, tool_call_id AS toolCallId, tool_args_json AS toolArgsJson,
                tool_calls_json AS toolCallsJson FROM messages WHERE session_id=? AND id>? ORDER BY id`);
            for (const raw of rows.iterate(id, last)) {
                const row = raw as Row;
                const message = decodeMessage(row);
                const type = message.role === 'tool' ? 'tool_result'
                    : message.toolCalls || message.toolCallId ? 'tool_call' : 'message';
                if (type === 'tool_result' && !options.includeToolResults) message.content = '[工具结果已省略]';
                const record = { type, seq: ++seq, runId: row.runId, createdAt: row.createdAt, message };
                writeFileSync(fd, JSON.stringify(record) + '\n');
                last = row.id;
            }
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        if (!append) renameSync(target, file);
    } catch (error) {
        if (!append) unlinkSync(target);
        throw error;
    }
    const written = lstatSync(file, { bigint: true });
    db.prepare('INSERT OR REPLACE INTO jsonl_sync(session_id,last_id,seq,bytes,mtime,policy) VALUES (?,?,?,?,?,?)')
        .run(id, last, seq, written.size, String(written.mtimeNs), policy);
}

// SQLite serializes writers across CLI processes. A crash before COMMIT changes the file
// length or mtime without moving the cursor, so the next pass rebuilds instead of replaying.
export function syncTranscript(db: DatabaseSync, options: TranscriptOptions, key: string, force = false) {
    const session = findSession(db, key);
    if (!session) throw new Error('会话不存在');
    mkdirSync(options.directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(options.directory).isDirectory()) throw new Error('会话目录不能是符号链接');
    if (process.platform !== 'win32') chmodSync(options.directory, 0o700);
    db.exec('BEGIN IMMEDIATE');
    try {
        writeChanges(db, options, session.id, force);
        db.exec('COMMIT');
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
}
