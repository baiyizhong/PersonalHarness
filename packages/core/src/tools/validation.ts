import { createHash } from 'node:crypto';
import type { ToolArgs, ToolSchema } from '../types.ts';

export class ToolAccessError extends Error {}

export function text(value: unknown): string {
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
