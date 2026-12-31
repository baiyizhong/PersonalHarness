import type { Message } from '../agent/types.ts';
import type { Decision, Provider, StreamOptions } from './provider.ts';
import type { ToolSpec } from '../tools/types.ts';
import { defaults, type Settings } from '../config/settings.ts';
import { decodeStream } from './openai-stream.ts';
import { postJson } from './http.ts';
import { decodeResponse, encodeRequest } from './openai-codec.ts';

export interface ModelOptions extends Partial<Settings['model']> {
    baseUrl: string;
    model: string;
    apiKey: string;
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

    async decide(messages: readonly Message[], tools: readonly ToolSpec[], finishReason?: string, stream?: StreamOptions): Promise<Decision> {
        const body = encodeRequest(this.model, this.temperature, messages, tools, finishReason);
        const { response, rateLimitRetries, signal } = await postJson(this.baseUrl + '/chat/completions', stream
            ? { ...body, stream: true, stream_options: { include_usage: true } } : body, {
            signal: stream?.signal,
            headers: { Authorization: 'Bearer ' + this.#apiKey },
            timeoutMs: this.timeoutMs,
            maxRetries: this.maxRetries,
        });
        if (stream && !response.headers.get('content-type')?.includes('application/json')) {
            if (!response.body) throw new Error('模型流式响应为空');
            return decodeStream(response.body, this.model, rateLimitRetries, { ...stream, signal });
        }
        const data: unknown = await response.json().catch(() => {
            signal.throwIfAborted();
            throw new Error('模型响应不是有效 JSON');
        });
        const decision = decodeResponse(data, this.model, rateLimitRetries);
        if (stream && decision.kind === 'final') await stream.onText(decision.content);
        return decision;
    }
}
