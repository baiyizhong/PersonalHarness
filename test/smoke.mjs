import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarness, Store } from '@personal-harness/core';

const dir = mkdtempSync(path.join(os.tmpdir(), 'personal-harness-'));
const db = path.join(dir, 'harness.db');
const workspace = path.join(dir, 'workspace');
const decisions = [];
const { store, registry, runtime } = createHarness({
    dbFile: db, workspace,
    model: { async decide() { return decisions.shift() ?? assert.fail('Unexpected model request'); } },
});

function requestTool(callId, toolName, args, answer) {
    decisions.push({ kind: 'tool_call', callId, toolName, args });
    if (answer) decisions.push({ kind: 'final', content: answer });
    return runtime.run('smoke', callId);
}

try {
    const listed = await requestTool('list', 'workspace.list', {}, 'listed');
    assert.equal(listed.status, 'succeeded');
    assert.ok(store.getEvents(listed.runId).some((event) => event.type === 'TOOL_FINISHED'));

    const calculation = await requestTool('calculate', 'calculator', { expression: '2+3' }, 'done');
    assert.equal(calculation.status, 'succeeded');
    assert.match(calculation.runId, /^run_/);

    const pending = await requestTool('write', 'workspace.write', { path: 'hello.txt', content: '你好 Harness' }, 'saved');
    assert.equal(pending.status, 'waiting_approval');
    assert.ok(pending.approvalId);
    assert.equal(existsSync(path.join(workspace, 'hello.txt')), false);

    const approved = await runtime.approve(pending.runId, 'approve');
    assert.equal(approved.status, 'succeeded');
    assert.equal(readFileSync(path.join(workspace, 'hello.txt'), 'utf8'), '你好 Harness');
    const writeMessages = store.getMessages('smoke').filter((message) => message.toolName === 'workspace.write');
    assert.equal(writeMessages[0].toolCallId, writeMessages[1].toolCallId);

    const denied = await requestTool('deny', 'workspace.write', { path: 'denied.txt', content: '不应该出现' });
    assert.equal(denied.status, 'waiting_approval');
    const rejected = await runtime.approve(denied.runId, 'deny');
    assert.equal(rejected.status, 'cancelled');
    assert.equal(existsSync(path.join(workspace, 'denied.txt')), false);

    const escape = await requestTool('escape', 'workspace.read', { path: '../outside.txt' });
    assert.equal(escape.status, 'failed');
    assert.match(escape.error, /越出工作区|工具/);

    // 符号链接不能越出工作区：工作区内的软链指向外部文件时必须拒绝。
    const secret = path.join(dir, 'secret.txt');
    writeFileSync(secret, 'SECRET');
    symlinkSync(secret, path.join(workspace, 'leak.txt'));
    const leak = await requestTool('leak', 'workspace.read', { path: 'leak.txt' });
    assert.equal(leak.status, 'failed');
    assert.match(leak.error, /符号链接/);
    const blockedDir = { path: 'leak.txt', content: 'x' };
    await assert.rejects(() => registry.get('workspace.write').execute(blockedDir), /符号链接/);

    const history = store.getMessages('smoke');
    assert.ok(history.length >= 6);
    assert.ok(store.getEvents(pending.runId).some((event) => event.type === 'APPROVAL_REQUESTED'));
    assert.ok(store.getEvents(pending.runId).some((event) => event.type === 'POLICY_EVALUATED'));

    // 关闭当前连接后重新打开，确认状态来自 SQLite 而不是进程内数组。
    store.close();
    const reopened = new Store(db);
    assert.ok(reopened.getMessages('smoke').some((message) => message.toolArgs?.content === '你好 Harness'));
    assert.ok(reopened.getEvents(approved.runId).some((event) => event.type === 'RUN_FINISHED'));
    reopened.close();
    console.log('PersonalHarness smoke tests passed');
} finally {
    try { store.close(); } catch {
        // 已在持久化重启断言前关闭
    }
    rmSync(dir, { recursive: true, force: true });
}
