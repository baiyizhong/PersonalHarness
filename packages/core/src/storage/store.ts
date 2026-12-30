import { syncTranscript, transcriptFile, type TranscriptOptions } from './transcript.ts';
import type { EventType, EventPayloads } from '../agent/events.ts';
import type { Message, NewMessage } from '../agent/types.ts';
import type { Resolution } from '../policy/types.ts';
import { openDatabase } from './database.ts';
import type { NewRun, RunPatch } from './runs.ts';
import type { ApprovalRow } from './approvals.ts';
import * as sessionQueries from './sessions.ts';
import * as runs from './runs.ts';
import * as messages from './messages.ts';
import * as events from './events.ts';
import * as approvals from './approvals.ts';

export type { PendingTool, NewRun, RunRow } from './runs.ts';
export type { ApprovalPreview, ApprovalRow } from './approvals.ts';

// One connection per Store. Keep the public methods and SQLite lifetime stable for callers.
export class Store {
    readonly db: ReturnType<typeof openDatabase>;

    private readonly transcripts?: TranscriptOptions;
    private warned = false;

    constructor(file: string, transcripts?: TranscriptOptions) {
        this.db = openDatabase(file);
        this.transcripts = transcripts;
        if (transcripts?.autoJsonl) {
            for (const row of this.db.prepare('SELECT id FROM sessions').all()) this.sync(String(row.id));
        }
    }

    private sync(key: string) {
        if (!this.transcripts?.autoJsonl || this.db.isTransaction) return;
        try {
            syncTranscript(this.db, this.transcripts, key);
        } catch {
            if (!this.warned) console.error('JSONL 同步失败，SQLite 已保存。下次打开会重试，也可用 ph session rebuild 重建。');
            this.warned = true;
        }
    }

    sessionInfo(key: string) {
        const session = sessionQueries.findSession(this.db, key);
        if (!session) throw new Error('会话不存在');
        const progress = this.db.prepare(`
            SELECT (SELECT input FROM runs WHERE session_id=? ORDER BY rowid LIMIT 1) AS title,
                   (SELECT COUNT(*) FROM messages WHERE session_id=?) AS total,
                   (SELECT seq FROM jsonl_sync WHERE session_id=?) AS seq
        `).get(session.id, session.id, session.id);
        return {
            ...session, title: progress?.title ?? null, messages: Number(progress?.total),
            autoJsonl: this.transcripts?.autoJsonl ?? false,
            file: this.transcripts ? transcriptFile(this.transcripts.directory, session.id) : null,
            syncedMessages: Number(progress?.seq ?? 0),
        };
    }

    renameSession(key: string, alias: string) {
        return sessionQueries.renameSession(this.db, key, alias);
    }

    rebuildSession(key: string) {
        if (!this.transcripts) throw new Error('未配置会话目录');
        syncTranscript(this.db, this.transcripts, key, true);
        return this.sessionInfo(key);
    }

    ensureSession(id: string) {
        return sessionQueries.ensureSession(this.db, id);
    }

    sessions() {
        return sessionQueries.sessions(this.db);
    }

    createRun(run: NewRun) {
        return runs.createRun(this.db, run);
    }

    updateRun(id: string, patch: RunPatch) {
        return runs.updateRun(this.db, id, patch);
    }

    getRun(id: string) {
        return runs.getRun(this.db, id);
    }

    addMessage(message: NewMessage) {
        messages.addMessage(this.db, message);
        this.sync(message.sessionId);
    }

    importMessages(sessionId: string, history: readonly Message[]) {
        messages.importMessages(this.db, sessionId, history);
        this.sync(sessionId);
    }

    getMessages(sessionId: string, runId?: string) {
        return messages.getMessages(this.db, sessionId, runId);
    }

    addEvent<K extends EventType>(runId: string, type: K, payload: EventPayloads[K]) {
        return events.addEvent(this.db, runId, type, payload);
    }

    getEvents(runId: string) {
        return events.getEvents(this.db, runId);
    }

    createApproval(approval: ApprovalRow & { createdAt: string }) {
        return approvals.createApproval(this.db, approval);
    }

    getPendingApproval(runId: string) {
        return approvals.getPendingApproval(this.db, runId);
    }

    getPendingApprovalForSession(sessionId: string) {
        return approvals.getPendingApprovalForSession(this.db, sessionId);
    }

    resolveApproval(id: string, status: Resolution) {
        return approvals.resolveApproval(this.db, id, status);
    }

    close() {
        this.db.close();
    }
}
