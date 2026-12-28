import type { Message } from '../agent/types.ts';
import type { Decision, ResponseInfo } from './provider.ts';
import type { ToolCall, ToolSpec } from '../tools/types.ts';
import { systemPrompt } from '../prompts/system.ts';
import { newId } from '../ids.ts';
import { callsOf } from '../agent/messages.ts';

type WireCall = { id?: string; function: { name: string; arguments: string } };

function parseCall(call: WireCall): ToolCall {
    const name = call?.function?.name;
    const raw = call?.function?.arguments;
    if (typeof name !== 'string' || !name.trim() || typeof raw !== 'string') throw new Error('模型工具调用格式错误');
    const id = call.id ?? newId('call');
    try {
        const args: unknown = JSON.parse(raw);
        if (args === null || typeof args !== 'object' || Array.isArray(args)) {
            return { callId: id, toolName: name, args: {}, invalidArguments: raw };
        }
        return { callId: id, toolName: name, args: args as Record<string, unknown> };
    } catch {
        return { callId: id, toolName: name, args: {}, invalidArguments: raw };
    }
}

export function encodeRequest(model: string, temperature: number, messages: readonly Message[],
    tools: readonly ToolSpec[], finishReason?: string) {
    return {
        model,
        messages: [
            {
                role: 'system',
                content: systemPrompt(finishReason, tools.length > 0),
            },
            ...messages.map((message) => {
                const calls = callsOf(message);
                if (calls.length) {
                    return {
                        role: 'assistant', content: null,
                        tool_calls: calls.map(call => ({
                            id: call.callId, type: 'function',
                            function: { name: call.toolName, arguments: call.invalidArguments ?? JSON.stringify(call.args) },
                        })),
                    };
                }
                if (message.role === 'tool') {
                    return {
                        role: 'tool', content: message.content,
                        tool_call_id: message.toolCallId, name: message.toolName,
                    };
                }
                return { role: message.role, content: message.content };
            }),
        ],
        tools: finishReason || !tools.length ? undefined : tools.map((tool) => ({
            type: 'function',
            function: { name: tool.id, description: tool.description, parameters: tool.schema },
        })),
        temperature,
    };
}

type Reply = {
    model?: string;
    usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    choices?: { finish_reason?: string; message?: {
        content?: string | null;
        tool_calls?: WireCall[];
    } }[];
};

export function decodeResponse(data: unknown, model: string, rateLimitRetries: number): Decision {
    const root = data as Reply | null;
    const choice = root?.choices?.[0];
    const message = choice?.message;
    if (!root || !message) throw new Error('模型响应缺少 choices[0].message');
    if (choice?.finish_reason === 'length' || choice?.finish_reason === 'content_filter') {
        throw new Error('模型响应不完整，已停止执行');
    }
    const info: ResponseInfo = { model: root.model || model, rateLimitRetries };
    const usage = root.usage;
    if (usage && [usage.prompt_tokens, usage.completion_tokens, usage.total_tokens].every(Number.isSafeInteger)) {
        info.usage = { input: usage.prompt_tokens, output: usage.completion_tokens, total: usage.total_tokens };
    }
    if (message.tool_calls?.length) {
        const calls = message.tool_calls.map(parseCall);
        if (calls.length === 1) return { ...info, kind: 'tool_call', ...calls[0]! };
        return { ...info, kind: 'tool_calls', calls };
    }
    if (typeof message.content !== 'string' || !message.content.trim()) throw new Error('模型未返回有效内容');
    return { ...info, kind: 'final', content: message.content };
}
