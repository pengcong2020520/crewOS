export interface BusinessCard {
  schema: '2.0';
  config: { update_multi: true };
  header: { title: { tag: 'plain_text'; content: string }; template: string };
  body: { elements: BusinessCardElement[] };
}
export type BusinessCardElement = Record<string, unknown>;
export interface ChannelConfigCardInput {
  chatName: string;
  packs: Array<{ id: string; name: string }>;
  current: { packId: string; projectBudgetUsd: number; stepBudgetUsd: number; context: string };
  token: string;
  version: number;
}
export interface ProjectSummaryCardInput {
  code: string;
  title: string;
  status: string;
  stageLabel: string;
  roleName?: string;
  spentUsd: number;
  budgetUsd: number;
  budgetMessage?: string;
  budgetWarning?: boolean;
  runtimeUnsettled?: { attempts: number; knownPartialUsd: number; chargedPartialUsd: number };
  threadUrl?: string;
  documents?: Array<{ label: string; url: string }>;
  token?: string;
}
export interface BusinessHelpCardInput { configured: boolean; chatName?: string }
export interface DiscussionBudgetCardInput {
  dayKey: string;
  spentUsd: number;
  reservedUsd: number;
  dailyLimitUsd: number;
  completedTurns: number;
  unknownTurns: number;
}

const uuid = /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi;
const internalText = /(?:\b(?:TypeError|RangeError|SyntaxError|Error):|\b[A-Za-z]:\\|\/(?:Users|home|private|tmp|var|srv|opt|etc|workspace|data)\/|(?:^|\s)(?:apps|packages|src|workspace|data)\/)/;
const clip = (value: string, limit: number) => {
  const chars = Array.from(value);
  return chars.length <= limit ? value : `${chars.slice(0, limit - 1).join('')}…`;
};
function display(value: string, limit: number, fallback: string): string {
  if (typeof value !== 'string' || internalText.test(value)) return fallback;
  return clip(value.replace(uuid, '〔内部标识〕').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ').trim(), limit) || fallback;
}
function chatDisplay(value: string | undefined): string {
  return typeof value === 'string' && !/^oc_[a-f0-9]{32}$/i.test(value.trim())
    ? display(value, 60, '当前业务群') : '当前业务群';
}
// User content must never become an @ mention, Markdown link, or card formatting.
const markdown = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replace(/[\\`*_\[\]()#|~]/g, '\\$&');
const text = (content: string) => ({ tag: 'plain_text' as const, content });
const paragraph = (content: string): BusinessCardElement => ({ tag: 'markdown', content });
function card(title: string, elements: BusinessCardElement[], template = 'blue'): BusinessCard {
  return { schema: '2.0', config: { update_multi: true },
    header: { title: text(title), template }, body: { elements } };
}
function validAmount(value: number, positive = false): void {
  if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER / 100 || (positive && value === 0)) {
    throw new Error('BUSINESS_CARD_BUDGET_INVALID');
  }
}
function validToken(value: string): void {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(value)) throw new Error('BUSINESS_CARD_TOKEN_INVALID');
}
function safeUrl(value: string): string | undefined {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u0020<>]/.test(value)) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
}
function link(label: string, url: string): BusinessCardElement {
  return { tag: 'button', text: text(label), type: 'default', behaviors: [{ type: 'open_url', default_url: url }] };
}

export function renderChannelConfigCard(input: ChannelConfigCardInput): BusinessCard {
  validToken(input.token);
  if (!Number.isSafeInteger(input.version) || input.version < 0) throw new Error('BUSINESS_CARD_VERSION_INVALID');
  if (!Array.isArray(input.packs) || input.packs.length === 0 || input.packs.length > 100 ||
    input.packs.some((pack) => !/^[a-z][a-z0-9-]{0,63}$/.test(pack.id)) ||
    new Set(input.packs.map((pack) => pack.id)).size !== input.packs.length) throw new Error('BUSINESS_CARD_PACK_INVALID');
  const currentAvailable = input.packs.some((pack) => pack.id === input.current.packId);
  for (const amount of [input.current.projectBudgetUsd, input.current.stepBudgetUsd]) {
    validAmount(amount, true);
    if (Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-7) throw new Error('BUSINESS_CARD_BUDGET_INVALID');
  }
  if (input.current.stepBudgetUsd > input.current.projectBudgetUsd) throw new Error('BUSINESS_CARD_BUDGET_INVALID');
  // Card input components support at most 1,000 characters. Never truncate a saved configuration silently.
  if (typeof input.current.context !== 'string' || input.current.context.length > 1000 ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(input.current.context)) {
    throw new Error('BUSINESS_CARD_CONTEXT_INVALID');
  }
  const form: BusinessCardElement = { tag: 'form', name: 'channel_config', elements: [
    paragraph('**使用哪支团队**'),
    { tag: 'select_static', name: 'pack_id', required: true, placeholder: text('请选择可执行团队'),
      ...(currentAvailable ? { initial_option: input.current.packId } : {}),
      options: input.packs.map((pack) => ({ text: text(display(pack.name, 60, '团队')), value: pack.id })) },
    paragraph('**默认预算（美元）**\n用于后续新项目；单步预算不能超过项目总预算。'),
    { tag: 'input', name: 'project_budget', required: true, label: text('项目总预算'), input_type: 'text',
      default_value: input.current.projectBudgetUsd.toFixed(2), max_length: 20 },
    { tag: 'input', name: 'step_budget', required: true, label: text('单步预算'), input_type: 'text',
      default_value: input.current.stepBudgetUsd.toFixed(2), max_length: 20 },
    { tag: 'input', name: 'channel_context', label: text('业务背景（选填）'), input_type: 'multiline_text',
      default_value: input.current.context, max_length: 1000 },
    { tag: 'button', name: 'save_channel_config', text: text('保存群设置'), type: 'primary', form_action_type: 'submit',
      behaviors: [{ type: 'callback', value: { action: 'crewos_channel_config', token: input.token, version: input.version } }] },
  ] };
  return card('CrewOS · 群设置', [
    paragraph(`${markdown(chatDisplay(input.chatName))}\n${currentAvailable ? '' : '当前团队不可用，请选择可执行团队。\n'}保存后仅影响新项目，已有项目继续使用原设置。`), form,
  ]);
}

const statuses: Record<string, { label: string; next: string; active?: boolean; color?: string }> = {
  active: { label: '执行中', next: '正在处理当前步骤；可在项目话题里补充信息。', active: true },
  queued: { label: '排队中', next: '等待开始下一步，可在项目话题里补充信息。', active: true },
  running: { label: '执行中', next: '正在处理当前步骤；可在项目话题里补充信息。', active: true },
  waiting_gate: { label: '等待负责人确认', next: '请负责人打开项目话题，核对最新内容后确认或打回。', active: true, color: 'orange' },
  budget_paused: { label: '预算暂停', next: '请负责人核对费用和预算上限，再决定如何处理。', active: true, color: 'orange' },
  failed: { label: '需要处理', next: '请先查看项目状态，处理阻塞原因后重试。', color: 'red' },
  stopped: { label: '已停止', next: '本次执行已停止，已有交付仍可查看。', color: 'grey' },
  done: { label: '已完成', next: '请查看交付内容；新需求可用 /new 立项。', color: 'green' },
};

export function renderProjectSummaryCard(input: ProjectSummaryCardInput): BusinessCard {
  if (!/^P-\d{4,12}$/.test(input.code)) throw new Error('BUSINESS_CARD_PROJECT_CODE_INVALID');
  validAmount(input.spentUsd);
  validAmount(input.budgetUsd, true);
  const pending = input.runtimeUnsettled;
  if (pending && (!Number.isSafeInteger(pending.attempts) || pending.attempts < 0)) {
    throw new Error('BUSINESS_CARD_BUDGET_INVALID');
  }
  if (pending) {
    validAmount(pending.knownPartialUsd);
    validAmount(pending.chargedPartialUsd);
    if (pending.chargedPartialUsd > pending.knownPartialUsd + 1e-9) throw new Error('BUSINESS_CARD_BUDGET_INVALID');
  }
  if (input.token !== undefined && input.token !== '') validToken(input.token);
  const state = (Object.hasOwn(statuses, input.status) ? statuses[input.status] : undefined)
    ?? { label: '状态待确认', next: '请先查看项目状态，确认后再继续。' };
  const role = input.roleName ? `｜${display(input.roleName, 28, '负责同事')}` : '';
  const pendingAmount = (value: number) => `$${value > 0 && value < .00005 ? value.toPrecision(3) : value.toFixed(4)}`;
  const unsettled = Boolean(pending?.attempts);
  const onHold = unsettled && !['running', 'queued', 'active'].includes(input.status);
  const next = onHold
    ? `费用待核对，暂不能重试或提额。请联系管理员核对回执。${pending!.attempts} 次运行时尝试未结算；已知部分 ${pendingAmount(pending!.knownPartialUsd)}，其中已入账 ${pendingAmount(pending!.chargedPartialUsd)}；未决金额不重复加入项目累计。`
    : input.status === 'budget_paused' ? input.budgetMessage || state.next
      : [state.next, input.budgetMessage].filter(Boolean).join('\n');
  const lookup = input.status === 'waiting_gate' ? ' · 用 /status 查看哪些项目在等你确认' : '';
  const elements: BusinessCardElement[] = [
    paragraph(`**${state.label}**${lookup} · ${markdown(display(input.stageLabel, 44, '项目协作') + role)}`),
    paragraph(`下一步：${next}\n预算占用：$${input.spentUsd.toFixed(4)} / $${input.budgetUsd.toFixed(2)}`),
  ];
  if (input.token) {
    const operations: Array<{ operation: 'status' | 'budget' | 'stop' | 'retry'; label: string }> = [
      { operation: 'status', label: '查看状态' }, { operation: 'budget', label: '查看预算' },
      ...(state.active ? [{ operation: 'stop' as const, label: '停止项目' }] : []),
      ...(input.status === 'failed' && !unsettled ? [{ operation: 'retry' as const, label: '重试这一步' }] : []),
    ];
    elements.push({ tag: 'hr' }, paragraph('**项目操作**'), ...operations.map(({ operation, label }) => ({
      tag: 'button', text: text(label), type: operation === 'stop' ? 'danger' : operation === 'retry' ? 'primary' : 'default',
      behaviors: [{ type: 'callback', value: { action: 'crewos_project_control', token: input.token, operation } }],
    })));
  }
  const links: BusinessCardElement[] = [];
  const thread = input.threadUrl && safeUrl(input.threadUrl);
  if (thread) links.push(link('打开项目话题', thread));
  const used = new Set<string>();
  for (const document of (input.documents ?? []).slice(0, 12)) {
    const url = safeUrl(document.url);
    if (!url || used.has(url)) continue;
    used.add(url);
    links.push(link(`查看 · ${display(document.label, 36, '交付文档')}`, url));
    if (used.size === 3) break;
  }
  if (links.length) elements.push({ tag: 'hr' }, paragraph('**查看资料**\n下方入口仅跳转，不会确认或推进流程。'), ...links);
  return card(`${input.code} · ${display(input.title, 54, '项目')}`, elements, onHold ? 'red' : input.budgetWarning && !['failed', 'done', 'stopped'].includes(input.status)
    ? 'orange' : state.color ?? 'blue');
}

export function renderBusinessHelpCard(input: BusinessHelpCardInput): BusinessCard {
  return card('CrewOS · 使用帮助', [
    paragraph(`${markdown(chatDisplay(input.chatName))}${input.configured ? '已配置团队。' : '尚未配置团队，请由配置管理员使用 /bind 设置。'}`),
    paragraph('直接 @我提问或聊想法即可，不会自动立项。\n确定开始时，发送 `/new 需求` 创建项目话题。'),
    paragraph('`/bind` 设置团队、默认预算与业务背景。\n`/status` 查看项目总览；进入项目话题后可继续补充。'),
  ]);
}

export function renderDiscussionBudgetCard(input: DiscussionBudgetCardInput): BusinessCard {
  const timestamp = typeof input.dayKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.dayKey)
    ? Date.parse(`${input.dayKey}T00:00:00.000Z`) : NaN;
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== input.dayKey) {
    throw new Error('BUSINESS_CARD_DAY_INVALID');
  }
  for (const amount of [input.spentUsd, input.reservedUsd, input.dailyLimitUsd]) validAmount(amount);
  for (const count of [input.completedTurns, input.unknownTurns]) {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('BUSINESS_CARD_TURN_COUNT_INVALID');
  }
  return card('CrewOS · 群内讨论用量', [
    paragraph(`UTC 计费日：${input.dayKey}`),
    paragraph(`今日已登记估算费用：$${input.spentUsd.toFixed(4)} / 日上限 $${input.dailyLimitUsd.toFixed(2)}`),
    paragraph(`未闭合预留：$${input.reservedUsd.toFixed(4)}\n已闭合 ${input.completedTurns} 轮 · 未闭合 ${input.unknownTurns} 轮`),
    paragraph('预留用于占用额度，并非已实扣费用；实际费用以供应商账单为准。\n项目预算请用 `/budget P-xxxx` 查看。'),
  ]);
}
