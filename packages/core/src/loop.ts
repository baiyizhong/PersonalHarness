import type { Decision, Message, Provider, Registry, Tool } from './types.ts';

export type ToolCall = Extract<Decision, { kind: 'tool_call' }>;
export type Position = { step: number; toolCalls: number };

type Failure = { kind: 'failed'; error: unknown };
export type PreparedTool = { kind: 'allow' | 'approval'; tool: Tool } | Failure;
export type ExecutionResult = { ok: true; value: string } | { ok: false; error: Error };
type LoopResult =
    | { kind: 'final'; step: number; content: string }
    | { kind: 'approval'; step: number; tool: Tool; call: ToolCall }
    | Failure;

interface LoopOptions {
    model: Provider;
    registry: Pick<Registry, 'list'>;
    maxSteps: number;
    beginStep(step: number): readonly Message[];
    onResponse(step: number, decision: Decision): void;
    prepareTool(call: ToolCall, position: Position): PreparedTool;
    executeTool(tool: Tool, call: ToolCall): Promise<ExecutionResult>;
}

// The starting position includes any tool already counted before an approval pause.
export async function agentLoop(start: Position, options: LoopOptions): Promise<LoopResult> {
    let toolCalls = start.toolCalls;
    for (let step = start.step + 1; step <= options.maxSteps; step++) {
        const messages = options.beginStep(step);
        let decision: Decision;
        try {
            decision = await options.model.decide(messages, options.registry.list());
        } catch (error) {
            return { kind: 'failed', error };
        }
        options.onResponse(step, decision);
        if (decision.kind === 'final') return { kind: 'final', step, content: decision.content };

        toolCalls++;
        const prepared = options.prepareTool(decision, { step, toolCalls });
        if (prepared.kind === 'failed') return prepared;
        if (prepared.kind === 'approval') return { kind: 'approval', step, tool: prepared.tool, call: decision };

        const result = await options.executeTool(prepared.tool, decision);
        if (!result.ok) return { kind: 'failed', error: result.error };
    }
    return { kind: 'failed', error: '超过最大步骤 ' + options.maxSteps };
}
