import { cancelApproval } from '../policy/approval.ts';
import type { ApprovalPreview, Store } from '../storage/store.ts';
import type { ToolArgs } from '../tools/types.ts';
import { pendingCalls } from './messages.ts';
import { runJournal } from './journal.ts';

type PendingStore = Pick<Store, 'getPendingApprovalForSession' | 'getRun' | 'getMessages'
    | 'addMessage' | 'addEvent' | 'updateRun' | 'resolveApproval'>;

export class PendingApprovalError extends Error {
    readonly sessionId: string;
    readonly approval: ApprovalPreview & { args: ToolArgs };

    constructor(sessionId: string, approval: ApprovalPreview & { args: ToolArgs }) {
        super('请先处理当前会话的待审批操作 ' + approval.runId);
        this.sessionId = sessionId;
        this.approval = approval;
    }
}

// Expiration is lazy. Closing the old tool batch must precede appending a new user message.
export function activeApproval(store: PendingStore, sessionId: string) {
    while (true) {
        const pending = store.getPendingApprovalForSession(sessionId);
        if (!pending || Date.parse(pending.expiresAt) > Date.now()) return pending;
        const run = store.getRun(pending.runId);
        if (!run) throw new Error('审批对应的运行不存在');
        const [call, ...remaining] = pendingCalls(store.getMessages(sessionId, run.id));
        const outcome = cancelApproval(store, run.id, pending.id, 'expired');
        const journal = runJournal(store, run);
        if (call) journal.toolResult(call, { code: outcome.code, message: outcome.error, recoverable: false });
        journal.skip(remaining, outcome.error);
    }
}
