import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createHarness, HarnessRuntime, type Decision, type Provider, type ToolArgs } from '@personal-harness/core';

function setup(t: TestContext, decide: Provider['decide']) {
    const workspace = mkdtempSync(join(tmpdir(), 'ph-lesson-'));
    const app = createHarness({ workspace, dbFile: ':memory:', model: { decide } });
    t.after(() => { app.close(); rmSync(workspace, { recursive: true, force: true }); });
    return { ...app, workspace };
}

const read = (callId: string, path: string) => ({ callId, toolName: 'workspace.read', args: { path } });
const write = (callId: string, path: string) => ({ callId, toolName: 'workspace.write', args: { path, content: callId } });
const final = (content: string): Decision => ({ kind: 'final', content });
const batch = (...calls: {callId: string; toolName: string; args: ToolArgs}[]): Decision => ({ kind: 'tool_calls', calls });

test('01 recover: a missing file becomes feedback, then the model chooses another path', async t => {
    let turns = 0;
    const { runtime, store, workspace } = setup(t, async messages => {
        const last = messages.at(-1)!;
        if (++turns === 1) return { kind: 'tool_call', ...read('bad', 'wrong.txt') };
        if (turns === 2) {
            assert.equal(last.toolCallId, 'bad');
            assert.equal(JSON.parse(last.content).recoverable, true);
            return { kind: 'tool_call', ...read('good', 'right.txt') };
        }
        return final(last.content);
    });
    writeFileSync(join(workspace, 'right.txt'), '42');
    const result = await runtime.run('demo', 'read');
    assert.equal(result.answer, '42');
    assert.equal(result.step, 3);
    assert.equal(result.toolCalls, 2);
    assert.deepEqual(store.getMessages('demo').filter(m => m.role === 'tool').map(m => m.toolCallId), ['bad','good']);
});

test('02 pair: denial completes the call and the next turn can use its result', async t => {
    let turns = 0;
    const { runtime, store, workspace } = setup(t, async messages => {
        if (++turns === 1) return { kind: 'tool_call', ...write('w', 'deny.txt') };
        return final(messages.at(-2)?.role ?? '');
    });
    const run = await runtime.run('demo', 'write');
    const denied = await runtime.approve(run.runId, 'deny');
    assert.equal(denied.status, 'cancelled');
    assert.equal(turns, 1);
    assert.equal(existsSync(join(workspace, 'deny.txt')), false);
    const last = store.getMessages('demo').at(-1)!;
    assert.equal(last.role, 'tool');
    assert.equal(last.toolCallId, 'w');
    assert.equal(JSON.parse(last.content).code, 'DENIED');
    assert.equal((await runtime.run('demo', 'continue')).answer, 'tool');
});

test('03 budget: the last request cannot write even if the provider ignores the empty tool list', async t => {
    const seen: number[] = [];
    const { runtime, workspace, store } = setup(t, async (_, tools) => {
        seen.push(tools.length);
        return { kind: 'tool_call', ...write('w', 'late.txt') };
    });
    const limited = new HarnessRuntime({ ...runtime, maxSteps: 1 });
    const run = await limited.run('demo', 'write');
    assert.deepEqual(seen, [0]);
    assert.equal(run.status, 'incomplete');
    assert.equal(run.toolCalls, 0);
    assert.equal(store.getPendingApproval(run.runId), null);
    assert.equal(existsSync(join(workspace, 'late.txt')), false);
});

test('04 batch: resume the remaining calls in order across two approvals', async t => {
    let turns = 0;
    const { store, runtime, workspace } = setup(t, async messages => {
        if (++turns === 1) return batch(write('a','one'), read('b','one'), write('c','two'), read('d','two'));
        return final(messages.filter(m => m.role === 'tool').map(m => m.toolCallId).join(','));
    });
    const a = await runtime.run('demo', 'batch');
    assert.equal(a.status, 'waiting_approval');
    const c = await runtime.approve(a.runId, 'approve');
    assert.equal(c.status, 'waiting_approval');
    assert.equal(turns, 1);
    assert.equal(c.step, 1);
    assert.equal(c.toolCalls, 3);
    assert.equal(readFileSync(join(workspace,'one'),'utf8'), 'a');
    assert.equal(existsSync(join(workspace,'two')), false);
    const end = await runtime.approve(a.runId, 'approve');
    assert.equal(end.answer, 'a,b,c,d');
    assert.equal(end.toolCalls, 4);
    assert.equal(end.step, 2);
    const results = store.getMessages('demo').filter(m => m.role === 'tool');
    assert.equal(results[1]?.content, 'a');
    assert.equal(results[3]?.content, 'c');
});

test('02 pair: expired or denied approval closes the whole batch without running the tail', async t => {
    const { runtime, store, workspace } = setup(t, async () =>
        batch(write('a', 'first'), write('b', 'second'), read('c', 'first')));
    for (const [id, ttl, action, code] of [
        ['denied', 60000, 'deny', 'DENIED'], ['expired', -1, 'approve', 'EXPIRED'],
    ] as const) {
        const instance = new HarnessRuntime({ ...runtime, approvalTtlMs: ttl });
        const run = await instance.run(id, 'write');
        if (ttl > 0) await assert.rejects(instance.run(id, 'too early'), /待审批/);
        const done = await instance.approve(run.runId, action);
        assert.equal(done.status, 'cancelled');
        assert.equal(store.getRun(run.runId)?.pendingTool, null);
        const results = store.getMessages(id).filter(m => m.role === 'tool');
        assert.deepEqual(results.map(m => m.toolCallId), ['a','b','c']);
        assert.deepEqual(results.map(m => JSON.parse(m.content).code), [code, 'SKIPPED', 'SKIPPED']);
    }
    assert.equal(existsSync(join(workspace, 'first')), false);
    assert.equal(existsSync(join(workspace, 'second')), false);
});

test('02 pair: legacy gaps are repaired for the prompt only, without inventing a successful write', async t => {
    const { store, runtime } = setup(t, async messages => {
        const gap = messages.at(-2)!;
        assert.equal(gap.toolCallId, 'old');
        assert.equal(JSON.parse(gap.content).code, 'UNKNOWN_RESULT');
        return final('ok');
    });
    store.addMessage({ sessionId: 'legacy', role: 'assistant', content: '', toolName: 'workspace.write',
        toolCallId: 'old', toolArgs: { path: 'legacy', content: 'data' } });
    const run = await runtime.run('legacy', 'continue');
    assert.equal(run.status, 'succeeded');
    assert.deepEqual(store.getMessages('legacy').map(m => m.role), ['assistant', 'user', 'assistant']);
});

test('03 budget: reserve a text-only wrap-up after the batch uses the last slot', async t => {
    const { runtime, store, workspace } = setup(t, async (messages, tools, reason) => {
        if (!reason) return batch(read('first','sample'), write('second','blocked'));
        assert.equal(tools.length, 0);
        assert.match(reason, /工具调用预算/);
        assert.equal(messages.at(-2)?.content, 'hello');
        assert.equal(JSON.parse(messages.at(-1)!.content).code, 'SKIPPED');
        return final('read only');
    });
    writeFileSync(join(workspace, 'sample'), 'hello');
    const result = await new HarnessRuntime({ ...runtime, maxToolCalls: 1 }).run('demo', 'batch');
    assert.equal(result.status, 'incomplete');
    assert.equal(result.answer, 'read only');
    assert.equal(result.toolCalls, 1);
    assert.equal(result.step, 2);
    assert.equal(store.getPendingApproval(result.runId), null);
    assert.equal(existsSync(join(workspace, 'blocked')), false);
});

test('03 budget: seven decisions then a summary, no eighth tool', async t => {
    let n = 0;
    const { runtime, store } = setup(t, async (_, tools, reason) => {
        if (++n < 8) return { kind: 'tool_call', ...read(String(n), 'missing') };
        assert.match(reason ?? '', /最大步骤/);
        assert.equal(tools.length, 0);
        return final('could not read');
    });
    const result = await runtime.run('demo', 'read');
    assert.equal(result.status, 'incomplete');
    assert.equal(result.answer, 'could not read');
    assert.equal(result.step, 8);
    assert.equal(result.toolCalls, 7);
    assert.equal(store.getEvents(result.runId).at(-1)?.type, 'RUN_FINISHED');
});

test('04 batch: duplicate IDs fail before any part of the batch runs', async t => {
    const { runtime, store } = setup(t, async () => batch(read('same','one'), write('same','two')));
    const run = await runtime.run('demo', 'duplicate');
    assert.equal(run.status, 'failed');
    assert.match(run.error ?? '', /重复/);
    assert.equal(run.toolCalls, 0);
    assert.deepEqual(store.getMessages('demo').map(m => m.role), ['user']);
});

test('04 batch: approval rechecks the current schema and validator without recounting the call', async t => {
    const { runtime, store, registry, workspace } = setup(t, async () =>
        batch(write('first', 'out'), write('next', 'other')));
    const original = registry.get('workspace.write')!;
    for (const id of ['schema', 'validator']) {
        registry.register(original);
        const pending = await runtime.run(id, 'write');
        assert.equal(pending.status, 'waiting_approval');
        if (id === 'schema') {
            registry.register({ ...original, schema: { ...original.schema, required: ['newField'] } });
        } else {
            registry.register({ ...original, async validate() { throw new Error('no longer valid'); } });
        }
        const done = await runtime.approve(pending.runId, 'approve');
        assert.equal(done.status, 'failed');
        assert.equal(done.toolCalls, 1);
        assert.equal(store.getPendingApproval(done.runId), null);
        assert.equal(existsSync(join(workspace, 'out')), false);
        const results = store.getMessages(id).filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
        assert.deepEqual(results.map(r => r.code), ['INVALID_ARGUMENTS', 'SKIPPED']);
        assert.equal(results[0].recoverable, false);
    }
});

test('04 batch: a failed approved write never dispatches the following tool', async t => {
    let requests = 0;
    const { runtime, store } = setup(t, async () => {
        requests++;
        return batch(write('bad','../blocked'), read('next','sample'));
    });
    const run = await runtime.run('demo', 'test');
    const done = await runtime.approve(run.runId, 'approve');
    assert.equal(done.status, 'failed');
    assert.equal(requests, 1);
    const results = store.getMessages('demo').filter(m => m.role === 'tool');
    assert.deepEqual(results.map(m => JSON.parse(m.content).code), ['ACCESS_DENIED', 'SKIPPED']);
    assert.deepEqual(results.map(m => m.toolCallId), ['bad', 'next']);
});

test('03 budget: a legacy approval on the final step cannot bypass the execution guard', async t => {
    const { runtime, store, workspace } = setup(t, async () => ({ kind: 'tool_call', ...write('w', 'legacy') }));
    const pending = await runtime.run('demo', 'write');
    store.updateRun(pending.runId, { step: 8 });
    const result = await runtime.approve(pending.runId, 'approve');
    assert.equal(result.status, 'incomplete');
    assert.equal(JSON.parse(store.getMessages('demo').at(-1)!.content).code, 'SKIPPED');
    assert.equal(existsSync(join(workspace, 'legacy')), false);
    assert.equal(store.getPendingApproval(pending.runId), null);
});

test('walkthrough: 从读错文件到审批续跑，再到预算收尾', async t => {
    // 只固定模型决策。文件读写、审批和消息记录都走实际运行时。
    let turns = 0;
    const { runtime, store, workspace } = setup(t, async (messages, tools) => {
        const last = messages.at(-1)!;
        switch (++turns) {
            case 1: return { kind: 'tool_call', ...read('a', 'wrong.txt') };
            case 2:
                assert.equal(JSON.parse(last.content).recoverable, true);
                return { kind: 'tool_call', ...read('b', 'correct.txt') };
            case 3:
                assert.equal(last.content, '42');
                return batch(
                    { callId: 'c', toolName: 'workspace.write', args: { path: 'copy.txt', content: last.content } },
                    read('d', 'copy.txt'),
                );
            default:
                assert.equal(tools.length, 0);
                assert.equal(last.toolCallId, 'd');
                return final('回读得到 ' + last.content);
        }
    });
    writeFileSync(join(workspace, 'correct.txt'), '42');
    const limited = new HarnessRuntime({ ...runtime, maxSteps: 4 });
    const pending = await limited.run('lesson', '找到正确文件，复制并回读');
    assert.equal(pending.status, 'waiting_approval');
    assert.equal(pending.step, 3);
    assert.equal(pending.toolCalls, 3);
    assert.equal(existsSync(join(workspace, 'copy.txt')), false);

    const end = await limited.approve(pending.runId, 'approve');
    assert.equal(end.status, 'incomplete');
    assert.equal(end.step, 4);
    assert.equal(end.toolCalls, 4);
    assert.equal(end.answer, '回读得到 42');
    assert.equal(readFileSync(join(workspace, 'copy.txt'), 'utf8'), '42');

    for (const event of store.getEvents(end.runId)) {
        switch (event.type) {
            case 'MODEL_REQUESTED': t.diagnostic('第 ' + event.payload.step + ' 步，询问模型'); break;
            case 'TOOL_FINISHED':
                t.diagnostic('  ' + event.payload.callId + ' ' + event.payload.toolName + ' → ' +
                    (event.payload.ok ? '成功' : event.payload.code));
                break;
            case 'APPROVAL_REQUESTED': t.diagnostic('  暂停，等待写入审批'); break;
            case 'APPROVAL_RESOLVED': t.diagnostic('  审批结果 ' + event.payload.decision); break;
            case 'RUN_FINISHED': t.diagnostic(event.payload.status + '，' + event.payload.reason + '。' + end.answer); break;
        }
    }
});

test('a new turn closes expired approval and tail before sending the next user message', async t => {
    let turns = 0;
    const { runtime, store, workspace } = setup(t, async messages => {
        if (++turns === 1) return batch(write('a', 'a'), write('b', 'b'));
        assert.deepEqual(messages.slice(-3).map(m => m.role), ['tool', 'tool', 'user']);
        assert.deepEqual(messages.slice(-3, -1).map(m => JSON.parse(m.content).code), ['EXPIRED', 'SKIPPED']);
        return final('ok');
    });
    const app = new HarnessRuntime({ ...runtime, approvalTtlMs: -1 });
    const first = await app.run('session', 'write');
    const next = await app.run('session', 'continue');
    assert.equal(store.getRun(first.runId)?.status, 'cancelled');
    assert.equal(next.status, 'succeeded');
    assert.ok(!existsSync(join(workspace, 'a')) && !existsSync(join(workspace, 'b')));
});

test('interactive approval cannot authorize a later write in the same run', async t => {
    const { runtime, workspace } = setup(t, async () => batch(write('a', 'a'), write('b', 'b')));
    const first = await runtime.run('session', 'write');
    const second = await runtime.approve(first.runId, 'approve', first.approvalId);
    assert.equal(second.status, 'waiting_approval');
    await assert.rejects(runtime.approve(first.runId, 'approve', first.approvalId), /审批已变化/);
    assert.ok(!existsSync(join(workspace, 'b')));
    assert.equal((await runtime.approve(second.runId, 'deny', second.approvalId)).status, 'cancelled');
});
