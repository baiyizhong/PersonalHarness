import { spawn } from 'node:child_process';
import type { Settings } from '../config/settings.ts';
import type { Tool } from '../types.ts';
import { text, ToolAccessError } from './validation.ts';

export function commandTool(run: (command: string) => Promise<string>): Tool {
    return {
        id: 'shell.readonly',
        description: '执行受限的只读命令，不启用 shell 解释器',
        risk: 'read',
        requiresApproval: false,
        schema: {
            type: 'object', required: ['command'],
            properties: { command: { type: 'string', maxLength: 200 } },
        },
        execute: async ({ command }) => run(text(command)),
    };
}

export function runReadonlyCommand(workspace: string, limits: Settings['tools']['command'], command: string): Promise<string> {
    if (/[;&|><`$()]/.test(command)) throw new ToolAccessError('命令包含被禁止的 shell 元字符');
    const argv = command.trim().split(/\s+/).filter(Boolean);
    const allowed = [
        ['pwd'], ['ls'], ['git', 'status'], ['git', 'diff'], ['node', '--version'], ['npm', '--version'],
    ];
    if (!allowed.some((candidate) => candidate.length === argv.length && candidate.every((value, i) => value === argv[i]))) {
        throw new ToolAccessError('命令不在只读允许列表中');
    }
    const [program, ...args] = argv;
    if (!program) throw new Error('命令不能为空');
    return new Promise<string>((resolve, reject) => {
        const child = spawn(program, args, { cwd: workspace, shell: false });
        const { timeoutMs, maxOutputBytes } = limits;
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        let bytes = 0;
        let failure: Error | undefined;
        function stop(reason: string) {
            if (failure) return;
            failure = new Error(reason);
            child.kill('SIGKILL');
        }
        const timer = setTimeout(() => stop('命令执行超时'), timeoutMs);
        function collect(target: Buffer[], chunk: Buffer) {
            if (failure) return;
            bytes += chunk.length;
            if (bytes > maxOutputBytes) stop('命令输出超过 ' + maxOutputBytes + ' 字节限制');
            else target.push(chunk);
        }
        child.stdout.on('data', chunk => collect(stdout, chunk));
        child.stderr.on('data', chunk => collect(stderr, chunk));
        child.on('error', (error) => { clearTimeout(timer); reject(error); });
        child.on('close', (code) => {
            clearTimeout(timer);
            if (failure) reject(failure);
            else if (code !== 0) reject(new Error(Buffer.concat(stderr).toString().trim() || `命令退出码 ${code}`));
            else resolve(Buffer.concat(stdout).toString().trim() || '(无输出)');
        });
    });
}
