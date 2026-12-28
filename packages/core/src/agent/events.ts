import type { Decision, ResponseInfo } from '../models/provider.ts';
import type { PolicyDecision, Resolution } from '../policy/types.ts';
import type { Risk, ToolArgs } from '../tools/types.ts';
import type { RunStatus } from './types.ts';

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
export type EventType = typeof EventType[keyof typeof EventType];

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
