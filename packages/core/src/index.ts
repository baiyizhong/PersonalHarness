import { configuredModel } from './config.ts';
export * from './config.ts';
import { HarnessRuntime } from './runtime.ts';
import { Store } from './store.ts';
import { ToolRegistry } from './tools.ts';
import type { Policy, Provider } from './types.ts';

export * from './types.ts';
export * from './model.ts';
export * from './policy.ts';
export * from './runtime.ts';
export * from './store.ts';
export * from './tools.ts';

export interface HarnessOptions {
    dbFile: string;
    workspace: string;
    model?: Provider;
    policy?: Policy;
}

/** Each caller owns its SQLite connection and closes it after the last command. */
export function createHarness({ dbFile, workspace, model = configuredModel(), policy }: HarnessOptions) {
    const registry = new ToolRegistry(workspace);
    const store = new Store(dbFile);
    const runtime = new HarnessRuntime({ store, model, registry, policy });
    return { store, registry, runtime, close: () => store.close() };
}
