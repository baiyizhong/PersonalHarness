import { once } from 'node:events';
import type { RunResult, StreamOptions } from '@personal-harness/core';

export function terminalStream() {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    let newline = false;
    function endLine() {
        if (newline) process.stdout.write('\n');
        newline = false;
    }
    const options: StreamOptions = {
        onStepEnd: endLine,
        signal: controller.signal,
        async onText(text) {
            // Do not let model output issue terminal control sequences.
            const visible = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
            if (!visible) return;
            newline = !visible.endsWith('\n');
            if (!process.stdout.write(visible)) await once(process.stdout, 'drain', { signal: controller.signal });
        },
    };
    return {
        options,
        listen() {
            process.once('SIGINT', cancel);
        },
        finish(result: RunResult) {
            endLine();
            if (result.status === 'succeeded') return;
            if (result.status === 'waiting_approval') {
                console.error(result.message ?? result.runId);
                return;
            }
            console.error(result.status, result.runId, result.error ?? '');
            process.exitCode = controller.signal.aborted ? 130 : 1;
        },
        close() {
            process.off('SIGINT', cancel);
            endLine();
        },
    };
}
