// Shared by the CLI loader and the low-level constructors. No filesystem or credentials here.
export const defaults = {
    storage: { autoJsonl: true, includeToolResults: true, includeSessionTitle: false },
    agent: { maxSteps: 8, maxToolCalls: 12, approvalTtlMs: 600_000 },
    model: { temperature: 0.2, timeoutMs: 120_000, maxRetries: 2 },
    tools: {
        file: { maxBytes: 64 * 1024 },
        command: { timeoutMs: 10_000, maxOutputBytes: 32 * 1024 },
    },
};

export type Settings = typeof defaults;
export type Overrides = ReadonlyMap<string, string>;

const positiveInteger = { min: 1, max: 2_147_483_647, integer: true };
const ranges: Record<string, typeof positiveInteger> = {
    'model.temperature': { min: 0, max: 2, integer: false },
    'model.maxRetries': { min: 0, max: 10, integer: true },
};

function numeric(field: string, value: unknown): number {
    const { min, max, integer } = ranges[field] ?? positiveInteger;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max ||
        (integer && !Number.isInteger(value))) {
        throw new Error(field + ' 需要 ' + min + ' 到 ' + max + ' 之间的' + (integer ? '整数' : '数值'));
    }
    return value;
}

function section(value: unknown, name: string, shape: object): Record<string, unknown> {
    if (value === undefined) return {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(name + ' 需要 JSON 对象');
    for (const key of Object.keys(value)) {
        if (!Object.hasOwn(shape, key)) throw new Error('未知配置 ' + name + '.' + key);
    }
    return value as Record<string, unknown>;
}

export function resolveSettings(
    source: Record<string, unknown>, env: NodeJS.ProcessEnv, overrides: Overrides = new Map(),
): Settings {
    const result = structuredClone(defaults);
    const tools = section(source.tools, 'tools', result.tools);
    const unused = new Set(overrides.keys());

    function load(name: string, target: Record<string, number | boolean>, value: unknown) {
        const input = section(value, name, target);
        for (const key of Object.keys(target)) {
            const field = name + '.' + key;
            unused.delete(field);
            const variable = 'HARNESS_' + field.replaceAll('.', '_').replace(/[A-Z]/g, '_$&').toUpperCase();
            const external = overrides.get(field) ?? env[variable];
            if (typeof target[key] === 'boolean') {
                const raw = external ?? input[key];
                if (raw === undefined) continue;
                if (typeof raw === 'boolean') target[key] = raw;
                else if (external === 'true' || external === 'false') target[key] = external === 'true';
                else throw new Error(field + ' 需要 true 或 false');
            } else if (external !== undefined) {
                target[key] = numeric(field, /^\d+(?:\.\d+)?$/.test(external) ? Number(external) : NaN);
            } else if (Object.hasOwn(input, key)) {
                target[key] = numeric(field, input[key]);
            }
        }
    }

    load('storage', result.storage, source.storage);
    load('agent', result.agent, source.agent);
    load('model', result.model, source.model);
    load('tools.file', result.tools.file, tools.file);
    load('tools.command', result.tools.command, tools.command);
    if (unused.size) throw new Error('未知配置 ' + [...unused][0]);
    return result;
}
