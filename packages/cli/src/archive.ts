import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Message, Store, ToolCall } from '@personal-harness/core';
import type { Paths } from './data.ts';

function markdown(sessionId: string, messages: Message[]) {
    const blocks = messages.map(message => {
        const content = message.toolCalls || message.toolCallId
            ? JSON.stringify(message, null, 2) : message.content;
        // Keep untrusted transcript text inside its own code fence.
        const fence = (content.match(/`+/g) ?? []).reduce<string>((f, run) =>
            run.length >= f.length ? run + '`' : f, '```');
        return ['## ' + message.role, '', fence, content, fence].join('\n');
    });
    return ['# PersonalHarness · ' + encodeURIComponent(sessionId), ...blocks].join('\n\n') + '\n';
}

export function exportSession(store: Store, paths: Paths, args: string[]) {
    const [sessionId, flag, format = 'jsonl'] = args;
    if (!sessionId || (args.length !== 1 && (args.length !== 3 || flag !== '--format')) ||
        !['jsonl', 'markdown'].includes(format)) throw new Error('用法 ph export <sessionId> [--format jsonl|markdown]');
    const messages = store.getMessages(sessionId);
    if (!messages.length) throw new Error('会话不存在或没有消息');
    const data = format === 'jsonl'
        ? messages.map(message => JSON.stringify({ version: 1, sessionId, message })).join('\n') + '\n'
        : markdown(sessionId, messages);
    mkdirSync(paths.exportsDir, { recursive: true, mode: 0o700 });
    const name = randomUUID();
    const file = path.join(paths.exportsDir, name + (format === 'jsonl' ? '.jsonl' : '.md'));
    writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
    return { sessionId, file, messages: messages.length };
}

function object(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseCall(value: unknown): ToolCall {
    if (!object(value) || typeof value.callId !== 'string' || !value.callId.trim() ||
        typeof value.toolName !== 'string' || !value.toolName.trim() || !object(value.args) ||
        (value.invalidArguments !== undefined && typeof value.invalidArguments !== 'string')) {
        throw new Error('工具请求格式错误');
    }
    return { callId: value.callId, toolName: value.toolName, args: value.args, invalidArguments: value.invalidArguments };
}

function parseMessage(value: unknown): Message {
    if (!object(value)) throw new Error('消息格式错误');
    const { role, content, toolName, toolCallId, toolArgs, toolCalls } = value;
    if ((role !== 'user' && role !== 'assistant' && role !== 'tool') || typeof content !== 'string' ||
        !(toolName === null || typeof toolName === 'string') || !(toolCallId === null || typeof toolCallId === 'string') ||
        !(toolArgs === null || object(toolArgs)) ||
        (toolCalls !== undefined && (role !== 'assistant' || !Array.isArray(toolCalls)))) {
        throw new Error('消息格式错误');
    }
    return { role, content, toolName, toolCallId, toolArgs, toolCalls: toolCalls?.map(parseCall) };
}

// Import conversation context only. Never recreate executable runs or pending approvals.
export function importSession(store: Store, args: string[]) {
    const [file, alias] = args;
    if (!file || args.length > 2) throw new Error('用法 ph import <文件.jsonl> [新会话名]');
    const rows = readFileSync(file, 'utf8').trimEnd().split(/\r?\n/);
    let original: string | undefined;
    let transcript = false;
    try {
        const header = JSON.parse(rows[0]!);
        if (header?.type === 'session' && header.version === 2 && typeof header.id === 'string') {
            original = header.id;
            transcript = true;
            rows.shift();
        }
    } catch { throw new Error('无效的 PersonalHarness JSONL 文件头'); }
    if (!rows.length) throw new Error('没有可导入的消息');
    const messages = rows.map((line, index) => {
        try {
            const row: unknown = JSON.parse(line);
            if (transcript) {
                if (!object(row) || row.seq !== index + 1) throw new Error();
                return parseMessage(row.message);
            }
            if (!object(row) || row.version !== 1 || typeof row.sessionId !== 'string' || !row.sessionId.trim() ||
                (original !== undefined && row.sessionId !== original)) throw new Error();
            original = row.sessionId;
            return parseMessage(row.message);
        } catch {
            throw new Error('无效的 PersonalHarness JSONL，第 ' + (index + 1) + ' 行');
        }
    });
    const sessionId = alias ?? original;
    if (!sessionId?.trim()) throw new Error('会话名不能为空');
    store.importMessages(sessionId, messages);
    return { sessionId, messages: messages.length };
}
