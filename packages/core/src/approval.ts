import { newId } from './ids.ts';
import { argsHash } from './tools.ts';
import { EventType, nowIso, RunStatus } from './types.ts';
import type { PendingTool, Store } from './store.ts';
import type { Registry, Resolution, Tool, ToolArgs } from './types.ts';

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
        message: `需要审批后执行 ${toolName}\n参数：${JSON.stringify(args, null, 2)}\n审批编号：${approvalId}`,
    };
}

type ApprovalOutcome =
    | { kind: 'approved'; tool: Tool; args: ToolArgs; callId: string | null }
    | { kind: 'cancelled' }
    | { kind: 'failed'; error: string };

function resolution(input: string, expiresAt: string): Resolution {
    if (Date.parse(expiresAt) <= Date.now()) return 'expired';
    switch (String(input).trim().toLowerCase()) {
        case 'approve': case '批准': return 'approved';
        case 'deny': case '拒绝': return 'denied';
        default: throw new Error('审批只能是 approve 或 deny');
    }
}

export function resolveApproval(store: ApprovalStore, registry: Registry, run: Run, input: string): ApprovalOutcome {
    const runId = run.id;
    if (run.status !== RunStatus.WAITING_APPROVAL) throw new Error('没有待处理的审批');
    const approval = store.getPendingApproval(runId);
    if (!approval) throw new Error('没有待处理的审批');
    const decision = resolution(input, approval.expiresAt);
    const pending = run.pendingTool;
    if (decision === 'approved' && pending?.workspace && pending.workspace !== registry.workspace) {
        throw new Error('工作区已变化，请在原工作区审批');
    }

    // The conditional pending -> resolved update must succeed before any side effect.
    store.resolveApproval(approval.id, decision);
    store.addEvent(runId, EventType.APPROVAL_RESOLVED, { approvalId: approval.id, decision });
    if (decision !== 'approved') {
        const error = decision === 'expired' ? '审批已过期' : '用户拒绝了工具调用';
        store.updateRun(runId, { status: RunStatus.CANCELLED, error });
        return { kind: 'cancelled' };
    }

    const tool = registry.get(approval.toolName);
    if (!tool || argsHash(approval.args) !== approval.argsHash ||
        (pending && (pending.toolName !== tool.id || argsHash(pending.args) !== approval.argsHash))) {
        return { kind: 'failed', error: '审批参数校验失败，未执行工具' };
    }
    store.updateRun(runId, { status: RunStatus.RUNNING, pending_tool_json: null });
    return { kind: 'approved', tool, args: approval.args, callId: approval.callId };
}
