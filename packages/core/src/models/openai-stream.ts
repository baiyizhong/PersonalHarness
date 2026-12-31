import { decodeResponse } from './openai-codec.ts';
import type { Decision, StreamOptions } from './provider.ts';

// A network chunk may end inside a UTF-8 code point, a CRLF, or an SSE data field.
async function* events(body: ReadableStream<Uint8Array>) {
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let buffer = '';
    let data: string[] = [];
    try {
        while (true) {
            const { value, done } = await reader.read();
            buffer += decoder.decode(value, { stream: !done });
            const pendingCR = !done && buffer.endsWith('\r');
            const lines = (pendingCR ? buffer.slice(0, -1) : buffer).split(/\r\n|\n|\r/);
            buffer = lines.pop()! + (pendingCR ? '\r' : '');
            for (const line of lines) {
                if (line === '') {
                    if (data.length) yield data.join('\n');
                    data = [];
                } else if (line === 'data' || line.startsWith('data:')) {
                    data.push(line.slice(5).replace(/^ /, ''));
                }
            }
            if (done) return;
        }
    } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

type Call = { id: string; function: { name: string; arguments: string } };

function fragment(value: unknown): string {
    if (value == null) return '';
    if (typeof value !== 'string') throw new Error('模型流式字段格式错误');
    return value;
}

function mergeCall(calls: Map<number, Call>, part: { index: number; id?: string; function?: Partial<Call['function']> }) {
    if (!Number.isSafeInteger(part?.index) || part.index < 0) throw new Error('无效的流式工具序号');
    const call = calls.get(part.index) ?? { id: '', function: { name: '', arguments: '' } };
    call.id += fragment(part.id);
    call.function.name += fragment(part.function?.name);
    call.function.arguments += fragment(part.function?.arguments);
    calls.set(part.index, call);
}

// Text is provisional. The loop receives exactly one decision after the entire stream is validated.
export async function decodeStream(body: ReadableStream<Uint8Array>, model: string, retries: number,
    stream: StreamOptions): Promise<Decision> {
    let content = '';
    let usage: unknown;
    let finish: string | undefined;
    const calls = new Map<number, Call>();
    for await (const event of events(body)) {
        stream.signal?.throwIfAborted();
        if (event.trim() === '[DONE]') {
            if (finish !== (calls.size ? 'tool_calls' : 'stop')) throw new Error('模型流未正常结束');
            const tool_calls = Array.from({ length: calls.size }, (_, index) => {
                const call = calls.get(index);
                if (!call?.id.trim()) throw new Error('流式工具调用缺少 ID 或序号不连续');
                return call;
            });
            return decodeResponse({ model, usage, choices: [{ message: { content, tool_calls } }] }, model, retries);
        }
        let chunk;
        try { chunk = JSON.parse(event); }
        catch { throw new Error('无效的模型流式 JSON'); }
        if (chunk?.error || !Array.isArray(chunk?.choices)) throw new Error('模型流式响应异常');
        if (chunk.model) model = fragment(chunk.model);
        if (chunk.usage) usage = chunk.usage;
        if (!chunk.choices.length) continue; // usage-only chunk
        const choice = chunk.choices[0];
        if (finish || chunk.choices.length !== 1 || (choice?.index ?? 0) !== 0) throw new Error('模型流式响应顺序异常');
        const delta = choice?.delta;
        if (!delta || typeof delta !== 'object') throw new Error('模型流缺少 delta');
        const text = fragment(delta.content);
        if (text) {
            content += text;
            await stream.onText(text);
        }
        if (delta.tool_calls != null) {
            if (!Array.isArray(delta.tool_calls)) throw new Error('流式工具调用格式错误');
            for (const part of delta.tool_calls) mergeCall(calls, part);
        }
        if (choice.finish_reason != null) {
            finish = choice.finish_reason;
            if (finish !== 'stop' && finish !== 'tool_calls') throw new Error('模型响应不完整，已停止执行');
        }
    }
    throw new Error('模型流中断，未收到 [DONE]');
}
