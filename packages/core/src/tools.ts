import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { defaults, type Settings } from './settings.ts';
import { spawn } from 'node:child_process';

import type { Registry, Tool, ToolArgs, ToolSchema, ToolSpec } from './types.ts';

export class ToolAccessError extends Error {}

function text(value: unknown): string {
    if (typeof value !== 'string') throw new Error('需要字符串参数');
    return value;
}

export function stableJson(value: unknown) {
    return JSON.stringify(value, Object.keys(value ?? {}).sort());
}

export function argsHash(args: ToolArgs) {
    return createHash('sha256').update(JSON.stringify(args)).digest('hex');
}

export function validateArgs(schema: ToolSchema, args: unknown): asserts args is ToolArgs {
    if (schema.type === 'object') {
        if (args == null || typeof args !== 'object' || Array.isArray(args)) {
            throw new Error('工具参数必须是对象');
        }
        for (const key of schema.required ?? []) {
            if (!Object.hasOwn(args, key)) throw new Error(`缺少参数 ${key}`);
        }
        if (schema.additionalProperties === false) {
            for (const key of Object.keys(args)) {
                if (!Object.hasOwn(schema.properties, key)) throw new Error('未知参数 ' + key);
            }
        }
        for (const [key, rule] of Object.entries(schema.properties ?? {})) {
            if (!Object.hasOwn(args, key)) continue;
            const value = (args as ToolArgs)[key];
            if (rule.type === 'string' && typeof value !== 'string') throw new Error(`${key} 必须是字符串`);
            if (rule.type === 'number' && typeof value !== 'number') throw new Error(`${key} 必须是数字`);
            if (rule.maxLength && String(value).length > rule.maxLength) throw new Error(`${key} 超过长度限制`);
        }
    }
}

export class ToolRegistry implements Registry {
    readonly workspace: string;
    private readonly tools = new Map<string, Tool>();

    private readonly limits: Settings['tools'];

    constructor(workspace: string, limits = defaults.tools) {
        this.limits = limits;
        mkdirSync(path.resolve(workspace), { recursive: true });
        this.workspace = realpathSync(path.resolve(workspace));
        this.registerBuiltins();
    }

    register(tool: Tool) {
        this.tools.set(tool.id, tool);
        return tool;
    }

    get(id: string) {
        return this.tools.get(id) ?? null;
    }

    list(): ToolSpec[] {
        return [...this.tools.values()].map(({ id, description, risk, requiresApproval, schema }) => ({
            id, description, risk, requiresApproval, schema,
        }));
    }

    registerBuiltins() {
        const { maxBytes } = this.limits.file;
        const checkSize = (bytes: number) => {
            if (bytes > maxBytes) throw new Error('文件超过 ' + maxBytes + ' 字节限制');
        };
        this.register({
            id: 'workspace.list',
            description: '列出工作区一级文件和目录',
            risk: 'read',
            requiresApproval: false,
            schema: { type: 'object', properties: {} },
            execute: async () => readdirSync(this.workspace, { withFileTypes: true })
                .filter((entry) => !entry.isSymbolicLink())
                .map((entry) => `${entry.isDirectory() ? 'dir ' : 'file'} ${entry.name}`).join('\n') || '工作区为空',
        });
        this.register({
            id: 'workspace.read',
            description: '读取工作区内的文本文件',
            risk: 'read',
            requiresApproval: false,
            schema: {
                type: 'object', required: ['path'],
                properties: { path: { type: 'string', maxLength: 300 } },
            },
            execute: async ({ path: requestedPath }) => {
                const file = this.safePath(requestedPath);
                const stat = statSync(file);
                if (!stat.isFile()) throw new Error('目标不是文件');
                checkSize(stat.size);
                return readFileSync(file, 'utf8');
            },
        });
        this.register({
            id: 'workspace.write',
            description: '向工作区内写入文本文件',
            risk: 'write',
            requiresApproval: true,
            schema: {
                type: 'object', required: ['path', 'content'],
                properties: {
                    path: { type: 'string', maxLength: 300 },
                    content: { type: 'string', maxLength: maxBytes },
                },
            },
            validate: ({ content }) => checkSize(Buffer.byteLength(text(content))),
            execute: async ({ path: requestedPath, content }) => {
                const body = text(content);
                checkSize(Buffer.byteLength(body)); // The limit may have changed during approval.
                const file = this.safePath(requestedPath);
                mkdirSync(path.dirname(file), { recursive: true });
                writeFileSync(file, body, 'utf8');
                return `已写入 ${path.relative(this.workspace, file)}，${Buffer.byteLength(body, 'utf8')} 字节`;
            },
        });
        this.register({
            id: 'calculator',
            description: '计算两个数字的四则运算',
            risk: 'read',
            requiresApproval: false,
            schema: {
                type: 'object', required: ['expression'],
                properties: { expression: { type: 'string', maxLength: 80 } },
            },
            execute: async ({ expression }) => {
                const m = text(expression).match(/^\s*(-?\d+(?:\.\d+)?)\s*([+\-*/])\s*(-?\d+(?:\.\d+)?)\s*$/);
                if (!m) throw new Error('只支持两个数字的四则运算');
                const a = Number(m[1]);
                const b = Number(m[3]);
                if (m[2] === '/' && b === 0) throw new Error('除数不能为 0');
                const result = m[2] === '+' ? a + b : m[2] === '-' ? a - b : m[2] === '*' ? a * b : a / b;
                return String(result);
            },
        });
        this.register({
            id: 'shell.readonly',
            description: '执行受限的只读命令，不启用 shell 解释器',
            risk: 'read',
            requiresApproval: false,
            schema: {
                type: 'object', required: ['command'],
                properties: { command: { type: 'string', maxLength: 200 } },
            },
            execute: async ({ command }) => this.runReadonlyCommand(text(command)),
        });
    }

    safePath(requestedPath: unknown) {
        if (typeof requestedPath !== 'string' || requestedPath.trim() === '') throw new Error('路径不能为空');
        const target = path.resolve(this.workspace, requestedPath);
        if (target !== this.workspace && !target.startsWith(this.workspace + path.sep)) {
            throw new ToolAccessError('路径越出工作区');
        }
        // A workspace can contain the user's home directory, including our own credentials.
        if (path.basename(path.dirname(target)).toLowerCase() === '.personalharness' &&
            ['auth.json', 'config.json'].includes(path.basename(target).toLowerCase())) {
            throw new ToolAccessError('禁止通过工作区工具访问 PersonalHarness 配置或凭据');
        }
        // path.resolve 不解析符号链接，读写前逐级检查路径。
        let current = this.workspace;
        for (const part of path.relative(this.workspace, target).split(path.sep)) {
            if (!part || part === '.') continue;
            current = path.join(current, part);
            let stat;
            try { stat = lstatSync(current); }
            catch { continue; } // 不存在的路径：读操作稍后报错，写操作负责创建
            if (stat.isSymbolicLink()) throw new ToolAccessError('路径包含符号链接，已拒绝');
        }
        return target;
    }

    runReadonlyCommand(command: string): Promise<string> {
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
            const child = spawn(program, args, { cwd: this.workspace, shell: false });
            const { timeoutMs, maxOutputBytes } = this.limits.command;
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
}
