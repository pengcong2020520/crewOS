// Only stable diagnostic codes cross the group boundary. Full exceptions remain
// available in server logs and the project ledger for operators.
const sandboxInfrastructureCodes = new Set([
  'DOCKER_UNAVAILABLE', 'SANDBOX_SOURCE_UNAVAILABLE', 'SANDBOX_SOURCE_NOT_VISIBLE', 'SANDBOX_SOURCE_MISMATCH',
  'SANDBOX_PREFLIGHT_TIMEOUT', 'SANDBOX_PREFLIGHT_FAILED', 'SANDBOX_PREFLIGHT_CLEANUP_FAILED', 'SANDBOX_EXECUTION_UNAVAILABLE',
]);
const publicCodes = new Set([
  'AGENT_TOOL_FAILURE_LIMIT', 'AGENT_DRAFT_VALIDATION_LIMIT', 'AGENT_ROUND_LIMIT', 'AGENT_TIME_LIMIT',
  'AGENT_TOOL_CALL_LIMIT', 'AGENT_TEST_SANDBOX_NOT_CONFIGURED', 'MODEL_REQUEST_FAILED', 'MODEL_TIMEOUT',
  'MODEL_ABORTED', 'MODEL_COST_UNKNOWN', 'MODEL_TOOL_REQUIRED', 'MODEL_STOP_UNSUPPORTED', 'MODEL_UNAVAILABLE',
  'SCHEMA_REQUIRED', 'MERMAID_REQUIRED', 'SANDBOX_TEST_FAILED', 'SANDBOX_COVERAGE_INSUFFICIENT',
  'AUDIT_RETRY_EXHAUSTED', 'BUDGET_CIRCUIT_OPEN', 'PACK_PIN_MISMATCH',
  'SOURCE_PARSE_CACHE_UNAVAILABLE',
  'GATEWAY_REQUEST_LIMIT', 'ACP_REQUEST_LIMIT',
  ...sandboxInfrastructureCodes,
]);

export function publicFailureSummary(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const candidate = raw.replace(/^(?:(?:Error|SandboxInfrastructureError):\s*)+/, '').match(/^([A-Z][A-Z0-9_]{2,63})(?=[:\s]|$)/)?.[1];
  const code = candidate && (publicCodes.has(candidate) || /^MODEL_HTTP_[1-5]\d\d$/.test(candidate))
    ? candidate : 'WORKFLOW_FAILED';
  const hint = ['GATEWAY_REQUEST_LIMIT', 'ACP_REQUEST_LIMIT'].includes(code) ? '已达本次执行轮数上限，费用记录保留'
    : sandboxInfrastructureCodes.has(code) ? '沙箱环境不可用，请管理员检查 Docker 和工作区挂载'
    : code.startsWith('MODEL_') ? '模型调用未完成'
    : code.startsWith('AGENT_') || code.startsWith('TOOL_') || code.startsWith('SKILL_') ? '角色工具执行未完成'
      : code.startsWith('SOURCE_') ? '附件解析结果不可用'
      : code.startsWith('SANDBOX_') ? '自动验证未通过'
        : code.startsWith('SCHEMA_') || code.startsWith('MERMAID_') || code.startsWith('VALIDATOR_') ? '交付内容未通过校验'
          : code.startsWith('FEISHU_') || code.startsWith('DOC_') ? '飞书交付未完成'
            : code.startsWith('BUDGET_') ? '预算限制已触发'
              : code.startsWith('PACK_') ? '团队包校验未通过' : '处理未完成';
  return `${code}: ${hint}`;
}
