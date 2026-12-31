// 主对话思考等级：纯函数映射模块（无外部依赖，供运行时、沙盒与控制台设置共用）。
// 取值：auto（自动，不传任何思考参数）/ off（关闭思考）/ minimal / low / medium / high / xhigh / max。

export const REASONING_EFFORT_VALUES = Object.freeze([
  'auto',
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

const REASONING_EFFORT_LABELS = Object.freeze({
  auto: '自动（不传参数）',
  off: '关闭思考',
  minimal: '极简（minimal）',
  low: '低（low）',
  medium: '中（medium）',
  high: '高（high）',
  xhigh: '极高（xhigh）',
  max: '最高（max）',
});

// Anthropic thinking.budget_tokens 参考预算（Anthropic 规范要求 budget_tokens >= 1024 且小于 max_tokens）
const ANTHROPIC_THINKING_BUDGETS = Object.freeze({
  minimal: 1024,
  low: 2048,
  medium: 4096,
  high: 8192,
  xhigh: 16384,
  max: 24576,
});

export function normalizeReasoningEffort(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw || ['auto', 'default', 'enabled', 'inherit'].includes(raw)) return 'auto';
  if (['off', 'none', 'disabled', 'false', '0'].includes(raw)) return 'off';
  if (Object.prototype.hasOwnProperty.call(ANTHROPIC_THINKING_BUDGETS, raw)) return raw;
  return 'auto';
}

export function reasoningEffortLabel(value) {
  const normalized = normalizeReasoningEffort(value);
  return REASONING_EFFORT_LABELS[normalized] || REASONING_EFFORT_LABELS.auto;
}

// GPT-5.4+ 在 /chat/completions 下不允许 function tools 与 reasoning_effort 同时出现（上游会直接 400）
export function isReasoningEffortBlockedWithTools(model = '') {
  const match = String(model || '').match(/gpt-5\.(\d+)/i);
  return Boolean(match && Number(match[1]) >= 4);
}

/**
 * 计算当前请求应附加到 body 上的思考参数。
 * 返回 { params, skippedReason }：params 为空对象代表不修改请求体；skippedReason 非空代表因上游限制主动省略。
 */
export function buildReasoningEffortPatch({
  protocol = 'openai',
  reasoningEffort = 'auto',
  model = '',
  hasTools = false,
  maxTokens = 0,
} = {}) {
  const level = normalizeReasoningEffort(reasoningEffort);
  if (level === 'auto') {
    return { params: {}, skippedReason: '' };
  }

  const normalizedProtocol = String(protocol || 'openai').trim().toLowerCase();
  if (normalizedProtocol === 'anthropic') {
    if (level === 'off') {
      return { params: { thinking: { type: 'disabled' } }, skippedReason: '' };
    }
    const budget = ANTHROPIC_THINKING_BUDGETS[level] || 4096;
    const currentMax = Number(maxTokens) > 0 ? Math.round(Number(maxTokens)) : 8192;
    let adjustedMax = currentMax;
    if (adjustedMax - budget < 1024) {
      adjustedMax = Math.min(32768, budget + 2048);
    }
    const params = { thinking: { type: 'enabled', budget_tokens: budget } };
    if (adjustedMax !== currentMax) {
      params.max_tokens = adjustedMax;
    }
    return { params, skippedReason: '' };
  }

  // openai / grok 均走 chat/completions 的 reasoning_effort
  if (hasTools && isReasoningEffortBlockedWithTools(model)) {
    return {
      params: {},
      skippedReason: `模型 ${model} 在 chat/completions 下不支持工具调用与 reasoning_effort 同传，本轮已自动省略思考参数`,
    };
  }
  return {
    params: { reasoning_effort: level === 'off' ? 'none' : level },
    skippedReason: '',
  };
}

// 供用量日志记录“本次请求实际发出的推理强度”：返回 auto / off / 档位 / Anthropic thinking 预算数字。
// 被上游限制主动省略（skippedReason）也如实记为 auto，避免把没发出去的档位记成已生效。
export function resolveAppliedReasoningEffort({
  protocol = 'openai',
  reasoningEffort = 'auto',
  model = '',
  hasTools = false,
  maxTokens = 0,
} = {}) {
  const level = normalizeReasoningEffort(reasoningEffort);
  if (level === 'auto') return 'auto';
  const patch = buildReasoningEffortPatch({ protocol, reasoningEffort: level, model, hasTools, maxTokens });
  if (patch.skippedReason) return 'auto';
  if (Object.prototype.hasOwnProperty.call(patch.params, 'reasoning_effort')) {
    return patch.params.reasoning_effort === 'none' ? 'off' : String(patch.params.reasoning_effort);
  }
  const thinking = patch.params.thinking;
  if (thinking) {
    if (thinking.type === 'disabled') return 'off';
    if (thinking.budget_tokens) return String(thinking.budget_tokens);
  }
  return 'auto';
}
