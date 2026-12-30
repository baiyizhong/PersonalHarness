import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Store, snapshot } from '@personal-harness/core';
import { dataPaths, prepareData } from '../packages/cli/src/data.ts';

function fixture(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), 'ph-home-'));
    const home = join(root, 'home');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const cli = (workspace: string, ...args: string[]) => JSON.parse(execFileSync(process.execPath,
        [resolve('ph'), ...args], { cwd: root, encoding: 'utf8', stdio: 'pipe',
            env: { HOME: home, USERPROFILE: home, HARNESS_WORKSPACE: workspace } }));
    return { root, home, cli };
}

test('first access snapshots the legacy WAL once, preserving the source and pending state', async t => {
    const { root, home } = fixture(t);
    const legacy = join(root, 'data', 'harness.db');
    const old = new Store(legacy);
    t.after(() => old.close());
    old.createRun({ id: 'r', sessionId: 'memory', input: 'hello', createdAt: 'now', status: 'waiting_approval' });
    old.addMessage({ sessionId: 'memory', runId: 'r', role: 'user', content: '你好' });
    old.createApproval({ runId: 'r', id: 'a', toolName: 'workspace.write', argsJson: '{}', callId: 'w',
        status: 'pending', argsHash: 'hash', createdAt: 'now', expiresAt: '2099-01-01' });
    assert.ok(statSync(legacy + '-wal').size);
    const before = readFileSync(legacy);
    const paths = dataPaths(root, {}, home);
    assert.equal(paths.migrationSource, legacy);
    assert.ok(!existsSync(paths.dbFile));
    await prepareData(paths);
    assert.deepEqual(readFileSync(legacy), before);
    assert.equal(dataPaths(root, {}, home).migrationSource, null);
    const migrated = new Store(paths.dbFile);
    try {
        assert.deepEqual(migrated.getMessages('memory'), old.getMessages('memory'));
        assert.equal(migrated.getPendingApproval('r')?.id, 'a');
        migrated.addMessage({ sessionId: 'memory', role: 'assistant', content: 'ok' });
        await prepareData(dataPaths(root, {}, home));
        assert.equal(migrated.getMessages('memory').length, 2);
        assert.equal(old.getMessages('memory').length, 1);
    } finally {
        migrated.close();
    }
    assert.equal(dataPaths(root, { HARNESS_WORKSPACE: join(root, 'new') }, home).migrationSource, null);
    assert.equal(dataPaths(root, { HARNESS_DB: legacy }, home).dbFile, legacy);
});

test('workspace identity isolates sessions, stays stable across symlinks and needs no credentials', t => {
    const { root, home, cli } = fixture(t);
    const a = join(root, 'a');
    const b = join(root, 'b');
    const paths = cli(a, 'data');
    assert.ok(!existsSync(home));
    assert.notEqual(paths.dbFile, cli(b, 'data').dbFile);
    assert.deepEqual(cli(a, 'sessions'), []);
    const store = new Store(paths.dbFile);
    store.addMessage({ sessionId: 'demo', role: 'user', content: 'private' });
    store.close();
    assert.equal(cli(a, 'history', 'demo')[0].content, 'private');
    assert.deepEqual(cli(b, 'history', 'demo'), []);
    if (process.platform !== 'win32') {
        symlinkSync(root, join(root, 'alias'));
        assert.equal(cli(join(root, 'alias', 'a'), 'data').dbFile, paths.dbFile);
        assert.equal(statSync(paths.dbFile).mode & 0o077, 0);
    }
});

test('JSONL round trip and Markdown preserve text, tool calls and project boundaries', t => {
    const { root, cli } = fixture(t);
    const workspace = join(root, 'project');
    const paths = cli(workspace, 'data');
    cli(workspace, 'sessions');
    const store = new Store(paths.dbFile);
    const sessionId = '../notes/个人';
    store.addMessage({ sessionId, role: 'user', content: '你好\n```\n<img src="x">' });
    store.addMessage({ sessionId, role: 'assistant', content: '', toolCalls: [
        { callId: 'a', toolName: 'calculator', args: { expression: '2*3' } },
    ] });
    store.addMessage({ sessionId, role: 'tool', toolName: 'calculator', toolCallId: 'a', content: '6' });
    const messages = store.getMessages(sessionId);
    store.close();
    const { file } = cli(workspace, 'export', sessionId);
    assert.equal(resolve(file, '..'), paths.exportsDir);
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0);
    const md = cli(workspace, 'export', sessionId, '--format', 'markdown');
    assert.match(readFileSync(md.file, 'utf8'), /````\n你好/);
    assert.throws(() => cli(workspace, 'import', file), /会话已存在/);
    cli(workspace, 'import', file, 'copy');
    assert.deepEqual(cli(workspace, 'history', 'copy'), messages);
    assert.equal(cli(workspace, 'pending', 'copy'), null);
    writeFileSync(file, '{"version":1,"sessionId":"x","message":{"role":"system"}}\n', { flag: 'a' });
    assert.throws(() => cli(workspace, 'import', file, 'bad'), /JSONL/);
    assert.deepEqual(cli(workspace, 'history', 'bad'), []);
});

test('backup and restore require a valid source and never overwrite databases', async t => {
    const { root, cli } = fixture(t);
    const a = join(root, 'a');
    const b = join(root, 'b');
    cli(a, 'sessions');
    const store = new Store(cli(a, 'data').dbFile);
    store.addMessage({ sessionId: 'one', role: 'user', content: 'saved' });
    store.close();
    const { backup } = cli(a, 'data', 'backup');
    cli(b, 'data', 'restore', backup);
    assert.equal(cli(b, 'history', 'one')[0].content, 'saved');
    assert.throws(() => cli(b, 'data', 'restore', backup), /拒绝覆盖/);
    assert.throws(() => cli(a, 'data', 'backup', backup), /拒绝覆盖/);
    const bad = join(root, 'bad.db');
    writeFileSync(bad, 'bad data');
    const out = join(root, 'out.db');
    await assert.rejects(snapshot(bad, out));
    assert.ok(!existsSync(out));
});
