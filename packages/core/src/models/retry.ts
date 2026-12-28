const firstDelayMs = 10_000;
const subsequentDelayMs = 25_000;
const maxDelayMs = 60_000;

// An undefined delay ends the request. Zero means the server permits an immediate retry.
export function retryDelayMs(status: number, retries: number, maxRetries: number,
    retryAfter: string | null, now = Date.now()): number | undefined {
    if (status !== 429 || retries >= maxRetries) return undefined;
    const delay = retryAfter === null ? NaN : /^\d+$/.test(retryAfter)
        ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now;
    const wait = Number.isNaN(delay) ? (retries ? subsequentDelayMs : firstDelayMs) : Math.max(0, delay);
    return wait <= maxDelayMs ? wait : undefined;
}
