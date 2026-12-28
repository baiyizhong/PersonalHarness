import type { Provider } from '../models/provider.ts';
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { OpenAICompatibleModel } from '../models/openai.ts';
import { defaults, resolveSettings, type Settings, type Overrides } from './settings.ts';

function object(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readSettings(file: string, secret: boolean): Record<string, unknown> | undefined {
    const name = path.basename(file);
    let stat;
    try { stat = lstatSync(file); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !secret) return undefined;
        throw new Error('无法访问 ' + name + '，请确认文件存在且可读');
    }
    if (!stat.isFile()) throw new Error(name + ' 必须是普通文件');
    if (secret && process.platform !== 'win32' && (stat.mode & 0o077)) {
        throw new Error('auth.json 权限过宽，请设置为 0600');
    }
    let source: string;
    try { source = readFileSync(file, 'utf8'); }
    catch { throw new Error('无法读取 ' + name); }
    // Parse errors can include a fragment of the credential. Never propagate the raw error.
    let parsed: unknown;
    try { parsed = JSON.parse(source); }
    catch { throw new Error(name + ' JSON 格式错误'); }
    if (!object(parsed)) throw new Error(name + ' 需要 JSON 对象');
    return parsed;
}

export function loadConfig(
    env: NodeJS.ProcessEnv = process.env,
    file = path.join(homedir(), '.personalharness', 'config.json'),
    overrides?: Overrides,
) {
    const source = readSettings(file, false);
    const settings = resolveSettings(source ?? {}, env, overrides);
    return { settings, provider: () => selectProvider(env, file, source, settings.model) };
}

export function configuredModel(env?: NodeJS.ProcessEnv, file?: string): Provider {
    return loadConfig(env, file).provider();
}

function selectProvider(env: NodeJS.ProcessEnv, file: string, settings: Record<string, unknown> | undefined,
    options: Settings['model']): Provider {
    // Old offline scripts must not silently send their inputs to a paid endpoint.
    if (env.HARNESS_MODEL_MODE && env.HARNESS_MODEL_MODE !== 'real') {
        throw new Error('已移除本地演示模式。确认使用真实模型后，请取消设置 HARNESS_MODEL_MODE');
    }
    if (env.LLM_API_KEY !== undefined || env.OPENAI_API_KEY !== undefined) return createModel(env, options);

    if (!settings) throw new Error('未配置模型，请设置 LLM_API_KEY，或配置 ~/.personalharness/config.json 和 auth.json');
    const { defaultProvider: id, defaultModel: model, providers } = settings;
    if (typeof id !== 'string' || !id.trim() || typeof model !== 'string' || !model.trim() ||
        !object(providers) || !Object.hasOwn(providers, id)) {
        throw new Error('请检查 config.json 中的 defaultProvider、defaultModel 和 providers');
    }
    const provider = providers[id];
    if (!object(provider) || provider.type !== 'openai-compatible' || typeof provider.baseUrl !== 'string') {
        throw new Error('config.json 中的服务需要 openai-compatible 类型和 baseUrl');
    }
    const url = URL.parse(provider.baseUrl);
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
        throw new Error('文件配置需要无凭据、无查询参数的 HTTPS 接口');
    }
    // A changed endpoint must not silently receive an existing provider's credentials.
    const auth = readSettings(path.join(path.dirname(file), 'auth.json'), true);
    const entry = auth && Object.hasOwn(auth, id) ? auth[id] : undefined;
    if (!object(entry) || entry.type !== 'api_key' || typeof entry.key !== 'string' || !entry.key.trim()) {
        throw new Error('auth.json 缺少当前服务的有效 API 密钥');
    }
    if (entry.origin !== url.origin) throw new Error('auth.json 的 origin 与模型接口不一致');
    return new OpenAICompatibleModel({ ...options, baseUrl: url.href, model: model.trim(), apiKey: entry.key.trim() });
}

export function describeModel(provider: Provider) {
    if (provider instanceof OpenAICompatibleModel) {
        return { modelMode: 'real', model: provider.model, origin: new URL(provider.baseUrl).origin };
    }
    return { modelMode: 'custom' };
}

export function createModel(env: NodeJS.ProcessEnv = process.env, options = defaults.model): Provider {
    const llmKey = env.LLM_API_KEY?.trim();
    const apiKey = llmKey || env.OPENAI_API_KEY?.trim();
    if (!apiKey) throw new Error('请设置有效的 LLM_API_KEY 或 OPENAI_API_KEY');
    const baseUrl = env.LLM_BASE_URL || env.OPENAI_BASE_URL;
    // A key inherited from another OpenAI client must not silently go to DeepSeek.
    if (!llmKey && !baseUrl) {
        throw new Error('使用 OPENAI_API_KEY 时请显式配置 OPENAI_BASE_URL 或 LLM_BASE_URL');
    }
    return new OpenAICompatibleModel({
        ...options, apiKey,
        baseUrl: baseUrl || 'https://api.deepseek.com/v1',
        model: env.LLM_MODEL || env.OPENAI_MODEL || 'deepseek-chat',
    });
}
