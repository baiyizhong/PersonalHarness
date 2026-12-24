import { errorMessage, EventType } from '../types.ts';
import { ToolAccessError, validateArgs } from '../tools/validation.ts';
import type { BatchResult, Position } from './loop.ts';
import type { Store } from '../store.ts';
import type { Policy, Registry, Tool, ToolCall, ToolContext } from '../types.ts';

type Sink = Pick<Store, 'addMessage' | 'addEvent'>;
interface DispatchOptions {
    store: Sink & Pick<Store, 'updateRun'>;
    registry: Registry;
    policy: Policy;
    maxToolCalls: number;
}

type Problem = { code: string; message: string; recoverable: boolean };
type CallRef = { toolName: string; callId: string | null };
type Run = Pick<ToolContext, 'runId' | 'sessionId'>;

// Tool errors belong in both the model transcript and the event log. Never retry a write here.
export function recordError(store: Sink, { runId, sessionId }: Run, { toolName, callId }: CallRef, problem: Problem) {
    const content = JSON.stringify({ isError: true, ...problem });
    store.addMessage({ runId, sessionId, role: 'tool', toolName, toolCallId: callId, content });
    store.addEvent(runId, EventType.TOOL_FINISHED, {
        toolName, callId, ok: false, error: problem.message, code: problem.code, recoverable: problem.recoverable,
    });
}

export function skipCalls(store: Sink, run: Run, calls: ToolCall[], reason: string) {
    for (const call of calls) {
        recordError(store, run, call, { code: 'SKIPPED', message: '未执行。' + reason, recoverable: false });
    }
}

// Both approved and automatic calls pass through this single execution path.
export async function executeTool(store: Sink, context: ToolContext, tool: Tool, call: ToolCall): Promise<Problem | undefined> {
    let value: string;
    try {
        value = await tool.execute(call.args, context);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        const denied = error instanceof ToolAccessError || code === 'EACCES' || code === 'EPERM';
        return {
            code: denied ? 'ACCESS_DENIED' : 'TOOL_ERROR',
            message: `工具 ${tool.id} 执行失败：${errorMessage(error)}`,
            recoverable: !denied && tool.risk === 'read' && !tool.requiresApproval,
        };
    }
    // Persistence errors must never be misclassified as a failed tool and trigger another execution.
    const { runId, sessionId } = context;
    store.addMessage({ runId, sessionId, role: 'tool', content: value, toolCallId: call.callId, toolName: tool.id });
    store.addEvent(runId, EventType.TOOL_FINISHED, { toolName: tool.id, callId: call.callId, ok: true, result: value });
    return undefined;
}

async function dispatchOne(
    { store, registry, policy }: DispatchOptions, run: Run, call: ToolCall, step: number,
): Promise<Problem | { kind: 'approval'; tool: Tool } | undefined> {
    const { args, callId, toolName } = call;
    const tool = registry.get(toolName);
    if (!tool) return { code: 'UNKNOWN_TOOL', message: '未知工具 ' + toolName, recoverable: true };
    try {
        if (call.invalidArguments !== undefined) throw new Error('模型工具参数必须是合法的 JSON 对象');
        validateArgs(tool.schema, args);
        tool.validate?.(args);
    } catch (error) {
        return { code: 'INVALID_ARGUMENTS', message: errorMessage(error), recoverable: true };
    }
    store.addEvent(run.runId, EventType.TOOL_REQUESTED, { step, toolName, callId, args, risk: tool.risk });
    let policyResult;
    try {
        policyResult = policy.evaluate(tool, args);
    } catch (error) {
        return { code: 'POLICY_ERROR', message: errorMessage(error), recoverable: false };
    }
    const { decision, reason } = policyResult;
    store.addEvent(run.runId, EventType.POLICY_EVALUATED, { step, toolName, decision, reason });
    if (decision === 'approval_required') return { kind: 'approval', tool };
    if (decision !== 'allow') return { code: 'POLICY_DENIED', message: reason, recoverable: false };
    return executeTool(store, { ...run, workspace: registry.workspace }, tool, call);
}

export async function dispatchBatch(
    options: DispatchOptions, run: Run, calls: ToolCall[], { step, toolCalls }: Position,
): Promise<BatchResult> {
    const { store } = options;
    for (const [index, call] of calls.entries()) {
        if (toolCalls >= options.maxToolCalls) {
            skipCalls(store, run, calls.slice(index), '已用完工具调用预算');
            break;
        }
        toolCalls++;
        store.updateRun(run.runId, { tool_calls: toolCalls });
        const issue = await dispatchOne(options, run, call, step);
        if (!issue) continue;
        if ('kind' in issue) return { ...issue, step, call };
        recordError(store, run, call, issue);
        if (!issue.recoverable) {
            skipCalls(store, run, calls.slice(index + 1), issue.message);
            return { kind: 'failed', error: issue.message };
        }
    }
    return { kind: 'done', toolCalls };
}
