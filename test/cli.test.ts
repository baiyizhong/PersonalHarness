import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import type { HarnessEvent, Message, RunResult, Session, Settings } from '@personal-harness/core';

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
    const requests: { temperature: number; messages: { role: string; content: string; tool_call_id?: string; tool_calls?: { id: string }[] }[]; tools?: unknown[] }[] = [];
    if (replies.length) {
        const server = createServer(async (req, res) => {
            let raw = '';
            req.setEncoding('utf8');
            for await (const chunk of req) raw += chunk;
            requests.push(JSON.parse(raw));
            const message = replies.shift();
            if (!message || req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer fixture') {
                res.writeHead(400).end();
                return;
            }
            if ('limited' in message) {
                res.writeHead(429, { 'Retry-After': '0' }).end();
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
    return { db, workspace, dir, cli, run, requests, env };
}

test('help and version do not create a database or a workspace', async t => {
    const { run, db, workspace } = await fixture(t);
    assert.match((await run([])).stdout, /ph run/);
    assert.equal((await run(['--version'])).stdout.trim(), '0.2.3');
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

test('04 batch: HTTP keeps one assistant message and ordered IDs across CLI restarts', async t => {
    const calls = [
        ...call('one', 'calculator', { expression: '6*7' }).tool_calls,
        ...call('two', 'workspace.write', { path: 'out', content: '42' }).tool_calls,
        ...call('three', 'workspace.read', { path: 'out' }).tool_calls,
    ];
    const { cli, requests } = await fixture(t, [{ tool_calls: calls }, { content: 'done' }]);
    const run = await cli<RunResult>(['run', 'demo', 'test']);
    assert.equal(run.status, 'waiting_approval');
    assert.equal(requests.length, 1);
    assert.equal(run.toolCalls, 2);
    const done = await cli<RunResult>(['approve', run.runId, 'approve']);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.step, 2);
    assert.equal(done.toolCalls, 3);
    assert.equal(requests.length, 2);
    const messages = requests[1]!.messages;
    assert.deepEqual(messages.map(m => m.role), ['system', 'user', 'assistant', 'tool', 'tool', 'tool']);
    assert.deepEqual(messages[2]?.tool_calls, calls);
    assert.deepEqual(messages.slice(3).map(m => m.tool_call_id), ['one','two','three']);
    assert.equal(messages[3]?.content, '42');
    assert.equal(messages[5]?.content, '42');
});

test('01 recover: malformed JSON is returned as a tool error, never run as empty arguments', async t => {
    const invalid = { id: 'bad', type: 'function', function: { name: 'workspace.list', arguments: '{' } };
    const { cli, requests } = await fixture(t, [{ tool_calls: [invalid] }, { content: 'corrected' }]);
    const run = await cli<RunResult>(['run', 'demo', 'test']);
    assert.equal(run.status, 'succeeded');
    assert.deepEqual(requests[1]?.messages.at(-2)?.tool_calls, [invalid]);
    assert.equal(JSON.parse(requests[1]!.messages.at(-1)!.content).code, 'INVALID_ARGUMENTS');
});

test('03 budget: the HTTP request omits tools on the last step and asks for a summary', async t => {
    const { cli, requests } = await fixture(t, [
        ...Array.from({ length: 7 }, (_, i) => call(String(i), 'calculator', { expression: '1/0' })),
        { content: '无法完成' },
    ]);
    const run = await cli<RunResult>(['run', 'demo', 'test']);
    assert.equal(run.status, 'incomplete');
    assert.equal(run.answer, '无法完成');
    assert.equal(requests.length, 8);
    assert.ok(requests[6]?.tools?.length);
    assert.equal(requests[7]?.tools, undefined);
    assert.match(requests[7]!.messages[0]!.content, /禁止调用工具/);
});

test('config merges per field, keeps credentials private and works offline', async t => {
    const { cli, env, dir, db, workspace } = await fixture(t);
    assert.equal((await cli<Settings>(['config'])).agent.maxSteps, 8);
    const home = path.join(dir, '.personalharness');
    mkdirSync(home);
    writeFileSync(path.join(home, 'config.json'), JSON.stringify({
        agent: { maxSteps: 6, maxToolCalls: 9 }, tools: { command: { timeoutMs: 700 } },
        providers: { hidden: { baseUrl: 'https://private.invalid' } },
    }));
    writeFileSync(path.join(home, 'auth.json'), 'invalid');
    assert.equal((await cli<Settings>(['config'])).agent.maxSteps, 6);
    env.HARNESS_AGENT_MAX_STEPS = '5';
    env.HARNESS_TOOLS_COMMAND_MAX_OUTPUT_BYTES = '128';
    env.LLM_API_KEY = 'secret-value';
    assert.equal((await cli<Settings>(['config'])).agent.maxSteps, 5);
    const config = await cli<Settings>(['--set', 'agent.maxSteps=3', '--set', 'model.temperature=0', 'config']);
    assert.deepEqual(config.agent, { maxSteps: 3, maxToolCalls: 9, approvalTtlMs: 600000 });
    assert.deepEqual(config.tools.command, { timeoutMs: 700, maxOutputBytes: 128 });
    assert.equal(config.model.temperature, 0);
    assert.doesNotMatch(JSON.stringify(config), /secret-value|private.invalid/);
    assert.ok(!existsSync(db) && !existsSync(workspace));
});

test('config rejects invalid values and unknown fields before creating a run', async t => {
    const { run, env, dir, db, workspace } = await fixture(t);
    await assert.rejects(run(['--set', 'agent.maxStep=1', 'run', 'a', 'hi']), /未知配置/);
    env.HARNESS_MODEL_TEMPERATURE = 'NaN';
    await assert.rejects(run(['run', 'a', 'hi']), /model.temperature/);
    delete env.HARNESS_MODEL_TEMPERATURE;
    const home = path.join(dir, '.personalharness');
    mkdirSync(home);
    writeFileSync(path.join(home, 'config.json'), '{"tools":{"file":{"maxBytes":"1"}}}');
    await assert.rejects(run(['run', 'a', 'hi']), /tools.file.maxBytes/);
    assert.ok(!existsSync(db) && !existsSync(workspace));
});

test('config reaches model HTTP and preserves a smaller run budget across approvals', async t => {
    const { cli, requests, dir, workspace } = await fixture(t, [
        call('w', 'workspace.write', { path: 'ok', content: '中' }), { content: 'done' },
    ]);
    const home = path.join(dir, '.personalharness');
    mkdirSync(home);
    writeFileSync(path.join(home, 'config.json'), '{"model":{"temperature":0.75},"tools":{"file":{"maxBytes":3}}}');
    const pending = await cli<RunResult>(['--set', 'agent.maxSteps=2', 'run', 'a', 'write']);
    assert.equal(pending.status, 'waiting_approval');
    const result = await cli<RunResult>(['approve', pending.runId, 'approve']);
    assert.equal(result.status, 'incomplete');
    assert.equal(readFileSync(path.join(workspace, 'ok'), 'utf8'), '中');
    assert.equal(requests[0]?.temperature, 0.75);
    assert.equal(requests[1]?.tools, undefined);
});

test('config enforces UTF-8 bytes before approval and again before execution', async t => {
    const write = call('w', 'workspace.write', { path: 'out', content: '中文' });
    const { cli, workspace, env } = await fixture(t, [write, { content: 'too big' }, write]);
    env.HARNESS_TOOLS_FILE_MAX_BYTES = '5';
    const rejected = await cli<RunResult>(['run', 'a', 'write']);
    assert.equal(rejected.status, 'succeeded');
    const history = await cli<Message[]>(['history', 'a']);
    assert.equal(JSON.parse(history.find(m => m.role === 'tool')!.content).code, 'INVALID_ARGUMENTS');
    const pending = await cli<RunResult>(['--set', 'tools.file.maxBytes=6', 'run', 'b', 'write']);
    assert.equal(pending.status, 'waiting_approval');
    const result = await cli<RunResult>(['approve', pending.runId, 'approve']);
    assert.equal(result.status, 'failed');
    assert.ok(!existsSync(path.join(workspace, 'out')));
});

test('config maxRetries=0 makes one HTTP attempt on rate limit', async t => {
    const { cli, requests } = await fixture(t, [{ limited: true }]);
    const result = await cli<RunResult>(['--set', 'model.maxRetries=0', 'run', 'a', 'hi']);
    assert.equal(result.status, 'failed');
    assert.match(result.error!, /429/);
    assert.equal(requests.length, 1);
});

test('config preserves a tool budget across approval and skips the batch tail', async t => {
    const { cli, requests, workspace } = await fixture(t, [
        { tool_calls: [
            ...call('one', 'workspace.write', { path: 'one', content: '1' }).tool_calls,
            ...call('two', 'workspace.write', { path: 'two', content: '2' }).tool_calls,
        ] },
        { content: 'only one' },
    ]);
    const pending = await cli<RunResult>(['--set', 'agent.maxToolCalls=1', 'run', 'a', 'write']);
    const result = await cli<RunResult>(['approve', pending.runId, 'approve']);
    assert.equal(result.status, 'incomplete');
    assert.equal(result.toolCalls, 1);
    assert.equal(requests[1]?.tools, undefined);
    assert.equal(readFileSync(path.join(workspace, 'one'), 'utf8'), '1');
    assert.ok(!existsSync(path.join(workspace, 'two')));
});

test('session approval shows a bounded preview, keeps JSON details and accepts deny by session', async t => {
    const content = '开头\n' + '中'.repeat(120) + '尾部';
    const { cli, run, requests, workspace } = await fixture(t, [
        call('w', 'workspace.write', { path: 'user_profile.md', content }),
    ]);
    const waiting = await cli<RunResult>(['run', 'memory', '写入档案']);
    assert.match(waiting.message!, /user_profile.md/);
    assert.match(waiting.message!, /已截断/);
    assert.doesNotMatch(waiting.message!, /尾部/);
    await assert.rejects(run(['run', 'memory', '继续']), (error: Error & { stderr?: string }) => {
        assert.match(error.stderr!, /workspace.write/);
        assert.match(error.stderr!, /ph approve memory deny/);
        assert.match(error.stderr!, /user_profile.md/);
        return true;
    });
    await assert.rejects(run(['approve', 'memory']), /非交互终端/);
    const preview = await cli<{ args: { content: string } }>(['pending', 'memory']);
    assert.equal(preview.args.content, content);
    assert.equal((await cli<RunResult>(['approve', 'memory', 'deny'])).status, 'cancelled');
    assert.equal(requests.length, 1);
    assert.equal(existsSync(path.join(workspace, 'user_profile.md')), false);
});

test('session approval preserves run id and supports session IDs starting with run_', async t => {
    const { cli, workspace } = await fixture(t, [
        call('w', 'workspace.write', { path: 'note', content: 'ok' }), { content: 'done' },
    ]);
    const waiting = await cli<RunResult>(['run', 'run_notes', '写入']);
    const result = await cli<RunResult>(['approve', '--session', 'run_notes', 'approve']);
    assert.equal(result.runId, waiting.runId);
    assert.equal(result.status, 'succeeded');
    assert.equal(readFileSync(path.join(workspace, 'note'), 'utf8'), 'ok');
});

test('expired pending query works without a key and closes the call just once', async t => {
    const { cli, env } = await fixture(t, [call('w', 'workspace.write', { path: 'file', content: 'abc' })]);
    const waiting = await cli<RunResult>(['--set', 'agent.approvalTtlMs=1', 'run', 'expired', 'write']);
    delete env.LLM_API_KEY;
    assert.equal(await cli(['pending', 'expired']), null);
    assert.equal(await cli(['pending', 'expired']), null);
    const sessions = await cli<Session[]>(['sessions']);
    assert.equal(sessions[0]?.pending, 0);
    const events = await cli<HarnessEvent[]>(['events', waiting.runId]);
    assert.equal(events.filter(e => e.type === 'APPROVAL_RESOLVED' && e.payload.decision === 'expired').length, 1);
    const results = (await cli<Message[]>(['history', 'expired'])).filter(m => m.role === 'tool');
    assert.equal(results.length, 1);
    assert.equal(JSON.parse(results[0]!.content).code, 'EXPIRED');
});

test('chat uses session history without tools, rejects unsolicited writes and leaves run tools available', async t => {
    const { cli, requests, workspace } = await fixture(t, [
        { content: '已记住' }, { content: '小周' }, call('w', 'workspace.write', { path: 'profile', content: 'x' }),
        { content: 'ok' },
    ]);
    await cli(['run', 'memory', '请记住我叫小周']);
    assert.match(requests[0]!.messages[0]!.content, /当前会话历史/);
    const answer = await cli<RunResult>(['chat', 'memory', '我叫什么名字']);
    assert.equal(answer.answer, '小周');
    assert.ok(requests[1]!.messages.some(m => m.content === '请记住我叫小周'));
    assert.equal(requests[1]!.tools, undefined);
    const blocked = await cli<RunResult>(['chat', 'memory', '记住我的偏好']);
    assert.equal(blocked.status, 'incomplete');
    assert.equal(blocked.toolCalls, 0);
    assert.equal(await cli(['pending', 'memory']), null);
    assert.ok(!existsSync(path.join(workspace, 'profile')));
    await cli(['run', 'memory', '继续']);
    assert.ok(requests[3]!.tools?.length);
});
