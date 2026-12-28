import type { EventPayloads, EventType, HarnessEvent } from '../agent/events.ts';
import { nowIso } from '../shared.ts';
import type { DatabaseSync } from 'node:sqlite';

export function addEvent<K extends EventType>(db: DatabaseSync, runId: string, type: K, payload: EventPayloads[K]) {
    db.prepare(`
        INSERT INTO events(run_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)
    `).run(runId, type, JSON.stringify(payload ?? {}), nowIso());
}

export function getEvents(db: DatabaseSync, runId: string): HarnessEvent[] {
    return db.prepare(`
        SELECT id, type, payload_json AS payloadJson, created_at AS createdAt
        FROM events WHERE run_id = ? ORDER BY id
    `).all(runId).map((row) => ({ ...row, payload: JSON.parse(String(row.payloadJson)) })) as HarnessEvent[];
}
