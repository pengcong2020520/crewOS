import { docDeliveryFailureMessage } from '../engine/doc-delivery-outbox.js';

// Only stable diagnostic codes cross the group boundary. Full exceptions remain
// available in server logs and the project ledger for operators.
const sandboxInfrastructureCodes = new Set([
  'DOCKER_UNAVAILABLE', 'SANDBOX_SOURCE_UNAVAILABLE', 'SANDBOX_SOURCE_NOT_VISIBLE', 'SANDBOX_SOURCE_MISMATCH',
  'SANDBOX_PREFLIGHT_TIMEOUT', 'SANDBOX_PREFLIGHT_FAILED', 'SANDBOX_PREFLIGHT_CLEANUP_FAILED', 'SANDBOX_EXECUTION_UNAVAILABLE',
]);
const publicCodes = new Set([
  'MODEL_ABORTED', 'MODEL_UNAVAILABLE',
  'MODEL_GATEWAY_CONFIG_INVALID', 'MODEL_GATEWAY_BUDGET_BLOCKED', 'MODEL_GATEWAY_REQUEST_INVALID',
  'MODEL_GATEWAY_BODY_LIMIT', 'MODEL_GATEWAY_RESPONSE_LIMIT', 'MODEL_GATEWAY_RECEIPT_UNKNOWN',
  'MODEL_GATEWAY_RESPONSE_UNKNOWN', 'MODEL_GATEWAY_RECEIPT_MISMATCH',
  'SCHEMA_REQUIRED', 'MERMAID_REQUIRED', 'ACCEPTANCE_SPEC_INVALID', 'ACCEPTANCE_COVERAGE_MISSING', 'SANDBOX_TEST_FAILED', 'SANDBOX_COVERAGE_INSUFFICIENT',
  'AUDIT_RETRY_EXHAUSTED', 'BUDGET_CIRCUIT_OPEN', 'PACK_PIN_MISMATCH',
  'SOURCE_PARSE_CACHE_UNAVAILABLE',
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
  'CODEX_ROUND_LIMIT', 'CODEX_TIME_LIMIT', 'CODEX_ABORTED', 'CODEX_PROTOCOL_ERROR',
  'CODEX_SANDBOX_TEST_FAILED', 'CODEX_TEST_TIMEOUT', 'CODEX_TEST_TIMEOUT_UNDIAGNOSED',
  'CODEX_TEST_SANDBOX_UNAVAILABLE', 'CODEX_TEST_SANDBOX_NOT_CONFIGURED',
  'CODEX_COST_UNKNOWN', 'CODEX_USAGE_PROOF_REQUIRED', 'CODEX_BINARY_UNAVAILABLE',
  'CODEX_NODE_UNSUPPORTED', 'CODEX_PACK_PIN_MISMATCH', 'CODEX_RUNTIME_ATTEMPT_REQUIRED',
  'CODEX_TOOL_CALL_LIMIT_UNSUPPORTED', 'CODEX_OUTPUT_UNSAFE', 'CODEX_UNDECLARED_OUTPUT',
  'CODEX_OUTPUT_INVALID', 'CODEX_REQUIRED_WORK_MISSING', 'CODEX_RETURN_OUTPUT_UNCHANGED',
  'CODEX_DRAFT_VALIDATION_LIMIT', 'CODEX_RELAY_BODY_TOO_LARGE', 'CODEX_TURN_FAILED', 'CODEX_RUNTIME_FAILED',
  ...sandboxInfrastructureCodes,
]);

export function publicFailureSummary(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const candidate = raw.replace(/^(?:(?:Error|SandboxInfrastructureError|RuntimeExecutionError):\s*)+/, '').match(/^([A-Z][A-Z0-9_]{2,63})(?=[:\s]|$)/)?.[1];
  const delivery = docDeliveryFailureMessage(candidate);
  if (delivery) return delivery;
  const code = candidate && (publicCodes.has(candidate) || /^MODEL_(?:GATEWAY_)?HTTP_[1-5]\d\d$/.test(candidate))
    ? candidate : 'WORKFLOW_FAILED';
  const hint = code === 'PI_ROUND_LIMIT' ? '角色已达执行轮数上限'
    : code === 'ACCEPTANCE_SPEC_INVALID' ? '验收清单格式或请求无效'
    : code === 'ACCEPTANCE_COVERAGE_MISSING' ? '验收清单缺少必须验证的业务行为'
    : code === 'PI_TOOL_CALL_LIMIT' || code === 'PI_TOOL_REJECTION_LIMIT' ? '角色已达工具调用上限'
    : code === 'PI_TIME_LIMIT' || code.startsWith('PI_TEST_TIMEOUT') ? '角色执行超时'
    : code === 'PI_ABORTED' ? '角色执行已取消'
    : code === 'PI_COST_UNKNOWN' || code === 'PI_USAGE_PROOF_REQUIRED' ? '模型费用尚无法确认'
    : code.startsWith('PI_TEST_SANDBOX_') ? '测试沙箱不可用'
    : code.startsWith('PI_') ? '角色执行未完成'
    : code === 'CODEX_RELAY_BODY_TOO_LARGE' ? 'Codex 请求内容超过中转上限'
    : code === 'CODEX_ROUND_LIMIT' ? 'Codex 角色已达执行轮数上限'
    : code === 'CODEX_TIME_LIMIT' || code.startsWith('CODEX_TEST_TIMEOUT') ? 'Codex 角色执行超时'
    : code === 'CODEX_ABORTED' ? 'Codex 角色执行已取消'
    : code === 'CODEX_PROTOCOL_ERROR' ? 'Codex App Server 协议异常'
    : code === 'CODEX_SANDBOX_TEST_FAILED' ? 'Codex 独立沙箱测试未通过'
    : code.startsWith('CODEX_TEST_SANDBOX_') ? 'Codex 测试沙箱不可用'
    : code === 'CODEX_COST_UNKNOWN' || code === 'CODEX_USAGE_PROOF_REQUIRED' ? 'Codex 模型费用尚无法确认'
    : code === 'CODEX_BINARY_UNAVAILABLE' ? 'Codex 本地运行时不可用'
    : code === 'CODEX_TOOL_CALL_LIMIT_UNSUPPORTED' ? 'Codex 节点不支持 maxToolCalls 限制'
    : code.startsWith('CODEX_') ? 'Codex 角色执行未完成'
    : sandboxInfrastructureCodes.has(code) ? '沙箱环境不可用，请管理员检查 Docker 和工作区挂载'
    : code.startsWith('MODEL_') ? '模型调用未完成'
      : code.startsWith('SOURCE_') ? '附件解析结果不可用'
      : code.startsWith('SANDBOX_') ? '自动验证未通过'
        : code.startsWith('SCHEMA_') || code.startsWith('MERMAID_') || code.startsWith('VALIDATOR_') ? '交付内容未通过校验'
          : code.startsWith('FEISHU_') || code.startsWith('DOC_') ? '飞书交付未完成'
            : code.startsWith('BUDGET_') ? '预算限制已触发'
              : code.startsWith('PACK_') ? '团队包校验未通过' : '处理未完成';
  return `${code}: ${hint}`;
}
