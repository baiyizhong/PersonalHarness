import type { Resolution } from '../policy/types.ts';
import { nowIso } from '../shared.ts';
import type { ToolArgs } from '../tools/types.ts';
import type { DatabaseSync } from 'node:sqlite';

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

export function createApproval(db: DatabaseSync, approval: ApprovalRow & { createdAt: string }) {
    db.prepare(`
        INSERT INTO approvals(id, run_id, tool_name, args_json, args_hash, call_id, status, expires_at, resolved_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(approval.id, approval.runId, approval.toolName, approval.argsJson, approval.argsHash,
        approval.callId, approval.status, approval.expiresAt, null, approval.createdAt);
}

export function getPendingApproval(db: DatabaseSync, runId: string) {
    const row = db.prepare(`
        SELECT id, run_id AS runId, tool_name AS toolName, args_json AS argsJson,
               args_hash AS argsHash, call_id AS callId, status, expires_at AS expiresAt
        FROM approvals WHERE run_id = ? AND status = 'pending'
        ORDER BY created_at DESC LIMIT 1
    `).get(runId) as ApprovalRow | undefined;
    return row ? { ...row, args: JSON.parse(row.argsJson) as ToolArgs } : null;
}

export function getPendingApprovalForSession(db: DatabaseSync, sessionId: string) {
    const row = db.prepare(`
        SELECT a.id, a.run_id AS runId, a.tool_name AS toolName, a.args_json AS argsJson,
               a.expires_at AS expiresAt
        FROM approvals a JOIN runs r ON r.id = a.run_id
        WHERE r.session_id IN (SELECT id FROM sessions WHERE alias = ? OR id = ?) AND a.status = 'pending' AND r.status = 'waiting_approval'
        ORDER BY a.created_at DESC LIMIT 1
    `).get(sessionId, sessionId) as ApprovalPreview | undefined;
    return row ? { ...row, args: JSON.parse(row.argsJson) as ToolArgs } : null;
}

export function resolveApproval(db: DatabaseSync, id: string, status: Resolution) {
    const result = db.prepare(`UPDATE approvals SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'`)
        .run(status, nowIso(), id);
    if (result.changes !== 1) throw new Error('审批已被处理');
}
