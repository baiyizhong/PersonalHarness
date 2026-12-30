import type { ToolArgs, ToolCall } from '../tools/types.ts';

export const RunStatus = Object.freeze({
    RUNNING: 'running',
    WAITING_APPROVAL: 'waiting_approval',
    SUCCEEDED: 'succeeded',
    FAILED: 'failed',
    INCOMPLETE: 'incomplete',
    CANCELLED: 'cancelled',
});
export type RunStatus = typeof RunStatus[keyof typeof RunStatus];

export interface Session {
    alias: string;
    id: string;
    title: string | null;
    updatedAt: string;
    pending: 0 | 1;
}

export interface Message {
    toolCalls?: ToolCall[];
    role: 'user' | 'assistant' | 'tool';
    content: string;
    toolCallId: string | null;
    toolName: string | null;
    toolArgs: ToolArgs | null;
}

export type NewMessage = Pick<Message, 'role' | 'content'> & Partial<Message> & {
    sessionId: string;
    runId?: string;
};

export interface RunResult {
    runId: string;
    sessionId: string;
    status: RunStatus;
    step: number;
    toolCalls: number;
    error: string | null;
    answer?: string;
    approvalId?: string;
    message?: string;
}
