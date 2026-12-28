import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runReadonlyCommand } from '../packages/core/src/tools/command.ts';

for (const [limit, script, error] of [
    ['timeout', 'exit 0', /命令执行超时/],
    ['output', 'echo overflow >&2\nwait', /命令输出超过/],
] as const) {
    test(`command ${limit} stops helpers holding inherited pipes`, { skip: process.platform === 'win32' }, async t => {
        const workspace = mkdtempSync(join(tmpdir(), 'ph-command-'));
        t.after(() => rmSync(workspace, { recursive: true, force: true }));
        // Simulate git diff launching a helper that inherits both output streams.
        symlinkSync('/bin/sh', join(workspace, 'git'));
        writeFileSync(join(workspace, 'diff'), [
            '(sleep 1; echo done > survived) &',
            'echo ready > started',
            script,
        ].join('\n'));
        const path = process.env.PATH;
        let result: Promise<string>;
        try {
            process.env.PATH = workspace + ':' + path;
            result = runReadonlyCommand(workspace, { timeoutMs: 250, maxOutputBytes: 1 }, 'git diff');
        } finally {
            process.env.PATH = path;
        }
        await assert.rejects(result, error);
        assert.ok(existsSync(join(workspace, 'started')));
        assert.ok(!existsSync(join(workspace, 'survived')), 'waited for the helper to close its pipes');
        await delay(1100);
        assert.ok(!existsSync(join(workspace, 'survived')), 'helper kept running after rejection');
    });
}
