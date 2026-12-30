import type { RunStatus } from '../agent/types.ts';
import { nowIso } from '../shared.ts';
import type { ToolArgs } from '../tools/types.ts';
import type { DatabaseSync } from 'node:sqlite';
import { ensureSession } from './sessions.ts';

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
export type RunPatch = Partial<Pick<RunRow, 'status' | 'step' | 'tool_calls' | 'pending_tool_json' | 'error'>>;

export function createRun(db: DatabaseSync, run: NewRun) {
    const sessionId = ensureSession(db, run.sessionId);
    db.prepare(`
        INSERT INTO runs(id, session_id, input, status, step, tool_calls, pending_tool_json, error, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(run.id, sessionId, run.input, run.status, run.step ?? 0, run.toolCalls ?? 0,
        run.pendingTool ? JSON.stringify(run.pendingTool) : null, run.error ?? null, run.createdAt, run.createdAt);
}

export function updateRun(db: DatabaseSync, id: string, patch: RunPatch) {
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
    db.prepare(`UPDATE runs SET ${fields.join(', ')} WHERE id = ?`).run(...values);
}

export function getRun(db: DatabaseSync, id: string) {
    const row = db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined;
    if (!row) return null;
    return {
        ...row,
        session_id: String(db.prepare('SELECT alias FROM sessions WHERE id = ?').get(row.session_id)?.alias ?? row.session_id),
        pendingTool: row.pending_tool_json ? JSON.parse(row.pending_tool_json) as PendingTool : null,
    };
}
