import type { Tool } from '../types.ts';
import { text } from './validation.ts';

export function calculatorTool(): Tool {
    return {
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
    };
}
