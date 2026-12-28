import { EventType } from './events.ts';
import type { Decision } from '../models/provider.ts';
import type { PolicyDecision } from '../policy/types.ts';
import type { Risk, ToolCall } from '../tools/types.ts';
import type { RunRow, Store } from '../storage/store.ts';
import { callMessage, pairedHistory } from './messages.ts';

type JournalStore = Pick<Store, 'addMessage' | 'addEvent' | 'updateRun' | 'getMessages'>;
export type ToolProblem = { code: string; message: string; recoverable: boolean };

// Bind every message and event to the same run. Only the prompt reads the full session.
export function runJournal(store: JournalStore, { id: runId, session_id: sessionId }: RunRow) {
    const ref = { runId, sessionId };

    function toolResult({ toolName, callId }: ToolCall, result: string | ToolProblem) {
        const content = typeof result === 'string' ? result : JSON.stringify({ isError: true, ...result });
        store.addMessage({ ...ref, role: 'tool', toolName, toolCallId: callId, content });
        store.addEvent(runId, EventType.TOOL_FINISHED, typeof result === 'string'
            ? { toolName, callId, ok: true, result }
            : { toolName, callId, ok: false, error: result.message, code: result.code, recoverable: result.recoverable });
    }

    return {
        beginStep(step: number) {
            const messages = pairedHistory(store.getMessages(sessionId));
            store.updateRun(runId, { step });
            store.addEvent(runId, EventType.MODEL_REQUESTED, { step });
            return messages;
        },
        onResponse(step: number, { kind, model, usage, rateLimitRetries }: Decision) {
            store.addEvent(runId, EventType.MODEL_RESPONDED, { step, kind, model, usage, rateLimitRetries });
        },
        recordCalls(calls: ToolCall[]) {
            store.addMessage({ ...ref, role: 'assistant', content: '', ...callMessage(calls) });
        },
        countTool(toolCalls: number) {
            store.updateRun(runId, { tool_calls: toolCalls });
        },
        toolRequested(step: number, { toolName, callId, args }: ToolCall, risk: Risk) {
            store.addEvent(runId, EventType.TOOL_REQUESTED, { step, toolName, callId, args, risk });
        },
        policyEvaluated(step: number, toolName: string, { decision, reason }: PolicyDecision) {
            store.addEvent(runId, EventType.POLICY_EVALUATED, { step, toolName, decision, reason });
        },
        toolResult,
        skip(calls: ToolCall[], reason: string) {
            for (const call of calls) {
                toolResult(call, { code: 'SKIPPED', message: '未执行。' + reason, recoverable: false });
            }
        },
    };
}

export type RunJournal = ReturnType<typeof runJournal>;
