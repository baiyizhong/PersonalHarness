import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dispatchBatch } from '../packages/core/src/agent/executor.ts';
import type { Tool, ToolCall } from '@personal-harness/core';

function fixture() {
    const trace: string[] = [];
    const tool: Tool = {
        id: 'write', description: '', schema: { type: 'object', properties: {} },
        risk: 'write', requiresApproval: true,
        async execute(args) { trace.push('execute ' + args.id); return 'ok'; },
    };
    const call = (id: string): ToolCall => ({ toolName: tool.id, callId: id, args: { id } });
    const options: Parameters<typeof dispatchBatch>[0] = {
        context: { runId: 'r', sessionId: 's', workspace: '.' },
        registry: { workspace: '.', get: () => tool, list: () => [tool] },
        maxToolCalls: 2,
        policy: { evaluate: () => ({ decision: 'approval_required', reason: 'write' }) },
        journal: {
            countTool: count => trace.push('count ' + count),
            toolRequested: (_, call) => trace.push('request ' + call.callId),
            policyEvaluated: (_, __, result) => trace.push(result.decision),
            toolResult: call => trace.push('result ' + call.callId),
            skip: calls => trace.push('skip ' + calls.map(c => c.callId).join(',')),
        },
    };
    return { trace, tool, call, options };
}

test('executor resumes only the approved call and checks the next call independently', async () => {
    const { trace, tool, call, options } = fixture();
    const second = call('b');
    const result = await dispatchBatch(options, [second], { step: 1, toolCalls: 1 }, { tool, call: call('a') });
    assert.deepEqual(trace, ['execute a', 'result a', 'count 2', 'request b', 'approval_required']);
    assert.deepEqual(result, { kind: 'approval', step: 1, tool, call: second });
});

test('executor propagates a journal failure after execution without retrying or advancing', async () => {
    const { trace, tool, call, options } = fixture();
    const failure = new Error('cannot persist result');
    options.journal.toolResult = () => { trace.push('persist'); throw failure; };
    await assert.rejects(
        dispatchBatch(options, [call('b')], { step: 1, toolCalls: 1 }, { tool, call: call('a') }),
        error => error === failure,
    );
    assert.deepEqual(trace, ['execute a', 'persist']);
});
