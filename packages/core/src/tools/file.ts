import { lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Tool } from '../types.ts';
import { text, ToolAccessError } from './validation.ts';

export function safePath(workspace: string, requestedPath: unknown) {
    if (typeof requestedPath !== 'string' || requestedPath.trim() === '') throw new Error('路径不能为空');
    const target = path.resolve(workspace, requestedPath);
    if (target !== workspace && !target.startsWith(workspace + path.sep)) {
        throw new ToolAccessError('路径越出工作区');
    }
    // A workspace can contain the user's home directory, including our own credentials.
    if (path.basename(path.dirname(target)).toLowerCase() === '.personalharness' &&
        ['auth.json', 'config.json'].includes(path.basename(target).toLowerCase())) {
        throw new ToolAccessError('禁止通过工作区工具访问 PersonalHarness 配置或凭据');
    }
    // path.resolve 不解析符号链接，读写前逐级检查路径。
    let current = workspace;
    for (const part of path.relative(workspace, target).split(path.sep)) {
        if (!part || part === '.') continue;
        current = path.join(current, part);
        let stat;
        try { stat = lstatSync(current); }
        catch { continue; } // 不存在的路径：读操作稍后报错，写操作负责创建
        if (stat.isSymbolicLink()) throw new ToolAccessError('路径包含符号链接，已拒绝');
    }
    return target;
}

export function fileTools(workspace: string, maxBytes: number, resolvePath: (path: unknown) => string): Tool[] {
    const checkSize = (bytes: number) => {
        if (bytes > maxBytes) throw new Error('文件超过 ' + maxBytes + ' 字节限制');
    };
    return [
        {
            id: 'workspace.list',
            description: '列出工作区一级文件和目录',
            risk: 'read',
            requiresApproval: false,
            schema: { type: 'object', properties: {} },
            execute: async () => readdirSync(workspace, { withFileTypes: true })
                .filter((entry) => !entry.isSymbolicLink())
                .map((entry) => `${entry.isDirectory() ? 'dir ' : 'file'} ${entry.name}`).join('\n') || '工作区为空',
        },
        {
            id: 'workspace.read',
            description: '读取工作区内的文本文件',
            risk: 'read',
            requiresApproval: false,
            schema: {
                type: 'object', required: ['path'],
                properties: { path: { type: 'string', maxLength: 300 } },
            },
            execute: async ({ path: requestedPath }) => {
                const file = resolvePath(requestedPath);
                const stat = statSync(file);
                if (!stat.isFile()) throw new Error('目标不是文件');
                checkSize(stat.size);
                return readFileSync(file, 'utf8');
            },
        },
        {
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
                const file = resolvePath(requestedPath);
                mkdirSync(path.dirname(file), { recursive: true });
                writeFileSync(file, body, 'utf8');
                return `已写入 ${path.relative(workspace, file)}，${Buffer.byteLength(body, 'utf8')} 字节`;
            },
        },
    ];
}
