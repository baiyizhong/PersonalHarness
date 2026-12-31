// Opt-in, billable CLI verification. Use only synthetic prompts and a fresh database/workspace.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = mkdtempSync(join(tmpdir(), 'ph-live-stream-'));
const work = join(root, 'workspace');
const db = join(root, 'live.db');
const ph = resolve(import.meta.dirname, '../ph');
const options = { cwd: root, env: { ...process.env, HARNESS_WORKSPACE: work, HARNESS_DB: db,
    HARNESS_STORAGE_AUTO_JSONL: 'true' }, timeout: 260_000 };
const query = (...args) => JSON.parse(execFileSync(process.execPath, [ph, ...args], options));
function rows(sql) {
    const conn = new DatabaseSync(db, { readOnly: true });
    try { return conn.prepare(sql).all(); }
    finally { conn.close(); }
}

async function stream(command, alias, input, cancel = false) {
    const start = performance.now();
    const child = spawn(process.execPath, [ph, '--stream', command, alias, input], options);
    const times = [];
    let output = '', error = '';
    child.stdout.setEncoding('utf8').on('data', text => {
        output += text;
        if (!text.trim()) return;
        times.push(Math.round(performance.now() - start));
        if (cancel && times.length === 1) child.kill('SIGINT');
    });
    child.stderr.setEncoding('utf8').on('data', text => { error += text; });
    const [code] = await once(child, 'close');
    const [run] = rows('SELECT id,status,step,tool_calls FROM runs ORDER BY rowid DESC LIMIT 1');
    console.log(command, alias, { code, status: run?.status, steps: run?.step, chunks: times.length,
        firstMs: times[0], lastMs: times.at(-1), elapsedMs: Math.round(performance.now() - start) });
    assert.equal(code, cancel ? 130 : 0, error.slice(0, 240));
    const history = query('history', alias);
    const info = query('session', 'info', alias);
    const records = readFileSync(info.file, 'utf8').trim().split('\n').slice(1).map(line => JSON.parse(line));
    assert.deepEqual(records.map(r => r.message), history);
    assert.equal(info.syncedMessages, history.length);
    if (run.status === 'succeeded') {
        assert.equal(history.at(-1).role, 'assistant');
        assert.ok(output.trim().endsWith(history.at(-1).content.trim()));
    }
    return { run, output, history, times };
}

try {
    mkdirSync(work);
    const info = query('model');
    assert.equal(info.modelMode, 'real');
    console.log(info.origin, info.model);
    const chat = await stream('chat', 'text', '请分六行介绍春夏秋冬的自然变化，每行约二十个汉字，不要标题。');
    assert.equal(chat.run.status, 'succeeded');
    assert.equal(chat.history.length, 2);
    assert.ok(chat.times.length > 1 && chat.times.at(-1) > chat.times[0], '未观察到分时输出');
    const calc = await stream('run', 'calc', '必须调用 calculator 工具计算 237*46，调用后只输出十进制整数。');
    assert.equal(calc.run.status, 'succeeded');
    assert.ok(calc.history.some(m => m.role === 'tool' && m.toolName === 'calculator' && m.content === '10902'));
    assert.match(calc.output, /10902/);
    const marker = randomUUID();
    const file = join(work, 'probe.txt');
    const write = await stream('run', 'write', '仅调用一次 workspace.write。路径 probe.txt，内容为以下字符串，不含换行或引号：' + marker + '。成功后只回复 OK。');
    assert.equal(write.run.status, 'waiting_approval');
    assert.ok(!existsSync(file));
    const pending = query('pending', 'write');
    assert.equal(pending.toolName, 'workspace.write');
    assert.deepEqual(pending.args, { path: 'probe.txt', content: marker });
    const resumed = await stream('approve', 'write', 'approve');
    assert.equal(resumed.run.id, write.run.id);
    assert.equal(resumed.run.status, 'succeeded');
    assert.equal(query('pending', 'write'), null);
    assert.equal(readFileSync(file, 'utf8'), marker);
    assert.equal(resumed.history.filter(m => m.role === 'tool' && m.toolName === 'workspace.write').length, 1);
    assert.match(resumed.output, /OK/i);
    if (process.platform !== 'win32') {
        const stopped = await stream('chat', 'cancel', '请逐行列出从一到一百的中文数字，每行一个。', true);
        assert.equal(stopped.run.status, 'cancelled');
        assert.deepEqual(stopped.history.map(m => m.role), ['user']);
    }
    console.log('PASS live streaming');
} finally {
    try {
        if (existsSync(db)) {
            const samples = rows("SELECT payload_json FROM events WHERE type='MODEL_RESPONDED'").map(r => JSON.parse(r.payload_json));
            console.log({ completed: samples.length, withUsage: samples.filter(s => s.usage).length,
                tokens: samples.reduce((n, s) => n + (s.usage?.total ?? 0), 0),
                retries: samples.reduce((n, s) => n + (s.rateLimitRetries ?? 0), 0) });
        }
    } finally { rmSync(root, { recursive: true, force: true }); }
}
