import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nowIso } from './types.ts';

import type {
    EventPayloads, EventType, HarnessEvent, Message, NewMessage,
    Resolution, RunStatus, Session, ToolArgs, ToolCall,
} from './types.ts';

export interface PendingTool {
    toolName: string;
    args: ToolArgs;
    step: number;
    workspace?: string;
    callId?: string;
    limits?: { maxSteps: number; maxToolCalls: number };
}
export interface NewRun {
    id: string;
    sessionId: string;
    input: string;
    status: RunStatus;
    createdAt: string;
    step?: number;
    toolCalls?: number;
    pendingTool?: PendingTool;
    error?: string;
}

// Preserve the SQL names used by v0.1 callers.
export interface RunRow {
    id: string;
    session_id: string;
    input: string;
    status: RunStatus;
    step: number;
    tool_calls: number;
    pending_tool_json: string | null;
    error: string | null;
    created_at: string;
    updated_at: string;
}
type RunPatch = Partial<Pick<RunRow, 'status' | 'step' | 'tool_calls' | 'pending_tool_json' | 'error'>>;

export interface ApprovalPreview {
    id: string;
    runId: string;
    toolName: string;
    argsJson: string;
    expiresAt: string;
}
export interface ApprovalRow extends ApprovalPreview {
    argsHash: string;
    callId: string | null;
    status: 'pending';
}

export class Store {
    readonly db: DatabaseSync;
    constructor(file: string) {
        mkdirSync(path.dirname(file), { recursive: true });
        this.db = new DatabaseSync(file);
        this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
        this.db.exec(`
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
            const names = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
            for (const column of columns) {
                if (!names.has(column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
            }
        }
    }

    ensureSession(id: string) {
        const now = nowIso();
        this.db.prepare(`
            INSERT INTO sessions(id, created_at, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at
        `).run(id, now, now);
    }

    createRun(run: NewRun) {
        this.ensureSession(run.sessionId);
        this.db.prepare(`
            INSERT INTO runs(id, session_id, input, status, step, tool_calls, pending_tool_json, error, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(run.id, run.sessionId, run.input, run.status, run.step ?? 0, run.toolCalls ?? 0,
            run.pendingTool ? JSON.stringify(run.pendingTool) : null, run.error ?? null, run.createdAt, run.createdAt);
    }

    updateRun(id: string, patch: RunPatch) {
        const fields = [];
        const values = [];
        const allowed = ['status', 'step', 'tool_calls', 'pending_tool_json', 'error'] as const;
        for (const key of allowed) {
            if (patch[key] !== undefined) {
                fields.push(`${key} = ?`);
                values.push(patch[key]);
            }
        }
        fields.push('updated_at = ?');
        values.push(nowIso(), id);
        this.db.prepare(`UPDATE runs SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    }

    getRun(id: string) {
        const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined;
        if (!row) return null;
        return {
            ...row,
            pendingTool: row.pending_tool_json ? JSON.parse(row.pending_tool_json) as PendingTool : null,
        };
    }

    addMessage({ sessionId, runId, role, content, toolCallId = null, toolName = null, toolArgs = null, toolCalls }: NewMessage) {
        this.ensureSession(sessionId);
        this.db.prepare(`
            INSERT INTO messages(session_id, run_id, role, content, tool_call_id, tool_name, tool_args_json, tool_calls_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(sessionId, runId ?? null, role, content, toolCallId, toolName,
            toolArgs == null ? null : JSON.stringify(toolArgs), toolCalls ? JSON.stringify(toolCalls) : null, nowIso());
    }

    getMessages(sessionId: string, runId?: string): Message[] {
        const rows = this.db.prepare(`
            SELECT role, content, tool_call_id AS toolCallId, tool_name AS toolName,
                   tool_args_json AS toolArgsJson, tool_calls_json AS toolCallsJson
            FROM messages WHERE session_id = ? ${runId ? 'AND run_id = ?' : ''} ORDER BY id
        `).all(...(runId ? [sessionId, runId] : [sessionId])) as (Omit<Message, 'toolArgs' | 'toolCalls'> & {
            toolArgsJson: string | null; toolCallsJson: string | null;
        })[];
        return rows.map((row) => ({
            role: row.role,
            content: row.content,
            toolCallId: row.toolCallId,
            toolName: row.toolName,
            ...(row.toolCallsJson ? { toolCalls: JSON.parse(row.toolCallsJson) as ToolCall[] } : {}),
            toolArgs: row.toolArgsJson ? JSON.parse(row.toolArgsJson) : null,
        }));
    }

    addEvent<K extends EventType>(runId: string, type: K, payload: EventPayloads[K]) {
        this.db.prepare(`
            INSERT INTO events(run_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)
        `).run(runId, type, JSON.stringify(payload ?? {}), nowIso());
    }

    getEvents(runId: string): HarnessEvent[] {
        return this.db.prepare(`
            SELECT id, type, payload_json AS payloadJson, created_at AS createdAt
            FROM events WHERE run_id = ? ORDER BY id
        `).all(runId).map((row) => ({ ...row, payload: JSON.parse(String(row.payloadJson)) })) as HarnessEvent[];
    }

    createApproval(approval: ApprovalRow & { createdAt: string }) {
        this.db.prepare(`
            INSERT INTO approvals(id, run_id, tool_name, args_json, args_hash, call_id, status, expires_at, resolved_at, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(approval.id, approval.runId, approval.toolName, approval.argsJson, approval.argsHash,
            approval.callId, approval.status, approval.expiresAt, null, approval.createdAt);
    }

    getPendingApproval(runId: string) {
        const row = this.db.prepare(`
            SELECT id, run_id AS runId, tool_name AS toolName, args_json AS argsJson,
                   args_hash AS argsHash, call_id AS callId, status, expires_at AS expiresAt
            FROM approvals WHERE run_id = ? AND status = 'pending'
            ORDER BY created_at DESC LIMIT 1
        `).get(runId) as ApprovalRow | undefined;
        return row ? { ...row, args: JSON.parse(row.argsJson) as ToolArgs } : null;
    }

    sessions(): Session[] {
        const rows = this.db.prepare(`
            SELECT s.id,
                   (SELECT input FROM runs WHERE session_id = s.id ORDER BY rowid LIMIT 1) AS title,
                   s.updated_at AS updatedAt,
                   EXISTS(SELECT 1 FROM runs WHERE session_id = s.id AND status = 'waiting_approval') AS pending
            FROM sessions s
            ORDER BY s.updated_at DESC
            LIMIT 200
        `).all();
        return rows.map(row => ({
            id: String(row.id),
            title: row.title === null ? null : String(row.title),
            updatedAt: String(row.updatedAt),
            pending: row.pending === 1 ? 1 : 0,
        }));
    }

    getPendingApprovalForSession(sessionId: string) {
        const row = this.db.prepare(`
            SELECT a.id, a.run_id AS runId, a.tool_name AS toolName, a.args_json AS argsJson,
                   a.expires_at AS expiresAt
            FROM approvals a JOIN runs r ON r.id = a.run_id
            WHERE r.session_id = ? AND a.status = 'pending' AND r.status = 'waiting_approval'
            ORDER BY a.created_at DESC LIMIT 1
        `).get(sessionId) as ApprovalPreview | undefined;
        return row ? { ...row, args: JSON.parse(row.argsJson) as ToolArgs } : null;
    }

    resolveApproval(id: string, status: Resolution) {
        const result = this.db.prepare(`UPDATE approvals SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'`)
            .run(status, nowIso(), id);
        if (result.changes !== 1) throw new Error('审批已被处理');
    }

    close() {
        this.db.close();
    }
}
