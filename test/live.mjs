// Opt-in integration test. Real requests are billable. Never open the user's session DB.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = mkdtempSync(path.join(tmpdir(), 'ph-live-'));
const workspace = path.join(root, 'workspace');
const dbFile = path.join(root, 'live.db');
const env = { ...process.env, HARNESS_DB: dbFile, HARNESS_WORKSPACE: workspace };
const seen = new Set();
const samples = [];
const marker = 'PH-' + randomBytes(5).toString('hex');
const cli = (...args) => JSON.parse(execFileSync(process.execPath, [
    path.resolve(import.meta.dirname, '../packages/cli/bin/ph.js'), ...args,
], { env, cwd: root, encoding: 'utf8', timeout: 260_000 }));

function check(label, run, expectedStatus, tool) {
    assert.equal(run.status, expectedStatus, label + ' ' + (run.error || run.status));
    const events = cli('events', run.runId);
    assert.ok(events.some(e => e.type === 'MODEL_RESPONDED' && e.payload.model), label + ' lacks model response');
    if (tool) assert.ok(events.some(e => e.type === 'TOOL_FINISHED' && e.payload.ok && e.payload.toolName === tool), tool);
    for (const e of events) {
        if (seen.has(e.id) || e.type !== 'MODEL_RESPONDED') continue;
        seen.add(e.id);
        samples.push(e.payload);
    }
    console.log('PASS', label, run.status, run.runId);
}

try {
    mkdirSync(workspace);
    const info = cli('model');
    assert.equal(info.modelMode, 'real', '请先配置真实模型');
    console.log('Target', info.origin, info.model);
    const chat = cli('run', 'chat', '请记住本轮会话代号 ' + marker + '。不使用工具，只回复 OK');
    check('chat', chat, 'succeeded');
    assert.match(chat.answer, /OK/i);
    const recall = cli('run', 'chat', '本轮会话的代号是什么？不使用工具，只回复代号。');
    check('session across processes', recall, 'succeeded');
    assert.ok(recall.answer.includes(marker));

    const calc = cli('run', 'math', '必须调用 calculator 计算 237*46，完成后只回复十进制整数。');
    check('calculator', calc, 'succeeded', 'calculator');
    assert.match(calc.answer, /10902/);

    const secret = randomBytes(8).toString('hex');
    writeFileSync(path.join(workspace, 'sample.txt'), secret);
    const read = cli('run', 'read', '请调用文件读取工具读取 sample.txt，原样返回文件里的字符串。');
    check('read unseen file', read, 'succeeded', 'workspace.read');
    assert.ok(read.answer.includes(secret));

    for (const decision of ['approve', 'deny']) {
        const file = decision + '.txt';
        const target = path.join(workspace, file);
        const run = cli('run', decision, '只调用一次写入文件工具，将 ' + marker + ' 写入 ' + file +
            '。不要添加换行符、空格或其他内容。工具返回成功后直接回复已完成。');
        check('pending ' + decision, run, 'waiting_approval');
        assert.ok(!existsSync(target));
        const pending = cli('pending', decision);
        assert.equal(pending.runId, run.runId);
        assert.equal(pending.toolName, 'workspace.write');
        assert.deepEqual(pending.args, { path: file, content: marker });
        const done = cli('approve', run.runId, decision);
        assert.equal(done.runId, run.runId);
        assert.equal(cli('pending', decision), null);
        if (decision === 'approve') {
            check('approve and resume', done, 'succeeded', 'workspace.write');
            assert.equal(readFileSync(target, 'utf8'), marker);
            const history = cli('history', decision);
            const result = history.find(m => m.role === 'tool');
            assert.equal(result.toolCallId, history.find(m => m.role === 'assistant').toolCallId);
            assert.ok(done.answer.trim());
        } else {
            check('deny', done, 'cancelled');
            assert.ok(!existsSync(target));
        }
    }
    console.log(JSON.stringify({
        models: [...new Set(samples.map(s => s.model))],
        responses: samples.length,
        rateLimitRetries: samples.reduce((n,s) => n + (s.rateLimitRetries || 0), 0),
        withUsage: samples.filter(s => s.usage).length,
        tokens: Object.fromEntries(['input', 'output', 'total'].map(k =>
            [k, samples.reduce((n, s) => n + (s.usage?.[k] || 0), 0)])),
    }));
} finally {
    rmSync(root, { recursive: true, force: true });
}
