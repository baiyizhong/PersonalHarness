import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import type { HarnessEvent, Message, RunResult, Session } from '@personal-harness/core';

const ph = path.resolve(import.meta.dirname, '../ph');
const exec = promisify(execFile);

function call(id: string, name: string, args: Record<string, string>) {
    return { tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
}

async function fixture(t: TestContext, replies: object[] = []) {
    const dir = mkdtempSync(path.join(tmpdir(), 'ph-cli-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const db = path.join(dir, 'ph.db');
    const workspace = path.join(dir, 'work');
    // Isolate both configuration paths. Never inherit the developer's API credentials.
    const env: NodeJS.ProcessEnv = { HOME: dir, USERPROFILE: dir, HARNESS_DB: db };
    if (replies.length) {
        const server = createServer((req, res) => {
            req.resume();
            const message = replies.shift();
            if (!message || req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer fixture') {
                res.writeHead(400).end();
                return;
            }
            res.end(JSON.stringify({ choices: [{ message }] }));
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        t.after(() => { server.close(); assert.equal(replies.length, 0); });
        const address = server.address();
        assert.ok(address && typeof address !== 'string');
        env.LLM_BASE_URL = 'http://127.0.0.1:' + address.port + '/v1';
        env.LLM_API_KEY = 'fixture';
        env.LLM_MODEL = 'fixture';
    }
    const run = (args: string[], work = workspace) =>
        exec(process.execPath, [ph, ...args], {
            cwd: dir, encoding: 'utf8', timeout: 10_000, env: { ...env, HARNESS_WORKSPACE: work },
        });
    async function cli<T>(args: string[]): Promise<T> {
        return JSON.parse((await run(args)).stdout);
    }
    return { db, workspace, dir, cli, run };
}

test('help and version do not create a database or a workspace', async t => {
    const { run, db, workspace } = await fixture(t);
    assert.match((await run([])).stdout, /ph run/);
    assert.equal((await run(['--version'])).stdout.trim(), '0.2.0');
    assert.equal(existsSync(db), false);
    assert.equal(existsSync(workspace), false);
    await assert.rejects(run(['run', 'demo']), /缺少 消息/);
    await assert.rejects(run(['invalid']), /未知命令/);
});

test('without credentials run fails before persistence and local queries still work', async t => {
    const { db, workspace, run, cli } = await fixture(t);
    await assert.rejects(run(['model']), /未配置模型/);
    await assert.rejects(run(['run', 'demo', '计算 1+1']), /未配置模型/);
    assert.equal(existsSync(db), false);
    assert.equal(existsSync(workspace), false);
    assert.ok((await cli<unknown[]>(['tools'])).length > 0);
    assert.deepEqual(await cli(['sessions']), []);
    assert.deepEqual(await cli(['history', 'demo']), []);
    assert.deepEqual(await cli(['events', 'missing']), []);
    assert.equal(await cli(['pending', 'demo']), null);
});

test('ph preserves session history and resumes an approval across processes', async t => {
    const { cli, run, dir, workspace } = await fixture(t, [
        call('write', 'workspace.write', { path: '示例.txt', content: '迁移成功' }),
        { content: '已写入' },
        call('read', 'workspace.read', { path: '示例.txt' }),
        { content: '迁移成功' },
    ]);
    const pending = await cli<RunResult>(['run', 'a', '写入 示例.txt 内容为迁移成功']);
    const target = path.join(workspace, '示例.txt');
    assert.equal(pending.status, 'waiting_approval');
    assert.equal(existsSync(target), false);
    const session = (await cli<Session[]>(['sessions']))[0];
    assert.equal(session?.pending, 1);
    assert.equal(session.title, '写入 示例.txt 内容为迁移成功');
    assert.equal((await cli<{ runId: string }>(['pending', 'a'])).runId, pending.runId);
    const approve = ['approve', pending.runId, 'approve'];
    const other = path.join(dir, 'other');
    await assert.rejects(run(approve, other), /工作区/);
    assert.equal(existsSync(path.join(other, '示例.txt')), false);
    const result = await cli<RunResult>(approve);
    assert.equal(result.runId, pending.runId);
    assert.equal(result.status, 'succeeded');
    assert.equal(readFileSync(target, 'utf8'), '迁移成功');
    assert.equal(await cli(['pending', 'a']), null);
    await assert.rejects(run(approve), /没有待处理的审批/);
    const history = await cli<Message[]>(['history', 'a']);
    assert.equal(history[1]?.toolCallId, 'write');
    assert.equal(history[2]?.toolCallId, 'write');
    const events = await cli<HarnessEvent[]>(['events', pending.runId]);
    assert.equal(events.filter(e => e.type === 'TOOL_FINISHED').length, 1);
    assert.equal(events.at(-1)?.type, 'RUN_FINISHED');
    const read = await cli<RunResult>(['run', 'b', '读取 示例.txt']);
    assert.match(read.answer ?? '', /迁移成功/);
    assert.equal((await cli<Message[]>(['history', 'b']))[2]?.content, '迁移成功');
    assert.equal((await cli<Message[]>(['history', 'a'])).length, history.length);
});

test('denied writes stay denied across CLI restarts', async t => {
    const { cli, run, workspace } = await fixture(t, [
        call('write', 'workspace.write', { path: 'x.txt', content: 'blocked' }),
    ]);
    const p = await cli<RunResult>(['run', 's', '写入 x.txt 内容为blocked']);
    assert.equal((await cli<RunResult>(['approve', p.runId, 'deny'])).status, 'cancelled');
    await assert.rejects(run(['approve', p.runId, 'approve']), /没有待处理的审批/);
    assert.equal(existsSync(path.join(workspace, 'x.txt')), false);
});
