export const RunStatus = Object.freeze({
    RUNNING: 'running',
    WAITING_APPROVAL: 'waiting_approval',
    SUCCEEDED: 'succeeded',
    FAILED: 'failed',
    INCOMPLETE: 'incomplete',
    CANCELLED: 'cancelled',
});

export const EventType = Object.freeze({
    RUN_STARTED: 'RUN_STARTED',
    MODEL_REQUESTED: 'MODEL_REQUESTED',
    MODEL_RESPONDED: 'MODEL_RESPONDED',
    TOOL_REQUESTED: 'TOOL_REQUESTED',
    POLICY_EVALUATED: 'POLICY_EVALUATED',
    APPROVAL_REQUESTED: 'APPROVAL_REQUESTED',
    APPROVAL_RESOLVED: 'APPROVAL_RESOLVED',
    TOOL_FINISHED: 'TOOL_FINISHED',
    RUN_FINISHED: 'RUN_FINISHED',
    RUN_FAILED: 'RUN_FAILED',
});

export function nowIso() {
    return new Date().toISOString();
}

export type RunStatus = typeof RunStatus[keyof typeof RunStatus];
export type EventType = typeof EventType[keyof typeof EventType];
export type ToolArgs = Record<string, unknown>;
export type Risk = 'read' | 'write' | 'external';

export interface ToolSchema {
    type: 'object';
    required?: string[];
    properties: Record<string, { type: 'string' | 'number'; maxLength?: number }>;
    additionalProperties?: boolean;
}

export interface ToolSpec {
    id: string;
    description: string;
    risk: Risk;
    requiresApproval: boolean;
    schema: ToolSchema;
}

export interface ToolContext {
    runId: string;
    sessionId: string;
    workspace: string;
}

export interface Tool extends ToolSpec {
    validate?(args: ToolArgs): void;
    execute(args: ToolArgs, context: ToolContext): Promise<string>;
}

export interface Registry {
    readonly workspace: string;
    list(): ToolSpec[];
    get(id: string): Tool | null;
}

export interface PolicyDecision {
    decision: 'allow' | 'approval_required' | 'deny';
    reason: string;
}

export interface Policy {
    evaluate(tool: ToolSpec, args: ToolArgs): PolicyDecision;
}

export interface Session {
    id: string;
    title: string | null;
    updatedAt: string;
    pending: 0 | 1;
}

export interface ToolCall {
    callId: string;
    toolName: string;
    args: ToolArgs;
    // Preserve malformed JSON for the assistant transcript, but never dispatch it.
    invalidArguments?: string;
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

export interface ResponseInfo {
    rateLimitRetries?: number;
    model?: string;
    usage?: { input: number; output: number; total: number };
}

export type Decision = ResponseInfo & (
    | { kind: 'final'; content: string }
    | ({ kind: 'tool_call' } & ToolCall)
    | { kind: 'tool_calls'; calls: ToolCall[] });

export interface Provider {
    decide(messages: readonly Message[], tools: readonly ToolSpec[], finishReason?: string): Promise<Decision>;
}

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

export type Resolution = 'approved' | 'denied' | 'expired';

export interface EventPayloads {
    RUN_STARTED: { sessionId: string; input: string };
    MODEL_REQUESTED: { step: number };
    MODEL_RESPONDED: ResponseInfo & { step: number; kind: Decision['kind'] };
    TOOL_REQUESTED: { callId?: string; step: number; toolName: string; args: ToolArgs; risk: Risk };
    POLICY_EVALUATED: PolicyDecision & { step: number; toolName: string };
    APPROVAL_REQUESTED: { approvalId: string; toolName: string; args: ToolArgs; expiresAt: string };
    APPROVAL_RESOLVED: { approvalId: string; decision: Resolution };
    TOOL_FINISHED: { toolName: string; callId?: string | null; code?: string; recoverable?: boolean } & ({ ok: true; result: string } | { ok: false; error: string });
    RUN_FINISHED: { status: RunStatus; step: number; reason?: string };
    RUN_FAILED: { error: string };
}

// Preserve the v0.1 JSON fields while allowing callers to narrow payload by event type.
export type HarnessEvent = {
    [K in EventType]: {
        id: number;
        type: K;
        payload: EventPayloads[K];
        payloadJson: string;
        createdAt: string;
    }
}[EventType];

export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
