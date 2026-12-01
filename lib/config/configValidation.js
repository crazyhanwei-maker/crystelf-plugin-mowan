// 核心配置校验：与具体宿主（Guoba / Web）无关的字段规则实现。
// Guoba 适配层只做扁平化/合并/写入，校验统一委派到 validateConfigDocument。
import { isIP } from 'node:net';
import { isDeepStrictEqual } from 'util';
import {
  IMAGE_MONITOR_FIELD_LIMITS,
  IMAGE_MONITOR_VIOLATION_ACTIONS,
  normalizeImageMonitorRiskLevel,
  resolveSearchToolEnabled,
} from './configFieldRules.js';

const FORBIDDEN_CONFIG_KEY_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

export function isForbiddenConfigKey(key = '') {
  return FORBIDDEN_CONFIG_KEY_SEGMENTS.has(String(key || '').trim().toLowerCase());
}

export function assertSafeConfigSegments(parts = []) {
  const forbidden = parts.find(isForbiddenConfigKey);
  if (forbidden) {
    throw new Error(`非法配置字段: ${forbidden}`);
  }
}

export function findForbiddenConfigPath(value, prefix = '') {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findForbiddenConfigPath(value[index], prefix ? `${prefix}.${index}` : String(index));
      if (found) return found;
    }
    return '';
  }
  if (!isPlainObject(value)) return '';
  for (const key of Object.keys(value)) {
    if (isForbiddenConfigKey(key)) return prefix ? `${prefix}.${key}` : key;
    const found = findForbiddenConfigPath(value[key], prefix ? `${prefix}.${key}` : key);
    if (found) return found;
  }
  return '';
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseConfigNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  // 不用 Number() 直接强转：空串、十六进制、指数、Infinity 等形式都应在
  // 配置校验阶段拒绝，避免写盘后再被 Math.max/Math.min 变成 NaN。
  if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return null;
  const num = Number(text);
  return Number.isFinite(num) ? num : null;
}

function pushRangeError(errors, value, min, max, message) {
  if (value === undefined) return;
  const num = parseConfigNumber(value);
  if (num === null || num < min || num > max) {
    errors.push(message);
  }
}

function pushMinError(errors, value, min, message) {
  if (value === undefined) return;
  const num = parseConfigNumber(value);
  if (num === null || num < min) {
    errors.push(message);
  }
}

function pushNumberError(errors, value, message) {
  if (value === undefined) return;
  if (parseConfigNumber(value) === null) errors.push(message);
}

function pushIntegerRangeError(errors, value, min, max, message) {
  if (value === undefined) return;
  const num = parseConfigNumber(value);
  if (num === null || num < min || num > max) {
    errors.push(message);
  } else if (!Number.isInteger(num)) {
    errors.push(`${message}，且必须是整数`);
  }
}

function pushIntegerMinError(errors, value, min, message) {
  if (value === undefined) return;
  const num = parseConfigNumber(value);
  if (num === null || num < min) {
    errors.push(message);
  } else if (!Number.isInteger(num)) {
    errors.push(`${message}，且必须是整数`);
  }
}

function pushSdWebUiIntegerErrors(errors, sdWebUi, label = 'SD WebUI') {
  pushIntegerRangeError(errors, sdWebUi.steps, 1, 150, `${label} 采样步数必须在 1-150 之间`);
  pushIntegerRangeError(errors, sdWebUi.width, 64, 4096, `${label} 宽度必须在 64-4096 之间`);
  pushIntegerRangeError(errors, sdWebUi.height, 64, 4096, `${label} 高度必须在 64-4096 之间`);
  pushIntegerRangeError(errors, sdWebUi.seed, -1, 2147483647, `${label} 随机种子必须在 -1-2147483647 之间`);
  const width = parseConfigNumber(sdWebUi.width);
  const height = parseConfigNumber(sdWebUi.height);
  if (width !== null && width % 8 !== 0) errors.push(`${label} 宽度必须是 8 的倍数`);
  if (height !== null && height % 8 !== 0) errors.push(`${label} 高度必须是 8 的倍数`);
}

function normalizeAiUserAgentValue(value = '') {
  return String(value || '')
    .replace(/[\r\n\t\0-\x1F\x7F]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 200);
}

// 搜索 enabled 缺省时按“沿用当前、默认开启”的归一结果写入 normalizedConfig，
// 调用方（Guoba 保存/导入）直接落盘归一值，校验函数本身不修改入参。
function normalizeSearchEnabledField(source, previousConfig, normalizedConfig) {
  const search = source?.tools?.search;
  if (!isPlainObject(search) || Object.prototype.hasOwnProperty.call(search, 'enabled')) return;
  const resolved = resolveSearchToolEnabled(search, previousConfig?.tools?.search);
  normalizedConfig.tools = {
    ...(isPlainObject(source.tools) ? source.tools : {}),
    search: { ...search, enabled: resolved },
  };
}

/**
 * 校验单个配置文档，并返回归一后的副本（不修改入参）。
 * @param {string} configType 配置名（ai/coreConfig/imageMonitor/...）
 * @param {object} config 待校验配置
 * @param {object|null} previousConfig 当前已生效配置，用于增量校验
 * @returns {{ valid: boolean, errors: string[], normalizedConfig: object }}
 */
export function validateConfigDocument(configType, config = {}, previousConfig = null) {
  const source = config === null || config === undefined ? {} : config;
  const normalizedConfig = isPlainObject(source) ? { ...source } : {};
  const errors = [];

  const forbiddenPath = findForbiddenConfigPath(source);
  if (forbiddenPath) {
    errors.push(`配置包含非法字段名: ${forbiddenPath}`);
  }
  const forbiddenPreviousPath = findForbiddenConfigPath(previousConfig);
  if (forbiddenPreviousPath && !forbiddenPath) {
    errors.push(`现有配置包含非法字段名: ${forbiddenPreviousPath}`);
  }

  switch (configType) {
    case 'ai':
      if (!source.baseApi) errors.push('AI API 地址不能为空，应类似 https://xx.xx.com/v1');
      if (!source.mode) errors.push('对话模式不能为空');
      if (!source.apiKey) errors.push('AI API Key 不能为空');
      if (!source.modelType) errors.push('文本模型不能为空');
      if (source.userAgent !== undefined) {
        const rawUserAgent = String(source.userAgent || '');
        if (/[\r\n]/.test(rawUserAgent)) {
          errors.push('LLM 请求 User-Agent 不能包含换行');
        }
        if (rawUserAgent.length > 200) {
          errors.push('LLM 请求 User-Agent 不能超过 200 个字符');
        }
        normalizedConfig.userAgent = normalizeAiUserAgentValue(rawUserAgent);
      }
      if (source.multimodalEnabled && !String(source.multimodalModel || '').trim()) {
        errors.push('启用多模态时，多模态模型不能为空');
      }
      if (source.character !== undefined && typeof source.character !== 'string') {
        errors.push('表情包角色必须是字符串');
      }
      ['localEnabled', 'preferLocal'].forEach((field) => {
        if (source.memeConfig?.[field] !== undefined && typeof source.memeConfig[field] !== 'boolean') {
          errors.push(`本地表情包配置 ${field} 必须是布尔值`);
        }
      });
      if (source.memeConfig?.localBaseDir !== undefined && typeof source.memeConfig.localBaseDir !== 'string') {
        errors.push('本地表情包目录必须是字符串');
      }
      if (source.botPersona !== undefined && typeof source.botPersona !== 'string') {
        errors.push('机器人设定必须是字符串');
      }

      pushRangeError(errors, source.temperature, 0, 2, '聊天温度必须在 0-2 之间');
      pushIntegerMinError(errors, source.timeout, 1, 'AI 调用超时时间必须大于 0');
      pushIntegerMinError(errors, source.maxSessions, 1, '最大会话数必须大于 0');
      pushIntegerMinError(errors, source.maxIterations, -1, '最大推理轮次不能小于 -1');
      pushIntegerRangeError(errors, source.retryCount, 0, 10, 'AI调用重试次数必须在 0-10 之间');
      pushIntegerRangeError(errors, source.chatHistory, 1, 100, '聊天历史长度必须在 1-100 之间');
      pushIntegerRangeError(errors, source.getChatHistoryLength, 1, 100, '抓取群历史条数必须在 1-100 之间');
      pushIntegerMinError(errors, source.maxMessageLength, 1, '最大消息长度必须大于 0');

      if (source.blockGroup !== undefined && !Array.isArray(source.blockGroup)) {
        errors.push('禁用群聊必须是数组');
      }
      if (source.whiteGroup !== undefined && !Array.isArray(source.whiteGroup)) {
        errors.push('白名单群聊必须是数组');
      }
      if (source.dailyGroupSummary !== undefined) {
        const daily = source.dailyGroupSummary || {};
        if (daily.enabled !== undefined && typeof daily.enabled !== 'boolean') {
          errors.push('每日群聊总结开关必须是布尔值');
        }
        if (daily.targetMode !== undefined && !['selected', 'all'].includes(String(daily.targetMode))) {
          errors.push('每日群聊总结范围必须是 selected 或 all');
        }
        if (daily.enabledGroups !== undefined && !Array.isArray(daily.enabledGroups)) {
          errors.push('每日群聊总结启用群必须是数组');
        }
        if (daily.blockedGroups !== undefined && !Array.isArray(daily.blockedGroups)) {
          errors.push('每日群聊总结禁用群必须是数组');
        }
        pushIntegerRangeError(errors, daily.hour, 0, 23, '每日群聊总结小时必须在 0-23 之间');
        pushIntegerRangeError(errors, daily.minute, 0, 59, '每日群聊总结分钟必须在 0-59 之间');
        pushIntegerRangeError(errors, daily.minMessages, 1, 500, '每日群聊总结最低消息数必须在 1-500 之间');
        pushIntegerRangeError(errors, daily.maxMessages, 10, 1000, '每日群聊总结消息上限必须在 10-1000 之间');
        pushIntegerRangeError(errors, daily.maxMessageChars, 20, 1000, '每日群聊总结单条消息长度必须在 20-1000 之间');
        pushIntegerRangeError(errors, daily.maxSummaryChars, 100, 3000, '每日群聊总结文本长度必须在 100-3000 之间');
        pushIntegerRangeError(errors, daily.retentionDays, 1, 60, '每日群聊总结记录保留天数必须在 1-60 之间');
        pushRangeError(errors, daily.temperature, 0, 2, '每日群聊总结温度必须在 0-2 之间');
        pushIntegerRangeError(errors, daily.maxTokens, 100, 16384, '每日群聊总结输出 token 必须在 100-16384 之间');
        if (daily.includeCommands !== undefined && typeof daily.includeCommands !== 'boolean') {
          errors.push('每日群聊总结命令消息开关必须是布尔值');
        }
        if (daily.imageEnabled !== undefined && typeof daily.imageEnabled !== 'boolean') {
          errors.push('每日群聊总结图片模式开关必须是布尔值');
        }
        ['title', 'prompt'].forEach((field) => {
          if (daily[field] !== undefined && typeof daily[field] !== 'string') {
            errors.push(`每日群聊总结 ${field} 必须是字符串`);
          }
        });
      }
      if (source.fallbackReply !== undefined && typeof source.fallbackReply !== 'string') {
        errors.push('模型故障降级回复必须是字符串');
      }
      ['fallbackSearchReply', 'fallbackTimeoutReply', 'fallbackGenericReply'].forEach((field) => {
        if (source[field] !== undefined && typeof source[field] !== 'string') {
          errors.push(`AI 配置 ${field} 必须是字符串`);
        }
      });

      pushIntegerRangeError(
        errors,
        source.userProfile?.minMessagesToBuild,
        3,
        100,
        '用户画像生成门槛必须在 3-100 之间'
      );
      pushIntegerRangeError(
        errors,
        source.userProfile?.maxProfileItems,
        1,
        10,
        '画像条目上限必须在 1-10 之间'
      );
      pushNumberError(errors, source.affinity?.minScore, '好感度最小值必须是有效数字');
      pushNumberError(errors, source.affinity?.maxScore, '好感度最大值必须是有效数字');
      const minScore = parseConfigNumber(source.affinity?.minScore);
      const maxScore = parseConfigNumber(source.affinity?.maxScore);
      if (minScore !== null && maxScore !== null && minScore >= maxScore) {
        errors.push('好感度最小值必须小于最大值');
      }
      ['positiveKeywords', 'strongPositiveKeywords', 'negativeKeywords', 'strongNegativeKeywords'].forEach((field) => {
        if (source.affinity?.[field] !== undefined && typeof source.affinity[field] !== 'string') {
          errors.push(`好感度配置 ${field} 必须是字符串`);
        }
      });
      pushIntegerMinError(errors, source.affinity?.keywordCooldownMs, 0, '关键词冷却时间不能小于 0');
      pushIntegerMinError(errors, source.affinity?.duplicateTextCooldownMs, 0, '重复文本冷却时间不能小于 0');
      pushIntegerRangeError(
        errors,
        source.affinity?.streakAttenuationThreshold,
        1,
        20,
        '连续衰减阈值必须在 1-20 之间'
      );
      pushRangeError(
        errors,
        source.affinity?.streakAttenuationFactor,
        0,
        1,
        '连续衰减系数必须在 0-1 之间'
      );

      pushIntegerMinError(errors, source.followUp?.windowMs, 0, '回复后继续监听时长不能小于 0');
      pushIntegerRangeError(
        errors,
        source.followUp?.maxMessages,
        1,
        20,
        '回复后继续监听的观察条数必须在 1-20 之间'
      );
      pushRangeError(
        errors,
        source.personality?.stateProbability,
        0,
        1,
        '人格状态触发概率必须在 0-1 之间'
      );
      if (source.personality?.states !== undefined && !Array.isArray(source.personality.states)) {
        errors.push('人格状态列表必须是数组');
      }
      pushRangeError(
        errors,
        source.replyStyle?.multipleProbability,
        0,
        1,
        '特殊回复风格触发概率必须在 0-1 之间'
      );
      if (source.replyStyle?.multipleStyles !== undefined && !Array.isArray(source.replyStyle.multipleStyles)) {
        errors.push('特殊回复风格列表必须是数组');
      }
      pushIntegerRangeError(errors, source.codeRenderer?.fontSize, 10, 24, '代码字体大小必须在 10-24 之间');
      pushIntegerRangeError(errors, source.markdownRenderer?.fontSize, 10, 24, 'Markdown 字体大小必须在 10-24 之间');
      pushIntegerRangeError(errors, source.imageConfig?.timeout, 1000, 300000, '图像生成超时必须在 1000-300000 毫秒之间');
      if (source.imageConfig?.modalities !== undefined && !Array.isArray(source.imageConfig.modalities)) {
        errors.push('图像输出模态必须是数组');
      }
      if (source.imageConfig?.webSearch !== undefined && typeof source.imageConfig.webSearch !== 'boolean') {
        errors.push('Agent Plan 联网搜索开关必须是布尔值');
      }
      if (source.imageConfig?.fallbackApi?.webSearch !== undefined && typeof source.imageConfig.fallbackApi.webSearch !== 'boolean') {
        errors.push('备用 Agent Plan 联网搜索开关必须是布尔值');
      }
      ['fallbackReply', 'fallbackTimeoutReply'].forEach((field) => {
        if (source.imageConfig?.[field] !== undefined && typeof source.imageConfig[field] !== 'string') {
          errors.push(`图像配置 ${field} 必须是字符串`);
        }
      });
      if (source.imageConfig?.sdWebUi !== undefined) {
        if (!isPlainObject(source.imageConfig.sdWebUi)) {
          errors.push('SD WebUI 配置必须是对象');
        } else {
          const sd = source.imageConfig.sdWebUi;
          pushSdWebUiIntegerErrors(errors, sd);
          pushRangeError(errors, sd.cfgScale, 1, 30, 'SD WebUI CFG 必须在 1-30 之间');
          pushRangeError(errors, sd.denoisingStrength, 0, 1, 'SD WebUI 重绘强度必须在 0-1 之间');
        }
      }
      if (source.imageConfig?.fallbackApi?.sdWebUi !== undefined) {
        if (!isPlainObject(source.imageConfig.fallbackApi.sdWebUi)) {
          errors.push('备用 SD WebUI 配置必须是对象');
        } else {
          pushSdWebUiIntegerErrors(errors, source.imageConfig.fallbackApi.sdWebUi, '备用 SD WebUI');
        }
      }
      break;

    case '60s':
    case 'auth':
      if (!source.url) {
        errors.push('URL 不能为空');
      }
      if (source.default !== undefined) {
        if (!isPlainObject(source.default)) {
          errors.push('默认入群验证配置必须是对象');
          break;
        }
        ['enable', 'recall'].forEach((field) => {
          if (source.default[field] !== undefined && typeof source.default[field] !== 'boolean') {
            errors.push(`默认入群验证 ${field} 必须是布尔值`);
          }
        });
        if (source.default.carbon !== undefined) {
          if (!isPlainObject(source.default.carbon)) {
            errors.push('默认手性碳验证配置必须是对象');
          } else {
            ['enable', 'hint', 'hard-mode'].forEach((field) => {
              if (source.default.carbon[field] !== undefined && typeof source.default.carbon[field] !== 'boolean') {
                errors.push(`默认手性碳验证 ${field} 必须是布尔值`);
              }
            });
          }
        }
        pushIntegerRangeError(errors, source.default.timeout, 30, 1800, '默认验证超时时间必须在 30-1800 秒之间');
        pushIntegerRangeError(errors, source.default.frequency, 1, 24, '默认验证次数必须在 1-24 之间');
        if (source.default.autoApprove !== undefined) {
          if (!isPlainObject(source.default.autoApprove)) {
            errors.push('默认加群申请自动通过配置必须是对象');
          } else {
            const auto = source.default.autoApprove;
            if (auto.enable !== undefined && typeof auto.enable !== 'boolean') {
              errors.push('默认加群申请自动通过开关必须是布尔值');
            }
            pushIntegerRangeError(errors, auto.minQqLevel, 0, 255, '默认最低 QQ 等级必须在 0-255 之间');
            pushIntegerRangeError(errors, auto.minAge, 0, 150, '默认最低年龄必须在 0-150 之间');
            ['commentKeywords', 'blockedKeywords', 'customRules'].forEach((field) => {
              if (auto[field] !== undefined && !Array.isArray(auto[field])) {
                errors.push(`默认自动通过 ${field} 必须是数组`);
              }
            });
            if (auto.risk !== undefined) {
              if (!isPlainObject(auto.risk)) {
                errors.push('默认入群风险评分配置必须是对象');
              } else {
                ['enabled', 'scoreEnabled', 'blockBlacklistAutoApprove', 'autoApproveWhitelisted', 'holdHighRisk'].forEach((field) => {
                  if (auto.risk[field] !== undefined && typeof auto.risk[field] !== 'boolean') {
                    errors.push(`默认入群风险评分 ${field} 必须是布尔值`);
                  }
                });
                pushIntegerRangeError(errors, auto.risk.highRiskScore, 1, 100, '默认高风险阈值必须在 1-100 之间');
                pushIntegerRangeError(errors, auto.risk.warningBlockThreshold, 0, 100, '默认警告拦截阈值必须在 0-100 之间');
              }
            }
          }
        }
      }
      break;

    case 'music':
      if (!Array.isArray(source.urls) && !String(source.url || '').trim()) {
        errors.push('音乐服务地址不能为空');
      }
      if (source.urls !== undefined && !Array.isArray(source.urls)) {
        errors.push('音乐源地址必须是数组');
      }
      if (!source.quality) {
        errors.push('音乐质量不能为空');
      }
      break;

    case 'poke':
      pushRangeError(errors, source.replyPoke, 0, 1, '戳一戳概率必须在 0-1 之间');
      if (source.replyMode !== undefined && !['ai', 'normal', 'auto'].includes(String(source.replyMode))) {
        errors.push('戳一戳回复模式必须是 ai、normal 或 auto');
      }
      pushRangeError(errors, source.temperature, 0, 2, '戳一戳温度必须在 0-2 之间');
      pushIntegerRangeError(errors, source.maxTokens, 1, 16384, '戳一戳最大输出长度必须在 1-16384 之间');
      ['memeReplyProbability', 'voiceReplyProbability'].forEach((field) => {
        pushRangeError(errors, source[field], 0, 1, `戳一戳配置 ${field} 必须在 0-1 之间`);
      });
      pushIntegerMinError(errors, source.cooldownMs, 0, '戳一戳用户冷却时间不能小于 0');
      pushIntegerMinError(errors, source.groupRateWindowMs, 1000, '戳一戳群限频窗口不能小于 1000 毫秒');
      pushIntegerMinError(errors, source.groupRateMaxReplies, 1, '戳一戳群窗口回复上限不能小于 1');
      pushIntegerRangeError(errors, source.maxReplyMessages, 1, 10, '戳一戳最大回复条数必须在 1-10 之间');
      pushIntegerMinError(errors, source.followGroupWindowMs, 1000, '戳一戳监听时长不能小于 1000 毫秒');
      pushIntegerMinError(errors, source.followGroupMaxReplies, 0, '戳一戳追踪回复上限不能小于 0');
      if (source.contextSource !== undefined && !['live', 'session', 'hybrid'].includes(String(source.contextSource))) {
        errors.push('戳一戳上下文来源必须是 live、session 或 hybrid');
      }
      pushIntegerRangeError(errors, source.contextMessageLimit, 0, 30, '戳一戳上下文读取条数必须在 0-30 之间');
      pushIntegerRangeError(errors, source.contextLines, 0, 10, '戳一戳上下文注入条数必须在 0-10 之间');
      ['enableTextReply', 'enableMemeReply', 'enableVoiceReply'].forEach((field) => {
        if (source[field] !== undefined && typeof source[field] !== 'boolean') {
          errors.push(`戳一戳配置 ${field} 必须是布尔值`);
        }
      });
      if (source.followGroupAfterPoke !== undefined && typeof source.followGroupAfterPoke !== 'boolean') {
        errors.push('戳一戳继续监听群聊配置必须是布尔值');
      }
      break;

    case 'profile':
      if (!source.nickName) {
        errors.push('机器人昵称不能为空');
      }
      break;

    case 'groupTitle':
      if (source.enabled !== undefined && typeof source.enabled !== 'boolean') {
        errors.push('群头衔申请开关必须是布尔值');
      }
      if (source.autoApprove !== undefined && typeof source.autoApprove !== 'boolean') {
        errors.push('群头衔自动通过开关必须是布尔值');
      }
      if (source.allowedGroups !== undefined && !Array.isArray(source.allowedGroups)) {
        errors.push('群头衔申请允许群必须是数组');
      }
      if (source.blockedGroups !== undefined && !Array.isArray(source.blockedGroups)) {
        errors.push('群头衔申请禁止群必须是数组');
      }
      if (source.approvalRoles !== undefined) {
        if (!Array.isArray(source.approvalRoles)) {
          errors.push('群头衔申请审核身份必须是数组');
        } else if (source.approvalRoles.some(role => !['owner', 'admin'].includes(String(role)))) {
          errors.push('群头衔申请审核身份只能是 owner 或 admin');
        }
      }
      if (source.forbiddenKeywords !== undefined) {
        if (!Array.isArray(source.forbiddenKeywords)) {
          errors.push('群头衔禁用词必须是数组');
        } else if (source.forbiddenKeywords.some(keyword => typeof keyword !== 'string')) {
          errors.push('群头衔禁用词必须是字符串数组');
        } else if (source.forbiddenKeywords.length > 200) {
          errors.push('群头衔禁用词最多 200 个');
        }
      }
      pushIntegerRangeError(errors, source.maxDisplayWidth, 2, 24, '群头衔长度上限必须在 2-24 之间');
      pushIntegerRangeError(errors, source.pendingExpireHours, 1, 720, '群头衔申请过期时间必须在 1-720 小时之间');
      if (source.aiReview !== undefined) {
        if (!isPlainObject(source.aiReview)) {
          errors.push('群头衔 AI 审核配置必须是对象');
        } else {
          if (source.aiReview.enabled !== undefined && typeof source.aiReview.enabled !== 'boolean') {
            errors.push('群头衔 AI 审核开关必须是布尔值');
          }
          if (
            source.aiReview.autoRejectIllegal !== undefined
            && typeof source.aiReview.autoRejectIllegal !== 'boolean'
          ) {
            errors.push('群头衔 AI 自动拒绝开关必须是布尔值');
          }
          ['model', 'policy'].forEach((field) => {
            if (source.aiReview[field] !== undefined && typeof source.aiReview[field] !== 'string') {
              errors.push(`群头衔 AI 审核 ${field} 必须是字符串`);
            }
          });
          pushRangeError(errors, source.aiReview.temperature, 0, 2, '群头衔 AI 审核温度必须在 0-2 之间');
          pushIntegerRangeError(
            errors,
            source.aiReview.maxTokens,
            100,
            1000,
            '群头衔 AI 审核输出 token 必须在 100-1000 之间'
          );
        }
      }
      break;

    case 'coreConfig':
      pushIntegerMinError(errors, source.usageControl?.dailyTokenLimit, 0, '每日 Token 上限不能小于 0');
      pushIntegerMinError(errors, source.usageControl?.dailyRequestLimit, 0, '每日请求上限不能小于 0');
      pushMinError(errors, source.usageControl?.promptPricePer1M, 0, '输入 token 单价不能小于 0');
      pushMinError(errors, source.usageControl?.completionPricePer1M, 0, '输出 token 单价不能小于 0');
      if (source.usageControl?.modelPricing !== undefined && typeof source.usageControl.modelPricing !== 'string') {
        errors.push('按模型单价配置必须是字符串');
      }
      pushIntegerMinError(errors, source.tools?.tts?.maxTextLength, 1, '语音最大文本长度必须大于 0');
      pushIntegerMinError(errors, source.tools?.tts?.maxAutoVoiceTextLength, 1, '自动语音最大长度必须大于 0');
      if (source.tools?.search !== undefined && !isPlainObject(source.tools.search)) {
        errors.push('搜索工具配置必须是对象');
      }
      if (isPlainObject(source.tools?.search)) {
        const search = source.tools.search;
        const previousSearch = previousConfig?.tools?.search;
        if (search.enabled !== undefined && typeof search.enabled !== 'boolean') {
          errors.push('搜索工具开关必须是布尔值');
        }
        const changed = (field, current = search, previous = previousSearch) => (
          !previousConfig || !isDeepStrictEqual(current?.[field], previous?.[field])
        );
        // 显式 enabled 优先；缺失时沿用当前配置，无当前值时按默认开启处理。
        const searchEnabled = resolveSearchToolEnabled(search, previousSearch);
        if (changed('apiMode') && search.apiMode !== undefined && !['default', 'deepseek'].includes(search.apiMode)) {
          errors.push('搜索接口模式只能是 default 或 deepseek');
        }
        if (search.deepseek !== undefined && !isPlainObject(search.deepseek)) {
          errors.push('DeepSeek 搜索工具配置必须是对象');
        } else {
          const deepseek = isPlainObject(search.deepseek) ? search.deepseek : {};
          const baseUrlChanged = changed('baseUrl', search.deepseek, previousSearch?.deepseek);
          const apiKeyChanged = changed('apiKey', search.deepseek, previousSearch?.deepseek);
          const baseUrl = String(deepseek.baseUrl || '').trim();
          if (searchEnabled
            && search.apiMode === 'deepseek'
            && (baseUrlChanged || apiKeyChanged || changed('apiMode') || changed('enabled'))
            && !baseUrl) {
            // 与 USAGE 文档和网页设置一致：搜索启用时 DeepSeek Base URL 必填；关闭搜索时不阻塞空地址。
            // 开启/关闭 search.enabled 本身也视为真正保存搜索设置，空 Base URL 必须拦截。
            errors.push('DeepSeek 搜索工具 Base URL 在 DeepSeek 模式下不能为空');
          } else if (baseUrlChanged && deepseek.baseUrl !== undefined && typeof deepseek.baseUrl !== 'string') {
            errors.push('DeepSeek 搜索工具 Base URL 必须是字符串');
          } else if (baseUrlChanged && baseUrl) {
            try {
              const parsed = new URL(baseUrl);
              if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
                errors.push('DeepSeek 搜索工具 Base URL 必须是 http/https 地址，且不能包含账号密码');
              }
            } catch {
              errors.push('DeepSeek 搜索工具 Base URL 格式不正确');
            }
          }
          if (changed('apiKey', search.deepseek, previousSearch?.deepseek) && deepseek.apiKey !== undefined && typeof deepseek.apiKey !== 'string') {
            errors.push('DeepSeek 搜索工具 API Key 必须是字符串');
          }
        }
        if (changed('maxResults')) pushIntegerRangeError(errors, search.maxResults, 1, 50, '搜索结果数量必须在 1-50 之间');
        if (changed('timeoutMs')) pushIntegerRangeError(errors, search.timeoutMs, 1000, 60000, '搜索超时必须在 1000-60000 毫秒之间');
        normalizeSearchEnabledField(source, previousConfig, normalizedConfig);
      }
      if (source.tools?.webAgent) {
        const webAgent = source.tools.webAgent;
        ['enabled', 'allowDownloads'].forEach((field) => {
          if (webAgent[field] !== undefined && typeof webAgent[field] !== 'boolean') {
            errors.push(`群聊网页 Agent 配置 ${field} 必须是布尔值`);
          }
        });
        pushIntegerRangeError(errors, webAgent.maxDownloadBytes, 65536, 20971520, '网页 Agent 单文件大小必须在 64KB-20MB 之间');
        pushIntegerRangeError(errors, webAgent.timeoutMs, 1000, 60000, '网页 Agent 下载超时必须在 1000-60000 毫秒之间');
      }
      if (source.tools?.logDiagnosis) {
        const logDiagnosis = source.tools.logDiagnosis;
        if (logDiagnosis.enabled !== undefined && typeof logDiagnosis.enabled !== 'boolean') {
          errors.push('AI 日志自诊断配置 enabled 必须是布尔值');
        }
        pushIntegerRangeError(errors, logDiagnosis.maxTailLength, 6000, 60000, 'AI 日志自诊断单文件读取上限必须在 6000-60000 之间');
        pushIntegerRangeError(errors, logDiagnosis.maxTokens, 400, 2400, 'AI 日志自诊断输出 token 必须在 400-2400 之间');
      }
      break;

    case 'imageMonitor':
      ['enabled', 'storageEnabled', 'saveReviewImages', 'saveMemeImages', 'autoRecallViolation', 'monitorQuotedImages'].forEach((field) => {
        if (source[field] !== undefined && typeof source[field] !== 'boolean') {
          errors.push(`图片监控配置 ${field} 必须是布尔值`);
        }
      });
      if (source.apiBase !== undefined && typeof source.apiBase !== 'string') {
        errors.push('图片监控模型地址必须是字符串');
      }
      if (source.apiKey !== undefined && typeof source.apiKey !== 'string') {
        errors.push('图片监控模型密钥必须是字符串');
      }
      if (source.model !== undefined && typeof source.model !== 'string') {
        errors.push('图片监控模型名称必须是字符串');
      }
      if (source.prompt !== undefined && typeof source.prompt !== 'string') {
        errors.push('图片监控提示词必须是字符串');
      }
      ['fallbackReply', 'fallbackTimeoutReply'].forEach((field) => {
        if (source[field] !== undefined && typeof source[field] !== 'string') {
          errors.push(`图片监控配置 ${field} 必须是字符串`);
        }
      });
      pushRangeError(
        errors,
        source.temperature,
        IMAGE_MONITOR_FIELD_LIMITS.temperature.min,
        IMAGE_MONITOR_FIELD_LIMITS.temperature.max,
        '图片监控温度必须在 0-1 之间'
      );
      pushIntegerRangeError(
        errors,
        source.maxImagesPerMessage,
        IMAGE_MONITOR_FIELD_LIMITS.maxImagesPerMessage.min,
        IMAGE_MONITOR_FIELD_LIMITS.maxImagesPerMessage.max,
        '单条消息最大图片数必须在 1-10 之间'
      );
      // 0 表示不去重，上限与 configSchema/Web 一致（3600000 毫秒）。
      pushIntegerRangeError(
        errors,
        source.duplicateWindowMs,
        IMAGE_MONITOR_FIELD_LIMITS.duplicateWindowMs.min,
        IMAGE_MONITOR_FIELD_LIMITS.duplicateWindowMs.max,
        '图片监控去重窗口必须在 0-3600000 毫秒之间'
      );
      // 与 configSchema/Web 保持一致：1000-300000 毫秒，避免 Guoba 可保存网页会拒绝的值。
      pushIntegerRangeError(
        errors,
        source.analysisTimeoutMs,
        IMAGE_MONITOR_FIELD_LIMITS.analysisTimeoutMs.min,
        IMAGE_MONITOR_FIELD_LIMITS.analysisTimeoutMs.max,
        '图片监控识别超时必须在 1000-300000 毫秒之间'
      );
      if (source.violationAction !== undefined
        && !IMAGE_MONITOR_VIOLATION_ACTIONS.includes(String(source.violationAction))) {
        errors.push('图片监控处理方式必须是 record、alert、recall、warn 或 ignore');
      }
      if (source.riskThreshold !== undefined) {
        const riskLevel = normalizeImageMonitorRiskLevel(source.riskThreshold);
        if (!riskLevel) {
          errors.push('图片监控违规阈值必须是 low、medium、high 或 0-1 数字');
        } else if (riskLevel !== source.riskThreshold) {
          // 旧版数字阈值迁移为等级，但只写入归一后的副本，避免校验函数悄悄改入参。
          normalizedConfig.riskThreshold = riskLevel;
        }
      }
      if (source.allowedGroups !== undefined && !Array.isArray(source.allowedGroups)) {
        errors.push('图片监控白名单群必须是数组');
      }
      if (source.blockedGroups !== undefined && !Array.isArray(source.blockedGroups)) {
        errors.push('图片监控黑名单群必须是数组');
      }
      if (source.saveMemeCharacters !== undefined && !Array.isArray(source.saveMemeCharacters)) {
        errors.push('图片监控入库角色白名单必须是数组');
      }
      if (source.saveMemeKeywords !== undefined && !Array.isArray(source.saveMemeKeywords)) {
        errors.push('图片监控入库关键词白名单必须是数组');
      }
      break;

    case 'config':
      [
        'autoUpdate',
        'poke',
        '60s',
        'zwa',
        'rss',
        'help',
        'dependencyRepair',
        'welcome',
        'faceReply',
        'imageMonitor',
        'ai',
        'music',
        'auth',
        'groupManagement',
        'groupTitle',
        'webConsole',
        'webConsoleReadOnly',
        'webConsolePortAutoIncrement',
        'webConsoleExposeLogs',
        'webConsoleMaskSensitiveConfig',
      ].forEach((field) => {
        if (source[field] !== undefined && typeof source[field] !== 'boolean') {
          errors.push(`配置开关 ${field} 必须是布尔值`);
        }
      });
      pushIntegerRangeError(errors, source.maxFeed, 1, 50, '最长订阅数量必须在 1-50 之间');
      pushIntegerRangeError(errors, source.webConsolePageSize, 1, 100, '控制台每页数量必须在 1-100 之间');
      pushIntegerRangeError(errors, source.webConsoleMaxPageSize, 1, 500, '控制台最大每页数量必须在 1-500 之间');
      const pageSize = parseConfigNumber(source.webConsolePageSize);
      const maxPageSize = parseConfigNumber(source.webConsoleMaxPageSize);
      if (pageSize !== null && maxPageSize !== null && pageSize > maxPageSize) {
        errors.push('控制台每页数量不能大于最大每页数量');
      }
      if (source.webConsoleToken !== undefined && typeof source.webConsoleToken !== 'string') {
        errors.push('控制台登录口令必须是字符串');
      }
      if (source.webConsoleHost !== undefined && typeof source.webConsoleHost !== 'string') {
        errors.push('控制台地址必须是字符串');
      }
      if (source.webConsoleTrustedProxies !== undefined) {
        const rawProxyList = source.webConsoleTrustedProxies;
        if (!Array.isArray(rawProxyList) && typeof rawProxyList !== 'string') {
          errors.push('可信代理列表必须是 IP 数组或逗号分隔字符串');
        } else if (typeof rawProxyList === 'string' && rawProxyList.trim() === '') {
          // 运行时把空字符串归一化为“无代理”；校验侧必须允许用户清空该配置。
        } else {
          const entries = Array.isArray(rawProxyList)
            ? rawProxyList
            : String(rawProxyList).split(',');
          for (const entry of entries) {
            if (typeof entry !== 'string') {
              errors.push('可信代理列表只能包含 IP 字符串');
              continue;
            }
            const address = entry.trim().replace(/^\[(.*)\]$/, '$1');
            if (!address || isIP(address) === 0) {
              errors.push(`可信代理必须是 IPv4 或 IPv6 地址：${entry || '(空)'}`);
            }
          }
        }
      }
      if (source.webConsoleBackgroundSourceUrl !== undefined) {
        if (typeof source.webConsoleBackgroundSourceUrl !== 'string') {
          errors.push('控制台壁纸源必须是字符串');
        } else if (source.webConsoleBackgroundSourceUrl.trim()) {
          try {
            const parsed = new URL(source.webConsoleBackgroundSourceUrl.trim());
            if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
              errors.push('控制台壁纸源必须是 http/https 地址，且不能包含账号密码');
            }
          } catch {
            errors.push('控制台壁纸源 URL 格式不正确');
          }
        }
      }
      pushIntegerRangeError(errors, source.webConsolePort, 1, 65535, '控制台端口必须在 1-65535 之间');
      pushIntegerRangeError(errors, source.webConsoleLogTailLength, 1000, 200000, '日志读取长度必须在 1000-200000 之间');
      pushIntegerRangeError(errors, source.webConsoleProfileRecentMessagesLimit, 0, 100, '画像消息条数必须在 0-100 之间');
      pushIntegerRangeError(errors, source.webConsoleAffinityHistoryLimit, 1, 500, '好感历史条数必须在 1-500 之间');
      break;

    default:
      break;
  }

  return {
    valid: errors.length === 0,
    errors,
    normalizedConfig,
  };
}
