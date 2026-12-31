import { createInterface } from 'node:readline/promises';
import type { ApprovalPreview, HarnessRuntime, Store, ToolArgs } from '@personal-harness/core';

type Pending = ApprovalPreview & { args: ToolArgs };

function quote(value: unknown, indent?: number) {
    return JSON.stringify(value, null, indent).replace(/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,
        char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function summary(session: string, pending: Pending) {
    const { path, content } = pending.args;
    const preview = typeof content === 'string' ? content : JSON.stringify(pending.args);
    const chars = Array.from(preview);
    const target = /^[a-zA-Z0-9_.-]+$/.test(session) && !session.startsWith('run_') && session !== '--session'
        ? session : pending.runId;
    return [
        '待审批会话 ' + quote(session) + '  ' + pending.runId,
        '工具 ' + quote(pending.toolName) + (typeof path === 'string' ? '  路径 ' + quote(path) : ''),
        '摘要 ' + quote(chars.slice(0, 100).join('')) + (chars.length > 100 ? '…（已截断）' : ''),
        '到期 ' + pending.expiresAt,
        '查看完整参数和处理操作  ph approve ' + target,
        '批准  ph approve ' + target + ' approve',
        '拒绝  ph approve ' + target + ' deny',
    ].join('\n');
}

export async function handleApproval(store: Store, runtime: HarnessRuntime, args: string[]) {
    const explicitSession = args[0] === '--session';
    const [target, choice, ...extra] = explicitSession ? args.slice(1) : args;
    if (!target?.trim()) throw new Error('缺少 sessionId 或 runId');
    if (extra.length) throw new Error('审批参数过多');
    const bySession = explicitSession || !target.startsWith('run_');
    const pending = bySession ? store.getPendingApprovalForSession(target) : store.getPendingApproval(target);
    if (!pending) throw new Error('没有待处理的审批');
    const run = store.getRun(pending.runId);
    if (!run) throw new Error('审批对应的运行不存在');
    // Pin the decision to the approval shown, even if another CLI advances the run.
    const expired = !(Date.parse(pending.expiresAt) > Date.now());
    const action = choice ?? (expired ? 'deny' : await confirm(run.session_id, pending, runtime.stream?.signal));
    return runtime.approve(pending.runId, action, pending.id);
}

async function confirm(session: string, pending: Pending, signal?: AbortSignal) {
    if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('非交互终端请明确指定 approve 或 deny');
    const ui = createInterface({ input: process.stdin, output: process.stderr });
    const interrupt = new AbortController();
    ui.once('SIGINT', () => interrupt.abort());
    const stop = signal ? AbortSignal.any([signal, interrupt.signal]) : interrupt.signal;
    try {
        console.error(summary(session, pending));
        while (true) {
            const answer = (await ui.question('[Y] 批准  [N] 拒绝  [V] 完整参数  [Q] 保留待审批 > ', { signal: stop })).trim().toLowerCase();
            if (answer === 'y') return 'approve';
            if (answer === 'n') return 'deny';
            if (answer === 'q') throw new Error('未作决定，已保留待审批操作');
            if (answer === 'v') console.error(quote(pending.args, 2));
        }
    } catch (error) {
        if (stop.aborted) throw new Error('未作决定，已保留待审批操作');
        throw error;
    } finally {
        ui.close();
    }
}
