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
    signal?: AbortSignal;
    runId: string;
    sessionId: string;
    workspace: string;
}

export interface Tool extends ToolSpec {
    validate?(args: ToolArgs): void | Promise<void>;
    execute(args: ToolArgs, context: ToolContext): Promise<string>;
}

export interface Registry {
    readonly workspace: string;
    list(): ToolSpec[];
    get(id: string): Tool | null;
}

export interface ToolCall {
    callId: string;
    toolName: string;
    args: ToolArgs;
    // Preserve malformed JSON for the assistant transcript, but never dispatch it.
    invalidArguments?: string;
}
