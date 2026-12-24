import { systemPrompt } from '../prompts/system.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { defaults, type Settings } from '../config/settings.ts';
import { newId } from '../ids.ts';
import { callsOf } from '../agent/messages.ts';
import type { Decision, Message, Provider, ResponseInfo, ToolCall, ToolSpec } from '../types.ts';

export interface ModelOptions extends Partial<Settings['model']> {
    baseUrl: string;
    model: string;
    apiKey: string;
}

const retryPolicy = { firstDelayMs: 10_000, subsequentDelayMs: 25_000, maxDelayMs: 60_000 };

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

export class OpenAICompatibleModel implements Provider {
    readonly baseUrl: string;
    readonly model: string;
    readonly #apiKey: string;
    private readonly timeoutMs: number;
    private readonly temperature: number;
    private readonly maxRetries: number;

    constructor({ baseUrl, apiKey, model, timeoutMs = defaults.model.timeoutMs,
        temperature = defaults.model.temperature, maxRetries = defaults.model.maxRetries }: ModelOptions) {
        this.temperature = temperature;
        this.maxRetries = maxRetries;
        if (!apiKey.trim()) throw new Error('缺少模型 API 密钥');
        this.baseUrl = baseUrl.replace(/\/+$/, '');
        this.#apiKey = apiKey.trim();
        this.model = model;
        this.timeoutMs = timeoutMs;
    }

    async decide(messages: readonly Message[], tools: readonly ToolSpec[], finishReason?: string): Promise<Decision> {
        const body = {
            model: this.model,
            messages: [
                {
                    role: 'system',
                    content: systemPrompt(finishReason),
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
            temperature: this.temperature,
        };
        const signal = AbortSignal.timeout(this.timeoutMs);
        const request = () => fetch(this.baseUrl + '/chat/completions', {
            method: 'POST', redirect: 'error',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.#apiKey}` },
            body: JSON.stringify(body), signal,
        });
        let response = await request();
        let rateLimitRetries = 0;
        // Retry only an explicit rejection, within the same decision and timeout.
        while (response.status === 429 && rateLimitRetries < this.maxRetries) {
            const retryAfter = response.headers.get('retry-after');
            const delay = retryAfter === null ? NaN : /^\d+$/.test(retryAfter)
                ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
            const wait = Number.isFinite(delay) ? Math.max(0, delay) :
                (rateLimitRetries ? retryPolicy.subsequentDelayMs : retryPolicy.firstDelayMs);
            if (wait > retryPolicy.maxDelayMs) break;
            await response.body?.cancel();
            await sleep(wait, undefined, { signal });
            rateLimitRetries++;
            response = await request();
        }
        if (!response.ok) {
            await response.body?.cancel();
            throw new Error(`模型调用失败 HTTP ${response.status}`);
        }
        type Reply = {
            model?: string;
            usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
            choices?: { finish_reason?: string; message?: {
                content?: string | null;
                tool_calls?: WireCall[];
            } }[];
        };
        const root: Reply = await response.json().catch(() => { throw new Error('模型响应不是有效 JSON'); });
        const choice = root.choices?.[0];
        const message = choice?.message;
        if (!message) throw new Error('模型响应缺少 choices[0].message');
        if (choice?.finish_reason === 'length' || choice?.finish_reason === 'content_filter') {
            throw new Error('模型响应不完整，已停止执行');
        }
        const info: ResponseInfo = { model: root.model || this.model, rateLimitRetries };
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
}
