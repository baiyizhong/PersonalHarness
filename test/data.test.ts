import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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

test('project migration prefers per-workspace data and preserves archives and later changes', async t => {
    const { root, home } = fixture(t);
    const { project, userDir } = dataPaths(root, {}, home);
    const previous = join(userDir, 'data', project, 'harness.db');
    for (const [file, text] of [[join(root, 'data', 'harness.db'), 'old'], [previous, 'latest']] as const) {
        const store = new Store(file);
        store.addMessage({ sessionId: 'memory', role: 'user', content: text });
        store.close();
    }
    for (const dir of ['sessions', 'backups', 'memory']) {
        const folder = join(userDir, dir, project);
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, 'saved'), dir);
    }
    const paths = dataPaths(root, {}, home);
    assert.equal(paths.migrationSource, previous);
    await prepareData(paths);
    const meta = JSON.parse(readFileSync(join(paths.projectDir, 'project.json'), 'utf8'));
    assert.deepEqual(meta, { id: project, name: paths.name, workspace: paths.workspace });
    const store = new Store(paths.dbFile);
    assert.equal(store.getMessages('memory')[0]?.content, 'latest');
    store.close();
    for (const dir of ['sessions', 'backups', 'memory']) {
        assert.equal(readFileSync(join(paths.projectDir, dir, 'saved'), 'utf8'), dir);
        assert.ok(existsSync(join(userDir, dir, project, 'saved')));
    }
    writeFileSync(join(paths.sessionsDir, 'saved'), 'changed');
    await prepareData(dataPaths(root, {}, home));
    assert.equal(readFileSync(join(paths.sessionsDir, 'saved'), 'utf8'), 'changed');
});

test('project commands show readable names, and separate workspaces with the same name', t => {
    const { root, cli } = fixture(t);
    const a = join(root, 'a', '同名项目');
    const b = join(root, 'b', '同名项目');
    assert.deepEqual(cli(a, 'projects'), []);
    const info = cli(a, 'project', 'info');
    assert.equal(info.projectDir, join(info.userDir, 'projects', '同名项目-' + info.project.slice(0, 8)));
    assert.ok(!existsSync(info.projectDir));
    cli(a, 'sessions');
    cli(b, 'sessions');
    const list = cli(a, 'projects');
    assert.equal(list.length, 2);
    assert.notEqual(list[0].id, list[1].id);
    assert.notEqual(list[0].projectDir, list[1].projectDir);
    assert.equal(cli(b, 'data').dbFile, join(cli(b, 'project', 'info').projectDir, 'harness.db'));
});

test('failed project migration never publishes partial data and can be retried', async t => {
    const { root, home } = fixture(t);
    const { project, userDir } = dataPaths(root, {}, home);
    const folder = join(userDir, 'data', project);
    mkdirSync(folder, { recursive: true });
    const file = join(folder, 'harness.db');
    writeFileSync(file, 'broken');
    const paths = dataPaths(root, {}, home);
    await assert.rejects(prepareData(paths));
    assert.ok(!existsSync(paths.projectDir));
    assert.equal(readFileSync(file, 'utf8'), 'broken');
    writeFileSync(file, '');
    new Store(file).close();
    await prepareData(paths);
    assert.ok(existsSync(paths.dbFile));
    writeFileSync(join(paths.projectDir, 'project.json'), '{}');
    assert.throws(() => dataPaths(root, {}, home), /元数据/);
});

test('v0.2.4 IDs and duplicate exports migrate once, aliases can change without moving files', t => {
    const { root, cli } = fixture(t);
    const run = (...args: string[]) => cli(root, ...args);
    const paths = run('data');
    run('sessions');
    const old = new Store(paths.dbFile);
    old.db.exec(`
        DROP TABLE jsonl_sync;
        DROP INDEX idx_session_alias;
        ALTER TABLE sessions DROP COLUMN alias;
        INSERT INTO sessions(id, created_at, updated_at) VALUES ('private', 'a', 'b');
        INSERT INTO runs(id, session_id, input, status, step, tool_calls, created_at, updated_at)
          VALUES ('r', 'private', 'secret title', 'completed', 1, 0, 'a', 'b');
        INSERT INTO messages(session_id, run_id, role, content, created_at)
          VALUES ('private','r','user','hello','a');
    `);
    old.close();
    const legacy = join(paths.userDir, 'sessions', paths.project);
    mkdirSync(legacy, { recursive: true });
    const suffix = '12345678-abcd-4321-bbbb-123456789abc.md';
    for (const dir of [legacy, paths.sessionsDir]) writeFileSync(join(dir, 'private-' + suffix), 'original');
    run('data', 'migrate');
    const info = run('session', 'info', 'private');
    assert.match(info.id, /^[0-9a-f-]{36}$/);
    assert.equal(info.file, join(paths.sessionsDir, info.id + '.jsonl'));
    assert.equal(info.syncedMessages, 1);
    assert.deepEqual(JSON.parse(readFileSync(info.file, 'utf8').split('\n')[0]!), { type: 'session', version: 2, id: info.id });
    for (const dir of [legacy, paths.sessionsDir]) assert.ok(!existsSync(join(dir, 'private-' + suffix)));
    assert.equal(readFileSync(join(paths.exportsDir, suffix), 'utf8'), 'original');
    run('data', 'migrate');
    run('session', 'rename', 'private', 'new');
    assert.equal(run('session', 'info', 'new').file, info.file);
    assert.equal(run('history', info.id)[0].content, 'hello');
    assert.deepEqual(run('history', 'private'), []);
    run('import', info.file, 'copy');
    assert.deepEqual(run('history', 'copy'), run('history', 'new'));
    assert.throws(() => run('session', 'rename', 'copy', info.id), /已存在/);
    writeFileSync(join(legacy, 'private-' + suffix), 'different');
    assert.throws(() => run('data', 'migrate'), /不同内容/);
    assert.equal(readFileSync(join(legacy, 'private-' + suffix), 'utf8'), 'different');
    assert.equal(readFileSync(join(paths.exportsDir, suffix), 'utf8'), 'original');
});

test('transcripts append, recover partial writes, respect policy and keep database ahead of failed writes', t => {
    const { root } = fixture(t);
    const db = join(root, 'test.db');
    const directory = join(root, 'sessions');
    const options = { directory, autoJsonl: true, includeToolResults: true, includeSessionTitle: false };
    const sessionId = 'notes';
    let store = new Store(db, { ...options, autoJsonl: false });
    store.createRun({ id: 'r', sessionId, input: 'topic', createdAt: 'now', status: 'waiting_approval' });
    assert.throws(() => store.renameSession(sessionId, 'new'), /待审批/);
    store.addMessage({ sessionId, role: 'user', content: 'one' });
    assert.ok(!existsSync(directory));
    store.close();
    store = new Store(db, options);
    const file = store.sessionInfo(sessionId).file!;
    const inode = statSync(file).ino;
    store.addMessage({ sessionId, role: 'tool', content: 'sensitive', toolName: 'calculator', toolCallId: 'call' });
    assert.equal(statSync(file).ino, inode);
    const whole = readFileSync(file, 'utf8');
    assert.match(whole, /sensitive/);
    store.close();
    writeFileSync(file, '{"partial"', { flag: 'a' });
    new Store(db, options).close();
    assert.equal(readFileSync(file, 'utf8'), whole);
    new Store(db, { ...options, includeToolResults: false, includeSessionTitle: true }).close();
    assert.doesNotMatch(readFileSync(file, 'utf8'), /sensitive/);
    assert.match(readFileSync(file, 'utf8'), /"title":"topic"/);
    rmSync(file);
    mkdirSync(file);
    store = new Store(db, options);
    store.addMessage({ sessionId, role: 'assistant', content: 'three' });
    store.close();
    rmSync(file, { recursive: true });
    store = new Store(db, options);
    assert.equal(store.sessionInfo(sessionId).syncedMessages, 3);
    assert.equal(store.getMessages(sessionId).length, 3);
    assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 4);
    store.close();
});
