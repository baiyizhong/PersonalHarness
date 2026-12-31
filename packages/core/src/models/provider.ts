import type { Message } from '../agent/types.ts';
import type { ToolCall, ToolSpec } from '../tools/types.ts';

export interface ResponseInfo {
    rateLimitRetries?: number;
    model?: string;
    usage?: { input: number; output: number; total: number };
}

export type Decision = ResponseInfo & (
    | { kind: 'final'; content: string }
    | ({ kind: 'tool_call' } & ToolCall)
    | { kind: 'tool_calls'; calls: ToolCall[] });

export interface StreamOptions {
    onText(text: string): void | Promise<void>;
    onStepEnd?(): void;
    signal?: AbortSignal;
}

export interface Provider {
    decide(messages: readonly Message[], tools: readonly ToolSpec[], finishReason?: string, stream?: StreamOptions): Promise<Decision>;
}
