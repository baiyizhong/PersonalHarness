import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolRegistry } from '@personal-harness/core';
import { resolveSettings } from '../packages/core/src/config/settings.ts';

test('config numeric boundaries, invalid sections and isolated defaults', () => {
    for (const [key, value] of [
        ['agent.maxSteps', '0'], ['agent.maxToolCalls', '2.5'], ['agent.approvalTtlMs', '-1'],
        ['model.maxRetries', '11'], ['model.temperature', '2.1'], ['model.timeoutMs', '2147483648'],
        ['tools.command.maxOutputBytes', ''], ['tools.command.timeoutMs', '0'],
    ] as const) {
        assert.throws(() => resolveSettings({}, {}, new Map([[key, value]])), /需要/);
    }
    assert.throws(() => resolveSettings({ tools: null }, {}), /tools/);
    assert.throws(() => resolveSettings({ agent: { wrong: true } }, {}), /agent.wrong/);
    const custom = resolveSettings({ model: { maxRetries: 0 } }, {});
    assert.equal(custom.model.maxRetries, 0);
    assert.equal(resolveSettings({}, {}).model.maxRetries, 2);
});

test('config limits command output and file reads by bytes', async t => {
    const workspace = mkdtempSync(join(tmpdir(), 'ph-settings-'));
    t.after(() => rmSync(workspace, { recursive: true, force: true }));
    const settings = resolveSettings({ tools: { file: { maxBytes: 3 }, command: { maxOutputBytes: 1 } } }, {});
    const registry = new ToolRegistry(workspace, settings.tools);
    await assert.rejects(registry.runReadonlyCommand('node --version'), /命令输出超过/);
    const read = () => registry.get('workspace.read')!.execute({ path: 'file' }, { workspace, runId: 'r', sessionId: 's' });
    writeFileSync(join(workspace, 'file'), '中');
    assert.equal(await read(), '中');
    writeFileSync(join(workspace, 'file'), '中文');
    await assert.rejects(read(), /超过 3 字节/);
});

test('storage switches support explicit false, environment and CLI precedence', () => {
    const settings = resolveSettings({ storage: { autoJsonl: false, includeSessionTitle: true } },
        { HARNESS_STORAGE_INCLUDE_TOOL_RESULTS: 'false', HARNESS_STORAGE_AUTO_JSONL: 'true' },
        new Map([['storage.autoJsonl', 'false']]));
    assert.deepEqual(settings.storage, { autoJsonl: false, includeSessionTitle: true, includeToolResults: false });
    assert.throws(() => resolveSettings({ storage: { autoJsonl: 'false' } }, {}), /storage.autoJsonl/);
    assert.throws(() => resolveSettings({}, { HARNESS_STORAGE_AUTO_JSONL: 'yes' }), /storage.autoJsonl/);
});
