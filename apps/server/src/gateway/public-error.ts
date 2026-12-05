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
  'ACP_REQUEST_LIMIT',
  'PI_ROUND_LIMIT', 'PI_TOOL_CALL_LIMIT', 'PI_TOOL_REJECTION_LIMIT',
  'PI_TIME_LIMIT', 'PI_TEST_TIMEOUT', 'PI_TEST_TIMEOUT_UNDIAGNOSED',
  'PI_TEST_REPAIR_LIMIT', 'PI_TEST_SANDBOX_UNAVAILABLE', 'PI_TEST_SANDBOX_NOT_CONFIGURED',
  'PI_COST_UNKNOWN', 'PI_ABORTED', 'PI_MODEL_FAILED', 'PI_MODEL_UNAVAILABLE',
  'PI_PROMPT_TOO_LARGE', 'PI_REQUIRED_WORK_MISSING', 'PI_DRAFT_VALIDATION_LIMIT',
  'PI_USAGE_PROOF_REQUIRED', 'PI_OUTPUT_TRUNCATED_LIMIT',
  'PI_RUNTIME_FAILED', 'PI_RUNTIME_ATTEMPT_REQUIRED', 'PI_NODE_UNSUPPORTED', 'PI_PACK_PIN_MISMATCH',
  'PI_MODEL_MISMATCH', 'PI_BROKER_MODEL_UNSUPPORTED', 'PI_TOOL_ID_INVALID',
  'PI_RETURN_OUTPUT_UNCHANGED', 'PI_GATE_ANSWERS_TOO_LARGE',
  'PI_AUDIT_EVIDENCE_MISSING', 'PI_AUDIT_EVIDENCE_MISMATCH', 'PI_AUDIT_FEEDBACK_TAMPERED',
  ...sandboxInfrastructureCodes,
]);

export function publicFailureSummary(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const candidate = raw.replace(/^(?:(?:Error|SandboxInfrastructureError):\s*)+/, '').match(/^([A-Z][A-Z0-9_]{2,63})(?=[:\s]|$)/)?.[1];
  const code = candidate && (publicCodes.has(candidate) || /^MODEL_HTTP_[1-5]\d\d$/.test(candidate))
    ? candidate : 'WORKFLOW_FAILED';
  const hint = code === 'ACP_REQUEST_LIMIT' ? '已达本次执行轮数上限，费用记录保留'
    : code === 'PI_ROUND_LIMIT' ? '角色已达执行轮数上限'
    : code === 'PI_TOOL_CALL_LIMIT' || code === 'PI_TOOL_REJECTION_LIMIT' ? '角色已达工具调用上限'
    : code === 'PI_TIME_LIMIT' || code.startsWith('PI_TEST_TIMEOUT') ? '角色执行超时'
    : code === 'PI_ABORTED' ? '角色执行已取消'
    : code === 'PI_COST_UNKNOWN' || code === 'PI_USAGE_PROOF_REQUIRED' ? '模型费用尚无法确认'
    : code.startsWith('PI_TEST_SANDBOX_') ? '测试沙箱不可用'
    : code.startsWith('PI_') ? '角色执行未完成'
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
