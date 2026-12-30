import type { Message, NewMessage } from '../agent/types.ts';
import { nowIso } from '../shared.ts';
import type { ToolCall } from '../tools/types.ts';
import type { DatabaseSync } from 'node:sqlite';
import { ensureSession } from './sessions.ts';

export function addMessage(db: DatabaseSync, { sessionId, runId, role, content, toolCallId = null, toolName = null, toolArgs = null, toolCalls }: NewMessage) {
    ensureSession(db, sessionId);
    db.prepare(`
        INSERT INTO messages(session_id, run_id, role, content, tool_call_id, tool_name, tool_args_json, tool_calls_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(sessionId, runId ?? null, role, content, toolCallId, toolName,
        toolArgs == null ? null : JSON.stringify(toolArgs), toolCalls ? JSON.stringify(toolCalls) : null, nowIso());
}

export function getMessages(db: DatabaseSync, sessionId: string, runId?: string): Message[] {
    const rows = db.prepare(`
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

export function importMessages(db: DatabaseSync, sessionId: string, messages: readonly Message[]) {
    db.exec('BEGIN IMMEDIATE');
    try {
        if (db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId)) {
            throw new Error('会话已存在，请指定新的会话名');
        }
        for (const message of messages) addMessage(db, { ...message, sessionId });
        db.exec('COMMIT');
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
}
