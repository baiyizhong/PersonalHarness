export function nowIso() {
    return new Date().toISOString();
}

export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
