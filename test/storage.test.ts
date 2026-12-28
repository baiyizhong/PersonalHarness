import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { EventType, RunStatus, Store, nowIso } from '@personal-harness/core';

test('Store reopens one database with session, run, ordered messages, events and pending approval intact', t => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-storage-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'nested', 'test.db');
    const createdAt = nowIso();
    const run = { id: 'r', sessionId: 's', input: 'write', status: RunStatus.WAITING_APPROVAL, createdAt };
    const call = { toolName: 'workspace.write', callId: 'a', args: { path: 'file', content: '42' } };
    const pendingTool = { ...call, step: 1, limits: { maxSteps: 3, maxToolCalls: 2 } };
    const store = new Store(file);
    try {
        store.createRun({ ...run, pendingTool, step: 1, toolCalls: 1 });
        store.addMessage({ sessionId: 's', role: 'user', content: 'previous' });
        store.addMessage({ sessionId: 's', runId: 'r', role: 'assistant', content: '', toolCalls: [call] });
        store.addEvent('r', EventType.MODEL_REQUESTED, { step: 1 });
        store.createApproval({
            id: 'approval', runId: 'r', toolName: call.toolName, callId: call.callId, status: 'pending',
            argsHash: 'hash', argsJson: JSON.stringify(call.args), createdAt, expiresAt: createdAt,
        });
    } finally {
        store.close();
    }

    const reopened = new Store(file);
    try {
        assert.equal(reopened.sessions()[0]?.pending, 1);
        assert.deepEqual(reopened.getRun('r')?.pendingTool, pendingTool);
        assert.deepEqual(reopened.getMessages('s').map(m => m.role), ['user', 'assistant']);
        assert.deepEqual(reopened.getMessages('s', 'r')[0]?.toolCalls, [call]);
        assert.deepEqual(reopened.getEvents('r')[0]?.payload, { step: 1 });
        assert.deepEqual(reopened.getPendingApprovalForSession('s')?.args, call.args);
        reopened.resolveApproval('approval', 'denied');
        reopened.updateRun('r', { status: RunStatus.CANCELLED, pending_tool_json: null });
        assert.throws(() => reopened.resolveApproval('approval', 'approved'), /已被处理/);
        assert.equal(reopened.getPendingApproval('r'), null);
        assert.equal(reopened.sessions()[0]?.pending, 0);
    } finally {
        reopened.close();
    }
});
