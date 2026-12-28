import { EventType } from '../agent/events.ts';
import { RunStatus } from '../agent/types.ts';
import type { Resolution } from './types.ts';
import { nowIso } from '../shared.ts';
import type { Registry, Tool, ToolCall } from '../tools/types.ts';
import { newId } from '../ids.ts';
import { argsHash } from '../tools/validation.ts';
import type { PendingTool, Store } from '../storage/store.ts';

type ApprovalStore = Pick<Store, 'getPendingApproval' | 'createApproval' | 'resolveApproval' | 'updateRun' | 'addEvent'>;
type Run = NonNullable<ReturnType<Store['getRun']>>;

export function openApproval(store: ApprovalStore, runId: string, pending: PendingTool, callId: string, ttlMs: number) {
    const { toolName, args } = pending;
    const approvalId = newId('approval');
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    store.createApproval({
        id: approvalId, runId, toolName, argsJson: JSON.stringify(args), argsHash: argsHash(args),
        callId, status: 'pending', expiresAt, createdAt: nowIso(),
    });
    store.updateRun(runId, {
        status: RunStatus.WAITING_APPROVAL,
        pending_tool_json: JSON.stringify(pending),
    });
    store.addEvent(runId, EventType.APPROVAL_REQUESTED, { approvalId, toolName, args, expiresAt });
    return {
        approvalId,
        message: '等待审批 ' + toolName,
    };
}

type ApprovalOutcome =
    | { kind: 'approved'; tool: Tool; call: ToolCall }
    | { kind: 'cancelled'; code: 'DENIED' | 'EXPIRED'; error: string }
    | { kind: 'failed'; error: string };

function resolution(input: string, expiresAt: string): Resolution {
    if (!(Date.parse(expiresAt) > Date.now())) return 'expired';
    switch (String(input).trim().toLowerCase()) {
        case 'approve': case '批准': return 'approved';
        case 'deny': case '拒绝': return 'denied';
        default: throw new Error('审批只能是 approve 或 deny');
    }
}

export function cancelApproval(
    store: Pick<ApprovalStore, 'resolveApproval' | 'addEvent' | 'updateRun'>,
    runId: string, approvalId: string, decision: 'expired' | 'denied',
) {
    store.resolveApproval(approvalId, decision);
    store.addEvent(runId, EventType.APPROVAL_RESOLVED, { approvalId, decision });
    const error = decision === 'expired' ? '审批已过期' : '用户拒绝了工具调用';
    store.updateRun(runId, { status: RunStatus.CANCELLED, pending_tool_json: null, error });
    return { kind: 'cancelled', code: decision === 'expired' ? 'EXPIRED' : 'DENIED', error } as const;
}

export function resolveApproval(store: ApprovalStore, registry: Registry, run: Run, input: string, call: ToolCall | undefined, expectedId?: string): ApprovalOutcome {
    const runId = run.id;
    if (run.status !== RunStatus.WAITING_APPROVAL) throw new Error('没有待处理的审批');
    const approval = store.getPendingApproval(runId);
    if (!approval) throw new Error('没有待处理的审批');
    if (expectedId && expectedId !== approval.id) throw new Error('审批已变化，请重新查看');
    const decision = resolution(input, approval.expiresAt);
    const pending = run.pendingTool;
    if (decision === 'approved' && pending?.workspace && pending.workspace !== registry.workspace) {
        throw new Error('工作区已变化，请在原工作区审批');
    }

    if (decision !== 'approved') return cancelApproval(store, runId, approval.id, decision);
    // The conditional pending -> resolved update must succeed before any side effect.
    store.resolveApproval(approval.id, decision);
    store.addEvent(runId, EventType.APPROVAL_RESOLVED, { approvalId: approval.id, decision });

    const tool = registry.get(approval.toolName);
    if (!tool || !call || call.toolName !== tool.id || call.invalidArguments !== undefined ||
        (approval.callId && call.callId !== approval.callId) || (pending?.callId && pending.callId !== call.callId) ||
        argsHash(call.args) !== approval.argsHash || argsHash(approval.args) !== approval.argsHash ||
        (pending && (pending.toolName !== tool.id || argsHash(pending.args) !== approval.argsHash))) {
        return { kind: 'failed', error: '审批参数校验失败，未执行工具' };
    }
    store.updateRun(runId, { status: RunStatus.RUNNING, pending_tool_json: null });
    return { kind: 'approved', tool, call };
}
