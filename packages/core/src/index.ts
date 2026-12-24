import { defaults } from './settings.ts';
export type { Settings, Overrides } from './settings.ts';
import { loadConfig } from './config.ts';
export * from './config.ts';
import { HarnessRuntime, type RuntimeOptions } from './runtime.ts';
import { Store } from './store.ts';
import { ToolRegistry } from './tools.ts';
import type { Provider } from './types.ts';

export * from './types.ts';
export * from './model.ts';
export * from './policy.ts';
export * from './runtime.ts';
export * from './store.ts';
export * from './tools.ts';

export interface HarnessOptions extends Pick<RuntimeOptions, 'policy' | 'maxSteps' | 'maxToolCalls' | 'approvalTtlMs'> {
    dbFile: string;
    workspace: string;
    model?: Provider;
    config?: ReturnType<typeof loadConfig>;
}

/** Each caller owns its SQLite connection and closes it after the last command. */
export function createHarness({ dbFile, workspace, model, config, ...options }: HarnessOptions) {
    // Explicitly injected providers stay isolated from the user's profile.
    if (!model) {
        config ??= loadConfig();
        model = config.provider();
    }
    const settings = config?.settings ?? defaults;
    const registry = new ToolRegistry(workspace, settings.tools);
    const store = new Store(dbFile);
    const runtime = new HarnessRuntime({ ...settings.agent, ...options, store, model, registry });
    return { store, registry, runtime, close: () => store.close() };
}
