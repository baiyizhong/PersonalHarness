import { errorMessage, nowIso, EventType, RunStatus } from './types.ts';
import { newId } from './ids.ts';
import { agentLoop } from './loop.ts';
import { prepareTool, executeTool } from './executor.ts';
import { openApproval, resolveApproval } from './approval.ts';
import { PolicyEngine } from './policy.ts';

import type { Policy, Provider, Registry, RunResult, Tool, ToolArgs } from './types.ts';
import type { RunRow, Store } from './store.ts';

export interface RuntimeOptions {
    store: Pick<Store, 'getRun' | 'createRun' | 'updateRun' | 'addMessage' | 'getMessages'
        | 'addEvent' | 'createApproval' | 'getPendingApproval' | 'resolveApproval'>;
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

    constructor({ store, model, registry, policy = new PolicyEngine(), maxSteps = 8, maxToolCalls = 12, approvalTtlMs = 10 * 60_000 }: RuntimeOptions) {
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

        const { store, model, registry, maxSteps } = this;
        const sessionId = run.session_id;
        const start = { step: Number(run.step), toolCalls: Number(run.tool_calls) };
        const outcome = await agentLoop(start, {
            model, registry, maxSteps,
            beginStep(step) {
                const messages = store.getMessages(sessionId);
                store.updateRun(runId, { step });
                store.addEvent(runId, EventType.MODEL_REQUESTED, { step });
                return messages;
            },
            onResponse(step, { kind, model, usage, rateLimitRetries }) {
                store.addEvent(runId, EventType.MODEL_RESPONDED, { step, kind, model, usage, rateLimitRetries });
            },
            prepareTool: (call, position) => prepareTool(this, { runId, sessionId }, call, position),
            executeTool: (tool, call) => this.executeTool(runId, tool, call.args, sessionId, call.callId),
        });

        switch (outcome.kind) {
            case 'failed':
                return this.fail(runId, outcome.error);
            case 'approval':
                return this.requestApproval(runId, outcome.tool, outcome.call.args, outcome.step, outcome.call.callId);
            case 'final':
                store.addMessage({ sessionId, runId, role: 'assistant', content: outcome.content });
                store.updateRun(runId, { status: RunStatus.SUCCEEDED });
                store.addEvent(runId, EventType.RUN_FINISHED, { status: RunStatus.SUCCEEDED, step: outcome.step });
                return { ...this.result(this.requireRun(runId)), answer: outcome.content };
        }
    }

    async approve(runId: string, decision: string): Promise<RunResult> {
        const run = this.requireRun(runId);
        const outcome = resolveApproval(this.store, this.registry, run, decision);
        if (outcome.kind === 'cancelled') return this.result(this.requireRun(runId));
        if (outcome.kind === 'failed') return this.fail(runId, outcome.error);

        const result = await this.executeTool(runId, outcome.tool, outcome.args, run.session_id, outcome.callId);
        if (!result.ok) return this.fail(runId, result.error);
        return this.continueRun(runId);
    }

    async requestApproval(runId: string, tool: Tool, args: ToolArgs, step: number, callId: string): Promise<RunResult> {
        const pending = { toolName: tool.id, args, step, workspace: this.registry.workspace };
        const approval = openApproval(this.store, runId, pending, callId, this.approvalTtlMs);
        return { ...this.result(this.requireRun(runId)), ...approval };
    }

    async executeTool(runId: string, tool: Tool, args: ToolArgs, sessionId: string, callId: string | null) {
        return executeTool(this.store, { runId, sessionId, workspace: this.registry.workspace }, tool, args, callId);
    }

    fail(runId: string, error: unknown): RunResult {
        const message = errorMessage(error);
        this.store.updateRun(runId, { status: RunStatus.FAILED, error: message });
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
