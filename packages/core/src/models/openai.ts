import type { Message } from '../agent/types.ts';
import type { Decision, Provider } from './provider.ts';
import type { ToolSpec } from '../tools/types.ts';
import { defaults, type Settings } from '../config/settings.ts';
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

    async decide(messages: readonly Message[], tools: readonly ToolSpec[], finishReason?: string): Promise<Decision> {
        const body = encodeRequest(this.model, this.temperature, messages, tools, finishReason);
        const { data, rateLimitRetries } = await postJson(this.baseUrl + '/chat/completions', body, {
            headers: { Authorization: 'Bearer ' + this.#apiKey },
            timeoutMs: this.timeoutMs,
            maxRetries: this.maxRetries,
        });
        return decodeResponse(data, this.model, rateLimitRetries);
    }
}
