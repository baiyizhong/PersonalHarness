import { defaults } from '../config/settings.ts';
import { errorMessage, nowIso, EventType, RunStatus } from '../types.ts';
import { newId } from '../ids.ts';
import { agentLoop } from './loop.ts';
import { dispatchBatch, executeTool, recordError, skipCalls } from './executor.ts';
import { callMessage, pairedHistory, pendingCalls } from './messages.ts';
import { openApproval, resolveApproval } from '../policy/approval.ts';
import { PolicyEngine } from '../policy/engine.ts';

import type { Policy, Provider, Registry, RunResult, Tool, ToolArgs, ToolCall } from '../types.ts';
import type { RunRow, Store } from '../store.ts';

export interface RuntimeOptions {
    store: Pick<Store, 'getRun' | 'createRun' | 'updateRun' | 'addMessage' | 'getMessages'
        | 'addEvent' | 'createApproval' | 'getPendingApproval' | 'getPendingApprovalForSession' | 'resolveApproval'>;
    model: Provider;
    registry: Registry;
    policy?: Policy;
    maxSteps?: number;
    maxToolCalls?: number;
    approvalTtlMs?: number;
}

export class HarnessRuntime {
    readonly store: RuntimeOptions['store'];
    readonly model: Provider;
    readonly registry: Registry;
    readonly policy: Policy;
    readonly maxSteps: number;
    readonly maxToolCalls: number;
    readonly approvalTtlMs: number;

    constructor({ store, model, registry, policy = new PolicyEngine(),
        maxSteps = defaults.agent.maxSteps, maxToolCalls = defaults.agent.maxToolCalls,
        approvalTtlMs = defaults.agent.approvalTtlMs }: RuntimeOptions) {
        this.store = store;
        this.model = model;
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

    async run(sessionId: string, input: string): Promise<RunResult> {
        const pending = this.store.getPendingApprovalForSession(sessionId);
        if (pending) throw new Error('请先处理当前会话的待审批操作 ' + pending.runId);
        const run = {
            id: newId('run'), sessionId, input, status: RunStatus.RUNNING,
            step: 0, toolCalls: 0, createdAt: nowIso(),
        };
        this.store.createRun(run);
        this.store.addMessage({ sessionId, runId: run.id, role: 'user', content: input });
        this.store.addEvent(run.id, EventType.RUN_STARTED, { sessionId, input });
        return this.continueRun(run.id);
    }

    async continueRun(runId: string): Promise<RunResult> {
        const run = this.requireRun(runId);
        if (run.status !== RunStatus.RUNNING) return this.result(run);

        return this.drive(run, []);
    }

    private async drive(run: RunRow, remaining: ToolCall[], limits = this.limits()): Promise<RunResult> {
        const { store, model, registry } = this;
        const { maxSteps, maxToolCalls } = limits;
        const runId = run.id;
        const sessionId = run.session_id;
        const ref = { runId, sessionId };
        const start = { step: Number(run.step), toolCalls: Number(run.tool_calls) };
        const outcome = await agentLoop(start, {
            model, registry, maxSteps, maxToolCalls,
            beginStep(step) {
                const messages = pairedHistory(store.getMessages(sessionId));
                store.updateRun(runId, { step });
                store.addEvent(runId, EventType.MODEL_REQUESTED, { step });
                return messages;
            },
            onResponse(step, { kind, model, usage, rateLimitRetries }) {
                store.addEvent(runId, EventType.MODEL_RESPONDED, { step, kind, model, usage, rateLimitRetries });
            },
            recordCalls(calls) {
                store.addMessage({ ...ref, role: 'assistant', content: '', ...callMessage(calls) });
            },
            skip: (calls, reason) => skipCalls(store, ref, calls, reason),
            dispatch: (calls, position) => dispatchBatch({ store, registry, policy: this.policy, maxToolCalls }, ref, calls, position),
        }, remaining);

        switch (outcome.kind) {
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

    async approve(runId: string, decision: string): Promise<RunResult> {
        const run = this.requireRun(runId);
        if (run.status !== RunStatus.WAITING_APPROVAL) throw new Error('没有待处理的审批');
        const ref = { runId, sessionId: run.session_id };
        const [call, ...remaining] = pendingCalls(this.store.getMessages(run.session_id, runId));
        const outcome = resolveApproval(this.store, this.registry, run, decision, call);
        if (outcome.kind !== 'approved') {
            const code = outcome.kind === 'cancelled' ? outcome.code : 'INVALID_APPROVAL';
            if (call) recordError(this.store, ref, call, { code, message: outcome.error, recoverable: false });
            skipCalls(this.store, ref, remaining, outcome.error);
            return outcome.kind === 'cancelled' ? this.result(this.requireRun(runId)) : this.fail(runId, outcome.error);
        }

        // v0.2.0 could leave an approval on the final step. Approval cannot extend a budget.
        const limits = this.limits(run.pendingTool?.limits);
        if (run.step >= limits.maxSteps || run.tool_calls > limits.maxToolCalls) {
            const reason = '审批恢复时已达到最大步骤或超过工具调用预算';
            skipCalls(this.store, ref, [outcome.call, ...remaining], reason);
            return this.finish(run, run.step, undefined, reason);
        }
        const context = { ...ref, workspace: this.registry.workspace };
        const problem = await executeTool(this.store, context, outcome.tool, outcome.call);
        if (problem) {
            recordError(this.store, ref, outcome.call, { ...problem, recoverable: false });
            skipCalls(this.store, ref, remaining, problem.message);
            return this.fail(runId, problem.message);
        }
        return this.drive(this.requireRun(runId), remaining, limits);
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
