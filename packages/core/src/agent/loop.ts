import type { Decision, Message, Provider, Registry, Tool, ToolCall } from '../types.ts';

export type Position = { step: number; toolCalls: number };
type Failure = { kind: 'failed'; error: unknown };
type Pause = { kind: 'approval'; step: number; tool: Tool; call: ToolCall };
export type BatchResult = Failure | Pause | { kind: 'done'; toolCalls: number };
type LoopResult = Failure | Pause
    | { kind: 'final'; step: number; content: string }
    | { kind: 'incomplete'; step: number; reason: string; content?: string };

interface LoopOptions {
    model: Provider;
    registry: Pick<Registry, 'list'>;
    maxSteps: number;
    maxToolCalls: number;
    beginStep(step: number): readonly Message[];
    onResponse(step: number, decision: Decision): void;
    recordCalls(calls: ToolCall[]): void;
    skip(calls: ToolCall[], reason: string): void;
    dispatch(calls: ToolCall[], position: Position): Promise<BatchResult>;
}

export async function agentLoop(
    { step, toolCalls }: Position, options: LoopOptions, remaining: ToolCall[] = [],
): Promise<LoopResult> {
    // Resume the unexecuted suffix before asking the model for another decision.
    while (true) {
        if (remaining.length) {
            const batch = await options.dispatch(remaining, { step, toolCalls });
            if (batch.kind !== 'done') return batch;
            toolCalls = batch.toolCalls;
        }
        if (step >= options.maxSteps) return { kind: 'incomplete', step, reason: '已达到最大步骤' };

        step++;
        const reason = step === options.maxSteps ? '已到最后一步，达到最大步骤限制'
            : toolCalls >= options.maxToolCalls ? '已用完工具调用预算' : undefined;
        const messages = options.beginStep(step);
        let decision: Decision;
        try {
            decision = await options.model.decide(messages, reason ? [] : options.registry.list(), reason);
        } catch (error) {
            return { kind: 'failed', error };
        }
        options.onResponse(step, decision);
        if (decision.kind === 'final') {
            return reason ? { kind: 'incomplete', step, reason, content: decision.content }
                : { kind: 'final', step, content: decision.content };
        }

        remaining = decision.kind === 'tool_calls' ? decision.calls : [decision];
        const ids = remaining.map(call => call.callId);
        if (!ids.length || ids.some(id => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) {
            return { kind: 'failed', error: '工具调用 ID 缺失或重复，整批未执行' };
        }
        options.recordCalls(remaining);
        // A provider can ignore the empty tool list. The runtime still owns the limit.
        if (reason) {
            options.skip(remaining, reason);
            return { kind: 'incomplete', step, reason };
        }
    }
}
