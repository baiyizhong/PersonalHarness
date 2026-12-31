import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Store } from '@personal-harness/core';
import { decodeStream } from '../packages/core/src/models/openai-stream.ts';

const data = (value: object) => 'data: ' + JSON.stringify(value) + '\r\n\r\n';
const chunk = (delta: object, finish_reason: string | null = null) =>
    data({ choices: [{ index: 0, delta, finish_reason }] });
const done = 'data: [DONE]\r\n\r\n';
const end = chunk({}, 'stop') + done;
const part = (index: number, args: string, name = '', id = '') =>
    ({ index, id, function: { name, arguments: args } });

function parse(raw: string, onText: (text: string) => void = () => {}) {
    const bytes = new TextEncoder().encode(raw);
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
            controller.close();
        },
    });
    return decodeStream(body, 'fixture', 1, { onText });
}

test('SSE tolerates byte splits, CRLF, comments, multiline events and usage after finish', async () => {
    const texts: string[] = [];
    const result = await parse(': ping\n\ndata: {"choices":\ndata: []}\n\n' +
        chunk({ role: 'assistant', reasoning_content: 'private' }) +
        chunk({ content: '你好' }) + chunk({ content: '🌊' }, 'stop') +
        data({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } }) + done,
    text => texts.push(text));
    assert.deepEqual(texts, ['你好', '🌊']);
    assert.deepEqual(result, { kind: 'final', content: '你好🌊', model: 'fixture', rateLimitRetries: 1,
        usage: { input: 3, output: 4, total: 7 } });
});

test('interleaved calls are assembled in index order without streaming tool arguments', async () => {
    const result = await parse(chunk({ tool_calls: [part(1, '{"x":', 'b', 'id2'), part(0, '{', 'work', 'id1')] }) +
        chunk({ tool_calls: [part(0, '}', 'space.list'), part(1, '2}')] }, 'tool_calls') + done,
    () => assert.fail('tool data leaked'));
    assert.equal(result.kind, 'tool_calls');
    assert.deepEqual(result.calls, [
        { callId: 'id1', toolName: 'workspace.list', args: {} },
        { callId: 'id2', toolName: 'b', args: { x: 2 } },
    ]);
});

test('missing finish, incomplete tools, provider errors and malformed frames fail closed', async () => {
    for (const raw of [
        chunk({ content: 'partial' }) + done, chunk({ content: 'partial' }, 'length') + done,
        chunk({ content: 'partial' }, 'content_filter') + done, chunk({ content: 'partial' }, 'stop'),
        chunk({ tool_calls: [part(1, '{}', 'a', 'c')] }, 'tool_calls') + done,
        chunk({ tool_calls: [part(0, '{}', 'a', 'c')] }, 'stop') + done,
        chunk({}, 'tool_calls') + done, 'data: invalid\n\n', data({ error: { message: 'private' } }),
    ]) await assert.rejects(parse(raw), error => error instanceof Error && !error.message.includes('private'));
});

async function fixture(t: TestContext, reply: (res: ServerResponse, n: number) => void) {
    const dir = mkdtempSync(join(tmpdir(), 'ph-stream-'));
    const db = join(dir, 'test.db');
    const work = join(dir, 'work');
    const requests: { stream?: boolean; tools?: unknown[]; messages: { role: string }[] }[] = [];
    const server = createServer(async (req, res) => {
        let body = '';
        for await (const block of req) body += block;
        requests.push(JSON.parse(body));
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        reply(res, requests.length);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        server.closeAllConnections();
        server.close();
        rmSync(dir, { recursive: true, force: true });
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const port = address.port;
    function start(...args: string[]) {
        const child = spawn(process.execPath, [resolve('ph'), ...args], {
            cwd: dir, timeout: 8000, env: { HOME: dir, USERPROFILE: dir, HARNESS_DB: db, HARNESS_WORKSPACE: work,
                LLM_API_KEY: 'fixture', LLM_BASE_URL: 'http://127.0.0.1:' + port + '/v1' },
        });
        let stdout = '', stderr = '';
        child.stdout.setEncoding('utf8').on('data', s => { stdout += s; });
        child.stderr.setEncoding('utf8').on('data', s => { stderr += s; });
        const finished = once(child, 'close').then(([code]) => ({ code, stdout, stderr }));
        return { child, finished };
    }
    return { start, db, work, requests };
}

test('CLI displays the first token before the server can finish, then persists one answer', async t => {
    let finish: () => void;
    const { start, db, requests } = await fixture(t, res => {
        res.write(chunk({ content: '先' }));
        finish = () => res.end(chunk({ content: '后' }) + end);
    });
    const { child, finished } = start('--stream', 'chat', 's', 'hello');
    child.stdout.once('data', () => finish());
    assert.deepEqual(await finished, { code: 0, stdout: '先后\n', stderr: '' });
    assert.equal(requests[0]?.stream, true);
    assert.equal(requests[0]?.tools, undefined);
    const store = new Store(db);
    assert.deepEqual(store.getMessages('s').map(m => m.content), ['hello', '先后']);
    store.close();
});

const write = chunk({ tool_calls: [part(0, '{"path":"doc",', 'workspace.write', 'w')] }) +
    chunk({ tool_calls: [part(0, '"content":"draft"}')] }, 'tool_calls');

test('streaming write waits for a full stream and an explicit approval across CLI processes', async t => {
    const { start, work, requests } = await fixture(t, (res, n) => {
        if (n === 1) res.writeHead(429, { 'Retry-After': '0' }).end();
        else res.end(n === 2 ? write + done : chunk({ content: '完成' }) + end);
    });
    const pending = await start('run', '--stream', 's', 'write').finished;
    assert.equal(pending.code, 0);
    assert.match(pending.stderr, /待审批会话/);
    assert.equal(pending.stdout, '');
    assert.ok(!existsSync(join(work, 'doc')));
    const answer = await start('--stream', 'approve', 's', 'approve').finished;
    assert.deepEqual(answer, { code: 0, stdout: '完成\n', stderr: '' });
    assert.equal(readFileSync(join(work, 'doc'), 'utf8'), 'draft');
    assert.equal(requests.length, 3);
    assert.ok(requests.every(r => r.stream));
    assert.equal(requests[2]?.messages.at(-1)?.role, 'tool');
});

test('broken stream never retries or commits partial text or a tool request', async t => {
    const { start, work, db, requests } = await fixture(t, res => res.end(chunk({ content: 'partial' }) + write));
    const result = await start('--stream', 'run', 's', 'input').finished;
    assert.equal(result.code, 1);
    assert.match(result.stderr, /failed.*DONE/);
    assert.equal(requests.length, 1);
    const store = new Store(db);
    assert.deepEqual(store.getMessages('s').map(m => m.role), ['user']);
    assert.equal(store.getPendingApprovalForSession('s'), null);
    store.close();
    assert.ok(!existsSync(join(work, 'doc')));
});

test('Ctrl+C cancels an open response and records cancellation', { skip: process.platform === 'win32' }, async t => {
    const { start, db } = await fixture(t, res => res.write(chunk({ content: 'partial' })));
    const { child, finished } = start('--stream', 'run', 's', 'input');
    child.stdout.once('data', () => child.kill('SIGINT'));
    const result = await finished;
    assert.equal(result.code, 130);
    assert.match(result.stderr, /cancelled/);
    const store = new Store(db);
    assert.equal(store.db.prepare('SELECT status FROM runs').get()?.status, 'cancelled');
    assert.equal(store.getMessages('s').length, 1);
    store.close();
});

test('JSON-only response is rendered once without resubmitting', async t => {
    const { start, requests } = await fixture(t, res => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { content: 'plain' } }] }));
    });
    assert.deepEqual(await start('--stream', 'chat', 's', 'input').finished, { code: 0, stdout: 'plain\n', stderr: '' });
    assert.equal(requests.length, 1);
});

test('tool steps are separated on screen and final history contains one completed reply', async t => {
    const { start, requests, db } = await fixture(t, (res, n) => {
        if (n === 1) res.end(chunk({ content: '计算中' }) + chunk({
            tool_calls: [part(0, '{"expression":"6*7"}', 'calculator', 'calc')],
        }, 'tool_calls') + done);
        else res.end(chunk({ content: '42' }) + end);
    });
    const result = await start('--stream', 'run', 's', 'calc').finished;
    assert.deepEqual(result, { code: 0, stdout: '计算中\n42\n', stderr: '' });
    assert.equal(requests.length, 2);
    const store = new Store(db);
    assert.deepEqual(store.getMessages('s').map(m => [m.role, m.content]),
        [['user', 'calc'], ['assistant', ''], ['tool', '42'], ['assistant', '42']]);
    store.close();
});

test('chat rejects a streamed tool call even when the model ignores the empty tool list', async t => {
    const { start, work, db } = await fixture(t, res => res.end(write + done));
    const result = await start('--stream', 'chat', 's', 'chat').finished;
    assert.equal(result.code, 1);
    assert.match(result.stderr, /incomplete.*纯对话/);
    const store = new Store(db);
    assert.equal(store.getPendingApprovalForSession('s'), null);
    assert.match(store.getMessages('s').at(-1)!.content, /SKIPPED/);
    store.close();
    assert.ok(!existsSync(join(work, 'doc')));
});
