import type { Message } from './types.ts';
import type { ToolCall } from '../tools/types.ts';
// v0.2.0 saved a single request in three columns. Only batches need the new JSON column.
export function callsOf(message: Message): ToolCall[] {
    if (message.role !== 'assistant') return [];
    if (message.toolCalls) return message.toolCalls;
    if (!message.toolCallId || !message.toolName) return [];
    return [{ callId: message.toolCallId, toolName: message.toolName, args: message.toolArgs ?? {} }];
}

export function callMessage(calls: ToolCall[]) {
    const [one] = calls;
    return calls.length === 1 && one && one.invalidArguments === undefined
        ? { toolCallId: one.callId, toolName: one.toolName, toolArgs: one.args }
        : { toolCalls: calls };
}

// Results before the approval form a completed prefix. Never replay that prefix.
export function pendingCalls(history: Message[]): ToolCall[] {
    const index = history.findLastIndex(m => m.role === 'assistant');
    if (index < 0) return [];
    const calls = callsOf(history[index]!);
    const results = history.slice(index + 1);
    if (results.some((m, i) => m.role !== 'tool' || m.toolCallId !== calls[i]?.callId)) {
        throw new Error('工具调用历史顺序异常，无法恢复审批');
    }
    return calls.slice(results.length);
}

// Repair old incomplete turns only in the outgoing prompt. A missing result never proves execution.
export function pairedHistory(history: Message[]): Message[] {
    const output: Message[] = [];
    for (let i = 0; i < history.length; i++) {
        const message = history[i]!;
        if (message.role === 'tool') continue;
        const calls = callsOf(message);
        if (message.role === 'assistant' && message.toolCallId && !calls.length) continue;
        output.push(message);
        if (!calls.length) continue;
        const replies = new Map<string | null, Message>();
        while (history[i + 1]?.role === 'tool') {
            const reply = history[++i]!;
            replies.set(reply.toolCallId, reply);
        }
        for (const call of calls) {
            output.push(replies.get(call.callId) ?? {
                role: 'tool', toolName: call.toolName, toolCallId: call.callId, toolArgs: null,
                content: JSON.stringify({ isError: true, code: 'UNKNOWN_RESULT', recoverable: false,
                    message: '历史工具结果缺失，执行状态未知。不要自动重复有副作用的操作。' }),
            });
        }
    }
    return output;
}
