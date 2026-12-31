import type { Provider } from './models/provider.ts';
import { defaults } from './config/settings.ts';
import { loadConfig } from './config/loader.ts';
import { HarnessRuntime, type RuntimeOptions } from './agent/runtime.ts';
import { Store } from './storage/store.ts';
import { ToolRegistry } from './tools/registry.ts';

export type { Settings, Overrides } from './config/settings.ts';
export * from './config/loader.ts';
export * from './tools/types.ts';
export * from './policy/types.ts';
export * from './agent/types.ts';
export * from './models/provider.ts';
export * from './agent/events.ts';
export * from './shared.ts';
export * from './models/openai.ts';
export * from './policy/engine.ts';
export * from './agent/runtime.ts';
export { activeApproval, PendingApprovalError } from './agent/pending.ts';
export * from './storage/store.ts';
export { snapshot } from './storage/snapshot.ts';
export * from './tools/registry.ts';
export { ToolAccessError, argsHash, stableJson, validateArgs } from './tools/validation.ts';

export interface HarnessOptions extends Pick<RuntimeOptions, 'stream' | 'policy' | 'maxSteps' | 'maxToolCalls' | 'approvalTtlMs'> {
    dbFile: string;
    sessionsDir?: string;
    workspace: string;
    model?: Provider;
    config?: ReturnType<typeof loadConfig>;
}

/** Each caller owns its SQLite connection and closes it after the last command. */
export function createHarness({ dbFile, workspace, model, config, sessionsDir, ...options }: HarnessOptions) {
    // Explicitly injected providers stay isolated from the user's profile.
    if (!model) {
        config ??= loadConfig();
        model = config.provider();
    }
    const settings = config?.settings ?? defaults;
    const registry = new ToolRegistry(workspace, settings.tools);
    const store = new Store(dbFile, sessionsDir ? { ...settings.storage, directory: sessionsDir } : undefined);
    const runtime = new HarnessRuntime({
        store, model, registry, stream: options.stream, policy: options.policy,
        maxSteps: options.maxSteps ?? settings.agent.maxSteps,
        maxToolCalls: options.maxToolCalls ?? settings.agent.maxToolCalls,
        approvalTtlMs: options.approvalTtlMs ?? settings.agent.approvalTtlMs,
    });
    return { store, registry, runtime, close: () => store.close() };
}
