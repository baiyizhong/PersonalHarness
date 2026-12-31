import type { Message } from './types.ts';
import type { Decision, Provider, StreamOptions } from '../models/provider.ts';
import type { Registry, Tool, ToolCall } from '../tools/types.ts';
export type Position = { step: number; toolCalls: number };
type Cancelled = { kind: 'cancelled'; step: number };
type Failure = { kind: 'failed'; error: unknown };
export type ApprovedCall = { tool: Tool; call: ToolCall };
export type Resume = { approved: ApprovedCall; remaining: ToolCall[] };
type Pause = { kind: 'approval'; step: number } & ApprovedCall;
export type BatchResult = Cancelled | Failure | Pause | { kind: 'done'; toolCalls: number };
type LoopResult = Cancelled | Failure | Pause
    | { kind: 'final'; step: number; content: string }
    | { kind: 'incomplete'; step: number; reason: string; content?: string };

interface LoopOptions {
    model: Provider;
    stream?: StreamOptions;
    toolsEnabled?: boolean;
    registry: Pick<Registry, 'list'>;
    maxSteps: number;
    maxToolCalls: number;
    beginStep(step: number): readonly Message[];
    onResponse(step: number, decision: Decision): void;
    recordCalls(calls: ToolCall[]): void;
    skip(calls: ToolCall[], reason: string): void;
    dispatch(calls: ToolCall[], position: Position, approved?: ApprovedCall): Promise<BatchResult>;
}

export async function agentLoop(
    { step, toolCalls }: Position, options: LoopOptions, resume?: Resume,
): Promise<LoopResult> {
    // The approved call already occupies a tool slot. Only a stricter limit can invalidate it.
    if (resume) {
        const { approved, remaining } = resume;
        if (step >= options.maxSteps || toolCalls > options.maxToolCalls) {
            const reason = '审批恢复时已达到最大步骤或超过工具调用预算';
            options.skip([approved.call, ...remaining], reason);
            return { kind: 'incomplete', step, reason };
        }
        const batch = await options.dispatch(remaining, { step, toolCalls }, approved);
        if (batch.kind !== 'done') return batch;
        toolCalls = batch.toolCalls;
    }

    const signal = options.stream?.signal;
    while (true) {
        if (signal?.aborted) return { kind: 'cancelled', step };
        if (step >= options.maxSteps) return { kind: 'incomplete', step, reason: '已达到最大步骤' };

        step++;
        const reason = step === options.maxSteps ? '已到最后一步，达到最大步骤限制'
            : toolCalls >= options.maxToolCalls ? '已用完工具调用预算' : undefined;
        const messages = options.beginStep(step);
        let decision: Decision;
        try {
            const tools = reason || options.toolsEnabled === false ? [] : options.registry.list();
            decision = await options.model.decide(messages, tools, reason, options.stream);
            options.stream?.onStepEnd?.();
        } catch (error) {
            if (signal?.aborted) return { kind: 'cancelled', step };
            return { kind: 'failed', error };
        }
        if (signal?.aborted) return { kind: 'cancelled', step };
        options.onResponse(step, decision);
        if (decision.kind === 'final') {
            return reason ? { kind: 'incomplete', step, reason, content: decision.content }
                : { kind: 'final', step, content: decision.content };
        }

        const calls = decision.kind === 'tool_calls' ? decision.calls : [decision];
        const ids = calls.map(call => call.callId);
        if (!ids.length || ids.some(id => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) {
            return { kind: 'failed', error: '工具调用 ID 缺失或重复，整批未执行' };
        }
        options.recordCalls(calls);
        // A provider can ignore the empty tool list. The runtime still owns the limit.
        if (reason || options.toolsEnabled === false) {
            const stop = reason ?? '纯对话模式禁止调用工具';
            options.skip(calls, stop);
            return { kind: 'incomplete', step, reason: stop };
        }
        const batch = await options.dispatch(calls, { step, toolCalls });
        if (batch.kind !== 'done') return batch;
        toolCalls = batch.toolCalls;
    }
}
