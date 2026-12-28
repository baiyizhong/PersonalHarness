import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeResponse, encodeRequest } from '../packages/core/src/models/openai-codec.ts';
import { retryDelayMs } from '../packages/core/src/models/retry.ts';

test('retry delay respects Retry-After dates, seconds, limits and retry count', () => {
    const now = Date.UTC(2026, 0, 1);
    const delay = (header: string | null, retries = 0) => retryDelayMs(429, retries, 2, header, now);
    assert.equal(delay(null), 10_000);
    assert.equal(delay('invalid', 1), 25_000);
    assert.equal(delay('60'), 60_000);
    assert.equal(delay('61'), undefined);
    assert.equal(delay(new Date(now + 7_000).toUTCString()), 7_000);
    assert.equal(delay(new Date(now - 1_000).toUTCString()), 0);
    assert.equal(delay('0', 2), undefined);
    assert.equal(retryDelayMs(500, 0, 2, '0'), undefined);
});

test('codec preserves ordered tool calls including the original malformed arguments', () => {
    const wireCalls = ['{"path":"a"}', '{'].map((args, index) => ({
        id: String(index), type: 'function', function: { name: 'workspace.read', arguments: args },
    }));
    const decision = decodeResponse({ choices: [{ message: { tool_calls: wireCalls } }] }, 'model', 1);
    assert.equal(decision.kind, 'tool_calls');
    assert.equal(decision.rateLimitRetries, 1);
    assert.equal(decision.calls[1]?.invalidArguments, '{');
    const body = encodeRequest('model', 0, [{
        role: 'assistant', content: '', toolCalls: decision.calls, toolName: null, toolArgs: null, toolCallId: null,
    }], []);
    assert.deepEqual(body.messages[1], { role: 'assistant', content: null, tool_calls: wireCalls });
});

test('codec rejects incomplete model output before any tool can run', () => {
    for (const finish_reason of ['length', 'content_filter']) {
        const choice = { finish_reason, message: { content: 'partial' } };
        assert.throws(() => decodeResponse({ choices: [choice] }, 'model', 0), /不完整/);
    }
    assert.throws(() => decodeResponse(null, 'model', 0), /缺少/);
});
