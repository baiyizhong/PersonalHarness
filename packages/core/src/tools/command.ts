import type { Tool } from './types.ts';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import type { Settings } from '../config/settings.ts';
import { text, ToolAccessError } from './validation.ts';

export function commandTool(run: (command: string, signal?: AbortSignal) => Promise<string>): Tool {
    return {
        id: 'shell.readonly',
        description: '执行受限的只读命令，不启用 shell 解释器',
        risk: 'read',
        requiresApproval: false,
        schema: {
            type: 'object', required: ['command'],
            properties: { command: { type: 'string', maxLength: 200 } },
        },
        execute: async ({ command }, context) => run(text(command), context.signal),
    };
}

function terminateCommand(child: ChildProcess) {
    const { pid } = child;
    if (!pid) return;
    if (process.platform === 'win32') {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
        execFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 1000 }, error => {
            if (error) child.kill('SIGKILL');
        });
        return;
    }
    // Helpers may still own the pipes after the process group leader exits.
    try { process.kill(-pid, 'SIGKILL'); }
    catch { child.kill('SIGKILL'); }
}

export function runReadonlyCommand(workspace: string, limits: Settings['tools']['command'], command: string, signal?: AbortSignal): Promise<string> {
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
        signal?.throwIfAborted();
        const child = spawn(program, args, {
            cwd: workspace, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
            detached: process.platform !== 'win32',
        });
        const { timeoutMs, maxOutputBytes } = limits;
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        let bytes = 0;
        let stopped = false;
        const cancel = () => stop('用户取消');
        signal?.addEventListener('abort', cancel, { once: true });
        child.once('close', () => signal?.removeEventListener('abort', cancel));
        function stop(reason: string) {
            if (stopped) return;
            stopped = true;
            clearTimeout(timer);
            reject(new Error(reason));
            child.stdout.destroy();
            child.stderr.destroy();
            terminateCommand(child);
        }
        const timer = setTimeout(() => stop('命令执行超时'), timeoutMs);
        function collect(target: Buffer[], chunk: Buffer) {
            if (stopped) return;
            bytes += chunk.length;
            if (bytes > maxOutputBytes) stop('命令输出超过 ' + maxOutputBytes + ' 字节限制');
            else target.push(chunk);
        }
        child.stdout.on('data', chunk => collect(stdout, chunk));
        child.stderr.on('data', chunk => collect(stderr, chunk));
        child.on('error', (error) => { clearTimeout(timer); reject(error); });
        child.on('close', (code) => {
            clearTimeout(timer);
            if (stopped) return;
            if (code !== 0) reject(new Error(Buffer.concat(stderr).toString().trim() || `命令退出码 ${code}`));
            else resolve(Buffer.concat(stdout).toString().trim() || '(无输出)');
        });
    });
}
