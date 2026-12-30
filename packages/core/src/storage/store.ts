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

    constructor(file: string) {
        this.db = openDatabase(file);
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
        return messages.addMessage(this.db, message);
    }

    importMessages(sessionId: string, history: readonly Message[]) {
        return messages.importMessages(this.db, sessionId, history);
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
