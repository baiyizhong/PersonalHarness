import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import {
    configuredModel, describeModel, createHarness, createModel, HarnessRuntime, loadConfig, OpenAICompatibleModel, Store, ToolRegistry,
    type Decision, type Provider, type Tool,
} from '@personal-harness/core';

function fixture(t: TestContext) {
    const workspace = mkdtempSync(path.join(tmpdir(), 'ph-core-'));
    t.after(() => rmSync(workspace, { recursive: true, force: true }));
    return { workspace, dbFile: path.join(workspace, 'db.sqlite') };
}

test('pre-metadata SQLite database upgrades in place and remains readable', t => {
    const { dbFile } = fixture(t);
    const legacy = new DatabaseSync(dbFile);
    legacy.exec(`
        CREATE TABLE messages (
            id INTEGER PRIMARY KEY, session_id TEXT, run_id TEXT, role TEXT,
            content TEXT, tool_call_id TEXT, created_at TEXT
        );
        CREATE TABLE approvals (
            id TEXT PRIMARY KEY, run_id TEXT, tool_name TEXT, args_json TEXT,
            args_hash TEXT, status TEXT, expires_at TEXT, resolved_at TEXT, created_at TEXT
        );
        INSERT INTO messages VALUES(1,'legacy',NULL,'user','saved text',NULL,'2024-01-01');
    `);
    legacy.close();
    for (let i = 0; i < 2; i++) {
        const store = new Store(dbFile);
        try {
            assert.deepEqual(store.getMessages('legacy'), [{
                role: 'user', content: 'saved text', toolCallId: null, toolName: null, toolArgs: null,
            }]);
            assert.ok(store.db.prepare('PRAGMA table_info(approvals)').all().some(row => row.name === 'call_id'));
        } finally {
            store.close();
        }
    }
});

test('undefined harness options preserve configured limits and explicit values take precedence', async t => {
    const paths = fixture(t);
    const file = path.join(paths.workspace, 'config.json');
    const agent = { maxSteps: 1, maxToolCalls: 2, approvalTtlMs: 3000 };
    writeFileSync(file, JSON.stringify({ agent }));
    const config = loadConfig({}, file);
    const model: Provider = {
        async decide() { return { kind: 'tool_call', callId: 'list', toolName: 'workspace.list', args: {} }; },
    };
    const app = createHarness({ ...paths, config, model,
        maxSteps: undefined, maxToolCalls: undefined, approvalTtlMs: undefined });
    t.after(() => app.close());
    const run = await app.runtime.run('demo', 'list');
    assert.equal(run.step, 1);
    assert.equal(run.toolCalls, 0);
    assert.equal(app.runtime.maxToolCalls, agent.maxToolCalls);
    assert.equal(app.runtime.approvalTtlMs, agent.approvalTtlMs);

    const custom = createHarness({ ...paths, config, model, maxSteps: 4, maxToolCalls: 1, approvalTtlMs: 5000 });
    t.after(() => custom.close());
    assert.equal(custom.runtime.maxSteps, 4);
    assert.equal(custom.runtime.maxToolCalls, 1);
    assert.equal(custom.runtime.approvalTtlMs, 5000);
});

test('custom provider and tool honor tool and step budgets', async t => {
    const { dbFile, workspace } = fixture(t);
    const registry = new ToolRegistry(workspace);
    let executions = 0;
    const tool: Tool = {
        id: 'count', description: 'count calls', risk: 'read', requiresApproval: false,
        schema: { type: 'object', properties: {} },
        async execute() { return String(++executions); },
    };
    registry.register(tool);
    const model: Provider = {
        async decide(messages, tools): Promise<Decision> {
            if (tools.length) assert.ok(tools.some(t => t.id === 'count'));
            return { kind: 'tool_call', callId: String(messages.length), toolName: 'count', args: {} };
        },
    };
    const store = new Store(dbFile);
    t.after(() => store.close());
    const limited = new HarnessRuntime({ store, registry, model, maxToolCalls: 1 });
    const run = await limited.run('a', 'start');
    assert.equal(run.status, 'incomplete');
    assert.match(run.error ?? '', /工具调用预算/);
    assert.equal(executions, 1);
    const single = new HarnessRuntime({ store, registry, model, maxSteps: 1 });
    assert.match((await single.run('b', 'start')).error ?? '', /最大步骤/);
    assert.equal(executions, 1);
});

test('expired or altered approvals cannot execute', async t => {
    const { dbFile, workspace } = fixture(t);
    const store = new Store(dbFile);
    t.after(() => store.close());
    const registry = new ToolRegistry(workspace);
    const model: Provider = {
        async decide() {
            return { kind: 'tool_call', callId: 'write', toolName: 'workspace.write', args: { path: 'x.txt', content: 'blocked' } };
        },
    };
    const expired = new HarnessRuntime({ store, registry, model, approvalTtlMs: -1 });
    const first = await expired.run('a', '写入 x.txt 内容为blocked');
    assert.equal((await expired.approve(first.runId, 'approve')).status, 'cancelled');
    const runtime = new HarnessRuntime({ store, registry, model });
    const next = await runtime.run('b', '写入 x.txt 内容为blocked');
    store.db.prepare('UPDATE approvals SET args_json=? WHERE run_id=?')
        .run(JSON.stringify({ path: 'x.txt', content: 'modified' }), next.runId);
    assert.equal((await runtime.approve(next.runId, 'approve')).status, 'failed');
    assert.equal(existsSync(path.join(workspace, 'x.txt')), false);
});

test('OpenAI-compatible HTTP round trip preserves the tool call ID', async t => {
    const paths = fixture(t);
    const requests: { url?: string; auth?: string; body: string }[] = [];
    const server = createServer((req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            requests.push({ url: req.url, auth: req.headers.authorization, body });
            const message = requests.length === 1 ? {
                tool_calls: [{ id: 'math1', function: { name: 'calculator', arguments: '{"expression":"6*7"}' } }],
            } : { content: '42' };
            res.end(JSON.stringify({ choices: [{ message }] }));
        });
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    t.after(() => { server.close(); });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const model = new OpenAICompatibleModel({
        baseUrl: 'http://127.0.0.1:' + address.port + '/v1/', apiKey: 'test-only', model: 'fixture', timeoutMs: 5000,
    });
    const app = createHarness({ ...paths, model });
    t.after(() => app.close());
    const run = await app.runtime.run('api', 'calculate');
    assert.equal(run.answer, '42');
    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.url, '/v1/chat/completions');
    assert.equal(requests[0]?.auth, 'Bearer test-only');
    const messages = JSON.parse(requests[1]!.body).messages;
    assert.equal(messages.at(-2).tool_calls[0].id, 'math1');
    assert.equal(messages.at(-1).tool_call_id, 'math1');
    assert.equal(messages.at(-1).content, '42');
    assert.ok(!JSON.stringify(app.store.getEvents(run.runId)).includes('test-only'));
});

test('provider selection keeps an ambient OpenAI key away from the DeepSeek default', () => {
    assert.throws(() => createModel({}), /LLM_API_KEY/);
    assert.throws(() => createModel({ LLM_API_KEY: '  ', OPENAI_API_KEY: 'fake' }), /OPENAI_BASE_URL/);
    assert.throws(() => createModel({ OPENAI_API_KEY: 'fake' }), /OPENAI_BASE_URL/);
    const explicit = createModel({ OPENAI_API_KEY: 'fake', OPENAI_BASE_URL: 'http://localhost:1234/v1' });
    assert.ok(explicit instanceof OpenAICompatibleModel);
    assert.equal(explicit.baseUrl, 'http://localhost:1234/v1');
});

test('missing configuration and empty credentials fail without falling back to a different provider', t => {
    const { workspace } = fixture(t);
    const file = path.join(workspace, 'config.json');
    assert.throws(() => configuredModel({}, file), /未配置模型/);
    writeFileSync(file, JSON.stringify({
        defaultProvider: 'example', defaultModel: 'unsafe',
        providers: { example: { type: 'openai-compatible', baseUrl: 'http://example.invalid/v1' } },
    }));
    assert.throws(() => configuredModel({}, file), /HTTPS/);
    assert.throws(() => configuredModel({ HARNESS_MODEL_MODE: 'mock', LLM_API_KEY: 'fake' }, file), /已移除/);
    assert.throws(() => configuredModel({ LLM_API_KEY: '', OPENAI_API_KEY: '' }, file), /LLM_API_KEY/);
    const selected = configuredModel({
        LLM_BASE_URL: 'http://127.0.0.1:1234/v1', LLM_MODEL: 'fixture', LLM_API_KEY: 'fake-key',
    }, file);
    assert.deepEqual(describeModel(selected), { modelMode: 'real', model: 'fixture', origin: 'http://127.0.0.1:1234' });
    assert.ok(!JSON.stringify(selected).includes('fake-key'));
});

test('429 retries the rejected decision only and keeps usage, tool IDs and one execution', async t => {
    const paths = fixture(t);
    let attempts = 0;
    const server = createServer((req, res) => {
        req.resume();
        attempts++;
        if (attempts === 2) {
            res.writeHead(429, { 'Retry-After': '0' });
            res.end('do not persist');
            return;
        }
        const message = attempts === 1
            ? { tool_calls: [{ id: 'call', function: { name: 'calculator', arguments: '{"expression":"3*4"}' } }] }
            : { content: '12' };
        res.end(JSON.stringify({ model: 'returned-model', choices: [{ message }],
            usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 } }));
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    t.after(() => { server.close(); });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const model = new OpenAICompatibleModel({
        baseUrl: 'http://127.0.0.1:' + address.port, apiKey: 'fixture', model: 'requested-model', timeoutMs: 5000,
    });
    const app = createHarness({ ...paths, model });
    t.after(() => app.close());
    const run = await app.runtime.run('retry', 'test');
    assert.equal(attempts, 3);
    assert.equal(run.answer, '12');
    assert.equal(run.toolCalls, 1);
    const events = app.store.getEvents(run.runId);
    assert.equal(events.filter(e => e.type === 'TOOL_FINISHED').length, 1);
    const responses = events.filter(e => e.type === 'MODEL_RESPONDED');
    assert.deepEqual(responses.map(r => r.payload.rateLimitRetries), [0, 1]);
    assert.equal(responses[1]?.payload.model, 'returned-model');
    assert.deepEqual(responses[1]?.payload.usage, { input: 9, output: 2, total: 11 });
    assert.ok(!JSON.stringify(events).includes('do not persist'));
});

test('file profile is portable, binds the credential to its origin and keeps secrets out of errors', t => {
    const { workspace } = fixture(t);
    const config = path.join(workspace, 'config.json');
    const auth = path.join(workspace, 'auth.json');
    const settings = {
        defaultProvider: 'example', defaultModel: 'fixture',
        providers: { example: { type: 'openai-compatible', baseUrl: 'https://example.invalid/v1' } },
    };
    const entry = { type: 'api_key', origin: 'https://example.invalid', key: 'private-fixture-only' };
    writeFileSync(config, JSON.stringify(settings));
    assert.throws(() => configuredModel({}, config), /auth.json/);
    writeFileSync(auth, JSON.stringify({ example: entry }), { mode: 0o600 });
    const selected = configuredModel({ LLM_BASE_URL: 'https://other.invalid', LLM_MODEL: 'other' }, config);
    assert.deepEqual(describeModel(selected), { modelMode: 'real', model: 'fixture', origin: entry.origin });
    assert.ok(!JSON.stringify(selected).includes(entry.key));
    settings.providers.example.baseUrl = 'https://other.invalid/v1';
    writeFileSync(config, JSON.stringify(settings));
    assert.throws(() => configuredModel({}, config), /origin/);
    writeFileSync(auth, JSON.stringify({ another: entry }));
    assert.throws(() => configuredModel({}, config), /密钥/);
    writeFileSync(auth, entry.key + ' broken');
    assert.throws(() => configuredModel({}, config), { message: 'auth.json JSON 格式错误' });
    if (process.platform !== 'win32') {
        chmodSync(auth, 0o644);
        assert.throws(() => configuredModel({}, config), /0600/);
    }
});

test('workspace tools reject nested PersonalHarness credentials and configuration', async t => {
    const { workspace } = fixture(t);
    const registry = new ToolRegistry(workspace);
    const ctx = { workspace, runId: 'test', sessionId: 'test' };
    for (const name of ['auth.json', 'config.json', 'data/project/harness.db', 'sessions/project/demo.jsonl', 'backups/project/1.db']) {
        const target = path.join('user', '.personalharness', name);
        await assert.rejects(registry.get('workspace.read')!.execute({ path: target }, ctx), /禁止/);
        await assert.rejects(registry.get('workspace.write')!.execute({ path: target, content: 'no' }, ctx), /禁止/);
        assert.equal(existsSync(path.join(workspace, target)), false);
    }
});
