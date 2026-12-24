import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
    createHarness, HarnessRuntime, type Decision, type Policy, type Provider, type Tool,
} from '@personal-harness/core';
import { agentLoop } from '../packages/core/src/agent/loop.ts';

test('the loop resumes at the next step and stops at approval without executing it', async () => {
    const trace: string[] = [];
    const tool: Tool = {
        id: 'fixture', description: '', schema: { type: 'object', properties: {} },
        risk: 'read', requiresApproval: false, async execute() { throw new Error('unexpected execution'); },
    };
    const outcome = await agentLoop({ step: 2, toolCalls: 1 }, {
        maxSteps: 5, maxToolCalls: 4,
        registry: { list: () => [tool] },
        model: { async decide() { return { kind: 'tool_call', toolName: tool.id, args: {}, callId: 'c' }; } },
        beginStep(step) { trace.push('begin ' + step); return []; },
        onResponse(step) { trace.push('response ' + step); },
        recordCalls() {},
        skip() { assert.fail('unexpected skip'); },
        async dispatch(calls, { step, toolCalls }) {
            trace.push('prepare ' + (toolCalls + 1));
            if (step === 4) return { kind: 'approval', step, tool, call: calls[0]! };
            trace.push('execute');
            return { kind: 'done', toolCalls: toolCalls + 1 };
        },
    });
    assert.equal(outcome.kind, 'approval');
    assert.deepEqual(trace, ['begin 3', 'response 3', 'prepare 2', 'execute', 'begin 4', 'response 4', 'prepare 3']);
});

function harness(t: TestContext, decide: Provider['decide'], policy?: Policy) {
    const workspace = mkdtempSync(join(tmpdir(), 'ph-loop-'));
    const app = createHarness({ dbFile: ':memory:', workspace, model: { decide }, policy });
    t.after(() => {
        app.close();
        rmSync(workspace, { recursive: true, force: true });
    });
    return app;
}

test('a run can pause twice and continue without replaying earlier calls', async t => {
    const decisions: Decision[] = [
        { kind: 'tool_call', callId: 'first', toolName: 'workspace.write', args: { path: 'a', content: 'A' } },
        { kind: 'tool_call', callId: 'second', toolName: 'workspace.write', args: { path: 'b', content: 'B' } },
        { kind: 'final', content: 'done' },
    ];
    const prompts: string[][] = [];
    const { runtime, store } = harness(t, async messages => {
        prompts.push(messages.filter(m => m.role === 'tool').map(m => m.toolCallId!));
        return decisions.shift()!;
    });
    const first = await runtime.run('demo', 'two writes');
    const id = first.runId;
    assert.equal(first.status, 'waiting_approval');
    assert.equal((await runtime.continueRun(id)).status, 'waiting_approval');
    const second = await runtime.approve(id, 'approve');
    assert.equal(second.status, 'waiting_approval');
    assert.notEqual(first.approvalId, second.approvalId);
    const result = await runtime.approve(id, 'approve');
    assert.deepEqual(result, {
        runId: id, sessionId: 'demo', status: 'succeeded', step: 3, toolCalls: 2, error: null, answer: 'done',
    });
    assert.equal((await runtime.continueRun(id)).status, 'succeeded');
    assert.deepEqual(prompts, [[], ['first'], ['first', 'second']]);
    const write = [
        'MODEL_REQUESTED', 'MODEL_RESPONDED', 'TOOL_REQUESTED', 'POLICY_EVALUATED',
        'APPROVAL_REQUESTED', 'APPROVAL_RESOLVED', 'TOOL_FINISHED',
    ];
    assert.deepEqual(store.getEvents(id).map(e => e.type), [
        'RUN_STARTED', ...write, ...write, 'MODEL_REQUESTED', 'MODEL_RESPONDED', 'RUN_FINISHED',
    ]);
});

test('a provider failure ends the step without dispatching a tool', async t => {
    const { runtime, store } = harness(t, async () => { throw new Error('offline'); });
    const run = await runtime.run('demo', 'test');
    assert.equal(run.status, 'failed');
    assert.equal(run.error, 'offline');
    assert.equal(run.toolCalls, 0);
    assert.deepEqual(store.getEvents(run.runId).map(e => e.type), ['RUN_STARTED', 'MODEL_REQUESTED', 'RUN_FAILED']);
});

test('approval consumes one tool slot even when a new runtime resumes the run', async t => {
    const { store, registry, runtime } = harness(t, async () => ({
        kind: 'tool_call', toolName: 'workspace.write', args: { path: 'a', content: 'A' }, callId: 'write',
    }));
    const pending = await runtime.run('demo', 'write');
    const resumed = new HarnessRuntime({ store, registry, maxToolCalls: 1, model: {
        async decide() { return { kind: 'tool_call', toolName: 'workspace.list', args: {}, callId: 'list' }; },
    } });
    const result = await resumed.approve(pending.runId, 'approve');
    assert.equal(result.status, 'incomplete');
    assert.match(result.error ?? '', /工具调用预算/);
    assert.equal(result.step, 2);
    assert.equal(result.toolCalls, 1);
    assert.equal(store.getEvents(result.runId).filter(e => e.type === 'TOOL_FINISHED' && e.payload.ok).length, 1);
});

test('tool lookup, argument validation and policy all precede execution', async t => {
    let evaluations = 0;
    const { runtime, store } = harness(t, async messages => messages.at(-1)?.role === 'tool'
        ? { kind: 'final', content: 'adjusted' } : ({
        kind: 'tool_call', callId: 'c', toolName: messages[0]?.content === 'unknown' ? 'unknown' : 'calculator',
        args: messages[0]?.content === 'invalid' ? {} : { expression: '1+2' },
    }), {
        evaluate() { evaluations++; return { decision: 'deny', reason: 'blocked' }; },
    });
    for (const [input, error] of [['unknown', /未知工具/], ['invalid', /缺少参数/], ['denied', /blocked/]] as const) {
        const run = await runtime.run(input, input);
        assert.equal(run.status, input === 'denied' ? 'failed' : 'succeeded');
        assert.equal(run.toolCalls, 1);
        const result = store.getMessages(input)[2]!;
        assert.equal(result.toolCallId, 'c');
        assert.match(result.content, error);
        assert.equal(JSON.parse(result.content).recoverable, input !== 'denied');
        assert.ok(!store.getEvents(run.runId).some(e => e.type === 'TOOL_FINISHED' && e.payload.ok));
    }
    assert.equal(evaluations, 1);
});
