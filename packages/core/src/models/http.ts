import { setTimeout as sleep } from 'node:timers/promises';
import { retryDelayMs } from './retry.ts';

interface RequestOptions {
    headers: Record<string, string>;
    timeoutMs: number;
    maxRetries: number;
}

export async function postJson(url: string, payload: unknown, options: RequestOptions) {
    // All attempts share a deadline and exactly the same serialized request.
    const signal = AbortSignal.timeout(options.timeoutMs);
    const body = JSON.stringify(payload);
    for (let retries = 0; ; retries++) {
        const response = await fetch(url, {
            method: 'POST', redirect: 'error', signal, body,
            headers: { 'Content-Type': 'application/json', ...options.headers },
        });
        if (response.ok) {
            const data: unknown = await response.json().catch(() => {
                signal.throwIfAborted();
                throw new Error('模型响应不是有效 JSON');
            });
            return { data, rateLimitRetries: retries };
        }
        const wait = retryDelayMs(response.status, retries, options.maxRetries, response.headers.get('retry-after'));
        await response.body?.cancel();
        if (wait === undefined) throw new Error('模型调用失败 HTTP ' + response.status);
        await sleep(wait, undefined, { signal });
    }
}
