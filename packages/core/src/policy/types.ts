import type { ToolArgs, ToolSpec } from '../tools/types.ts';

export interface PolicyDecision {
    decision: 'allow' | 'approval_required' | 'deny';
    reason: string;
}

export interface Policy {
    evaluate(tool: ToolSpec, args: ToolArgs): PolicyDecision;
}

export type Resolution = 'approved' | 'denied' | 'expired';
