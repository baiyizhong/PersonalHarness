import { errorMessage, EventType } from './types.ts';
import { validateArgs } from './tools.ts';
import type { ExecutionResult, Position, PreparedTool, ToolCall } from './loop.ts';
import type { Store } from './store.ts';
import type { Policy, Registry, Tool, ToolArgs, ToolContext } from './types.ts';

type ExecutionStore = Pick<Store, 'addMessage' | 'addEvent'>;

interface DispatchOptions {
    store: ExecutionStore & Pick<Store, 'updateRun'>;
    registry: Registry;
    policy: Policy;
    maxToolCalls: number;
}

export function prepareTool(
    { store, registry, policy, maxToolCalls }: DispatchOptions, { runId, sessionId }: Pick<ToolContext, 'runId' | 'sessionId'>,
    call: ToolCall, { step, toolCalls }: Position,
): PreparedTool {
    const { args, callId, toolName } = call;
    const tool = registry.get(toolName);
    if (!tool) return { kind: 'failed', error: '未知工具 ' + toolName };
    try {
        validateArgs(tool.schema, args);
    } catch (error) {
        return { kind: 'failed', error };
    }

    if (toolCalls > maxToolCalls) return { kind: 'failed', error: '超过工具调用预算' };
    store.updateRun(runId, { tool_calls: toolCalls });
    store.addEvent(runId, EventType.TOOL_REQUESTED, { step, toolName: tool.id, args, risk: tool.risk });
    store.addMessage({ runId, sessionId, role: 'assistant', content: '', toolCallId: callId, toolName: tool.id, toolArgs: args });
    const { decision, reason } = policy.evaluate(tool, args);
    store.addEvent(runId, EventType.POLICY_EVALUATED, { step, toolName: tool.id, decision, reason });
    if (decision === 'deny') return { kind: 'failed', error: reason };
    return { kind: decision === 'approval_required' ? 'approval' : 'allow', tool };
}

// Approved calls resume here, after the request and policy decision have already been recorded.
export async function executeTool(
    store: ExecutionStore, context: ToolContext, tool: Tool, args: ToolArgs, callId: string | null,
): Promise<ExecutionResult> {
    const { runId, sessionId } = context;
    try {
        const value = await tool.execute(args, context);
        store.addMessage({ runId, sessionId, role: 'tool', content: String(value), toolCallId: callId, toolName: tool.id });
        store.addEvent(runId, EventType.TOOL_FINISHED, { toolName: tool.id, ok: true, result: String(value) });
        return { ok: true, value };
    } catch (error) {
        const message = errorMessage(error);
        store.addEvent(runId, EventType.TOOL_FINISHED, { toolName: tool.id, ok: false, error: message });
        return { ok: false, error: new Error(`工具 ${tool.id} 执行失败：${message}`) };
    }
}
