import { setTimeout as sleep } from 'node:timers/promises';
import { retryDelayMs } from './retry.ts';

interface RequestOptions {
    signal?: AbortSignal;
    headers: Record<string, string>;
    timeoutMs: number;
    maxRetries: number;
}

export async function postJson(url: string, payload: unknown, options: RequestOptions) {
    // All attempts share a deadline and exactly the same serialized request.
    const timeout = AbortSignal.timeout(options.timeoutMs);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    const body = JSON.stringify(payload);
    for (let retries = 0; ; retries++) {
        const response = await fetch(url, {
            method: 'POST', redirect: 'error', signal, body,
            headers: { 'Content-Type': 'application/json', ...options.headers },
        });
        if (response.ok) return { response, rateLimitRetries: retries, signal };
        const wait = retryDelayMs(response.status, retries, options.maxRetries, response.headers.get('retry-after'));
        await response.body?.cancel();
        if (wait === undefined) throw new Error('模型调用失败 HTTP ' + response.status);
        await sleep(wait, undefined, { signal });
    }
}
