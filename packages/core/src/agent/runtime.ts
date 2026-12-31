import { EventType } from './events.ts';
import { RunStatus, type RunResult } from './types.ts';
import type { Provider, StreamOptions } from '../models/provider.ts';
import type { Policy } from '../policy/types.ts';
import { errorMessage, nowIso } from '../shared.ts';
import type { Registry, Tool, ToolArgs } from '../tools/types.ts';
import { defaults } from '../config/settings.ts';
import { newId } from '../ids.ts';
import { agentLoop, type Resume } from './loop.ts';
import { dispatchBatch } from './executor.ts';
import { runJournal } from './journal.ts';
import { activeApproval, PendingApprovalError } from './pending.ts';
import { pendingCalls } from './messages.ts';
import { openApproval, resolveApproval } from '../policy/approval.ts';
import { PolicyEngine } from '../policy/engine.ts';

import type { PendingTool, RunRow, Store } from '../storage/store.ts';

export interface RuntimeOptions {
    store: Pick<Store, 'getRun' | 'createRun' | 'updateRun' | 'addMessage' | 'getMessages'
        | 'addEvent' | 'createApproval' | 'getPendingApproval' | 'getPendingApprovalForSession' | 'resolveApproval'>;
    model: Provider;
    stream?: StreamOptions;
    registry: Registry;
    policy?: Policy;
    maxSteps?: number;
    maxToolCalls?: number;
    approvalTtlMs?: number;
}

export class HarnessRuntime {
    readonly store: RuntimeOptions['store'];
    readonly model: Provider;
    readonly stream?: StreamOptions;
    readonly registry: Registry;
    readonly policy: Policy;
    readonly maxSteps: number;
    readonly maxToolCalls: number;
    readonly approvalTtlMs: number;

    constructor({ store, model, stream, registry, policy = new PolicyEngine(),
        maxSteps = defaults.agent.maxSteps, maxToolCalls = defaults.agent.maxToolCalls,
        approvalTtlMs = defaults.agent.approvalTtlMs }: RuntimeOptions) {
        this.store = store;
        this.model = model;
        this.stream = stream;
        this.registry = registry;
        this.policy = policy;
        this.maxSteps = maxSteps;
        this.maxToolCalls = maxToolCalls;
        this.approvalTtlMs = approvalTtlMs;
    }

    private requireRun(runId: string) {
        const run = this.store.getRun(runId);
        if (!run) throw new Error(`运行不存在 ${runId}`);
        return run;
    }

    async run(sessionId: string, input: string, options: { tools?: boolean } = {}): Promise<RunResult> {
        const pending = activeApproval(this.store, sessionId);
        if (pending) throw new PendingApprovalError(sessionId, pending);
        const run = {
            id: newId('run'), sessionId, input, status: RunStatus.RUNNING,
            step: 0, toolCalls: 0, createdAt: nowIso(),
        };
        this.store.createRun(run);
        this.store.addMessage({ sessionId, runId: run.id, role: 'user', content: input });
        this.store.addEvent(run.id, EventType.RUN_STARTED, { sessionId, input });
        return this.drive(this.requireRun(run.id), undefined, options.tools);
    }

    async continueRun(runId: string): Promise<RunResult> {
        const run = this.requireRun(runId);
        if (run.status !== RunStatus.RUNNING) return this.result(run);

        return this.drive(run);
    }

    private async drive(run: RunRow & { pendingTool?: PendingTool | null }, resume?: Resume, toolsEnabled = true): Promise<RunResult> {
        const { store, model, registry, policy } = this;
        const runId = run.id;
        const limits = this.limits(run.pendingTool?.limits);
        const journal = runJournal(store, run);
        const context = { runId, sessionId: run.session_id, workspace: registry.workspace, signal: this.stream?.signal };
        const executor = { journal, context, registry, policy, maxToolCalls: limits.maxToolCalls };
        const start = { step: run.step, toolCalls: run.tool_calls };
        const outcome = await agentLoop(start, {
            model, registry, toolsEnabled, stream: this.stream, ...limits, ...journal,
            dispatch: (calls, position, approved) => dispatchBatch(executor, calls, position, approved),
        }, resume);

        switch (outcome.kind) {
            case 'cancelled':
                store.updateRun(runId, { status: RunStatus.CANCELLED, pending_tool_json: null, error: '用户取消' });
                store.addEvent(runId, EventType.RUN_FINISHED, { status: RunStatus.CANCELLED, step: outcome.step, reason: '用户取消' });
                return this.result(this.requireRun(runId));
            case 'failed':
                return this.fail(runId, outcome.error);
            case 'approval':
                return this.requestApproval(runId, outcome.tool, outcome.call.args, outcome.step, outcome.call.callId, limits);
            case 'incomplete':
            case 'final':
                return this.finish(run, outcome.step, outcome.content, outcome.kind === 'incomplete' ? outcome.reason : undefined);
        }
    }

    private finish(run: RunRow, step: number, answer?: string, reason?: string): RunResult {
        const status = reason ? RunStatus.INCOMPLETE : RunStatus.SUCCEEDED;
        if (answer) this.store.addMessage({ sessionId: run.session_id, runId: run.id, role: 'assistant', content: answer });
        this.store.updateRun(run.id, { status, error: reason ?? null });
        this.store.addEvent(run.id, EventType.RUN_FINISHED, { status, step, reason });
        return { ...this.result(this.requireRun(run.id)), answer };
    }

    private limits(saved?: Pick<RuntimeOptions, 'maxSteps' | 'maxToolCalls'>) {
        return {
            maxSteps: Math.min(this.maxSteps, saved?.maxSteps ?? this.maxSteps),
            maxToolCalls: Math.min(this.maxToolCalls, saved?.maxToolCalls ?? this.maxToolCalls),
        };
    }

    async approve(runId: string, decision: string, expectedId?: string): Promise<RunResult> {
        const run = this.requireRun(runId);
        if (run.status !== RunStatus.WAITING_APPROVAL) throw new Error('没有待处理的审批');
        const [call, ...remaining] = pendingCalls(this.store.getMessages(run.session_id, runId));
        const outcome = resolveApproval(this.store, this.registry, run, decision, call, expectedId);
        if (outcome.kind !== 'approved') {
            const journal = runJournal(this.store, run);
            const code = outcome.kind === 'cancelled' ? outcome.code : 'INVALID_APPROVAL';
            if (call) journal.toolResult(call, { code, message: outcome.error, recoverable: false });
            journal.skip(remaining, outcome.error);
            return outcome.kind === 'cancelled' ? this.result(this.requireRun(runId)) : this.fail(runId, outcome.error);
        }

        return this.drive(run, { approved: outcome, remaining });
    }

    async requestApproval(runId: string, tool: Tool, args: ToolArgs, step: number, callId: string,
        limits = this.limits()): Promise<RunResult> {
        const pending = { toolName: tool.id, args, step, callId, limits, workspace: this.registry.workspace };
        const approval = openApproval(this.store, runId, pending, callId, this.approvalTtlMs);
        return { ...this.result(this.requireRun(runId)), ...approval };
    }

    fail(runId: string, error: unknown): RunResult {
        const message = errorMessage(error);
        this.store.updateRun(runId, { status: RunStatus.FAILED, pending_tool_json: null, error: message });
        this.store.addEvent(runId, EventType.RUN_FAILED, { error: message });
        return { ...this.result(this.requireRun(runId)), error: message };
    }

    result(run: RunRow): RunResult {
        return {
            runId: run.id, sessionId: run.session_id, status: run.status,
            step: Number(run.step), toolCalls: Number(run.tool_calls), error: run.error ?? null,
        };
    }
}
