import type { Policy } from '../policy/types.ts';
import { errorMessage } from '../shared.ts';
import type { Registry, Tool, ToolCall, ToolContext } from '../tools/types.ts';
import { ToolAccessError, validateArgs } from '../tools/validation.ts';
import type { ApprovedCall, BatchResult, Position } from './loop.ts';
import type { RunJournal, ToolProblem } from './journal.ts';

interface DispatchOptions {
    journal: Pick<RunJournal, 'countTool' | 'toolRequested' | 'policyEvaluated' | 'toolResult' | 'skip'>;
    context: ToolContext;
    registry: Registry;
    policy: Policy;
    maxToolCalls: number;
}

type Preparation =
    | { kind: 'execute'; tool: Tool }
    | { kind: 'approval'; tool: Tool }
    | { kind: 'error'; problem: ToolProblem };

function problem(code: string, message: string, recoverable: boolean): Preparation {
    return { kind: 'error', problem: { code, message, recoverable } };
}

async function prepare(
    { journal, registry, policy }: DispatchOptions, call: ToolCall, step: number, approvedTool?: Tool,
): Promise<Preparation> {
    const { args, toolName } = call;
    const tool = approvedTool ?? registry.get(toolName);
    if (!tool) return problem('UNKNOWN_TOOL', '未知工具 ' + toolName, true);
    try {
        if (call.invalidArguments !== undefined) throw new Error('模型工具参数必须是合法的 JSON 对象');
        validateArgs(tool.schema, args);
        // A validator must not rewrite the arguments already verified by resolveApproval.
        await tool.validate?.(approvedTool ? structuredClone(args) : args);
    } catch (error) {
        return problem('INVALID_ARGUMENTS', errorMessage(error), !approvedTool);
    }
    // Approval covers the policy decision, but the tool's constraints may have changed.
    if (approvedTool) return { kind: 'execute', tool };
    journal.toolRequested(step, call, tool.risk);
    let evaluation;
    try {
        evaluation = policy.evaluate(tool, args);
    } catch (error) {
        return problem('POLICY_ERROR', errorMessage(error), false);
    }
    journal.policyEvaluated(step, toolName, evaluation);
    if (evaluation.decision === 'approval_required') return { kind: 'approval', tool };
    if (evaluation.decision === 'allow') return { kind: 'execute', tool };
    return problem('POLICY_DENIED', evaluation.reason, false);
}

async function execute(context: ToolContext, tool: Tool, call: ToolCall, approved: boolean): Promise<string | ToolProblem> {
    try {
        return await tool.execute(call.args, { ...context });
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        const denied = error instanceof ToolAccessError || code === 'EACCES' || code === 'EPERM';
        return {
            code: denied ? 'ACCESS_DENIED' : 'TOOL_ERROR',
            message: '工具 ' + tool.id + ' 执行失败：' + errorMessage(error),
            recoverable: !approved && !denied && tool.risk === 'read' && !tool.requiresApproval,
        };
    }
}

export async function dispatchBatch(
    options: DispatchOptions, pending: ToolCall[], { step, toolCalls }: Position, approved?: ApprovedCall,
): Promise<BatchResult> {
    const { journal } = options;
    const calls = approved ? [approved.call, ...pending] : pending;
    function cancelFrom(index: number): BatchResult {
        journal.skip(calls.slice(index), '用户取消');
        return { kind: 'cancelled', step };
    }
    for (const [index, call] of calls.entries()) {
        if (options.context.signal?.aborted) return cancelFrom(index);
        // Only the verified head was counted before the pause. The tail gets normal policy checks.
        const resumed = index === 0 ? approved : undefined;
        if (!resumed) {
            if (toolCalls >= options.maxToolCalls) {
                journal.skip(calls.slice(index), '已用完工具调用预算');
                break;
            }
            journal.countTool(++toolCalls);
        }

        const action = await prepare(options, call, step, resumed?.tool);
        if (options.context.signal?.aborted) return cancelFrom(index);
        if (action.kind === 'approval') return { kind: 'approval', step, tool: action.tool, call };
        const result = action.kind === 'error' ? action.problem
            : await execute(options.context, action.tool, call, Boolean(resumed));
        // Persistence failures must never trigger a second execution.
        journal.toolResult(call, result);
        if (options.context.signal?.aborted) return cancelFrom(index + 1);
        if (typeof result !== 'string' && !result.recoverable) {
            journal.skip(calls.slice(index + 1), result.message);
            return { kind: 'failed', error: result.message };
        }
    }
    return { kind: 'done', toolCalls };
}
