import type { Policy, PolicyDecision } from './types.ts';
import type { ToolArgs, ToolSpec } from '../tools/types.ts';
export class PolicyEngine implements Policy {
    evaluate(tool: ToolSpec, _args: ToolArgs): PolicyDecision {
        if (tool == null) return { decision: 'deny', reason: '工具不存在' };
        if (tool.risk === 'read' && !tool.requiresApproval) {
            return { decision: 'allow', reason: '只读工具自动放行' };
        }
        if (tool.risk === 'write' || tool.risk === 'external' || tool.requiresApproval) {
            return {
                decision: 'approval_required',
                reason: `工具 ${tool.id} 的风险等级为 ${tool.risk}，需要对本次参数进行人工审批`,
            };
        }
        return { decision: 'deny', reason: `工具 ${tool.id} 没有可识别的风险策略` };
    }
}
