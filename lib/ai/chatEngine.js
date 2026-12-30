import { buildSystemPrompt } from './promptBuilder.js';
import { getBuiltinTools } from './toolRegistry.js';
import { shouldPreferLocalAgent } from './agentAutoConfig.js';
import { sharedAiTraceStore, aiTraceFormatters } from './aiTraceStore.js';

function safeTraceCall(fn) {
  try { return fn(); } catch { return undefined; }
}

const EXPLICIT_URL_REGEX = /\bhttps?:\/\/[^\s<>"']+/gi;

const USER_MESSAGE_FALLBACKS = Object.freeze({
  initial: '请处理系统消息中描述的当前用户请求。',
  tool_followup: '请根据以上工具执行结果继续处理当前请求。',
  fallback: '请根据以上上下文直接完成当前请求，不要再次调用工具。',
  final: '请根据以上上下文和工具结果直接完成当前请求。',
});

export function shouldUseMultimodalChatModel(config = {}, { hasImages = false } = {}) {
  return config?.multimodalEnabled === true
    && (config?.smartMultimodal !== true || hasImages === true);
}

export function resolveChatModel(config = {}, { hasImages = false } = {}) {
  const textModel = config?.modelType || config?.model || config?.workingModel || '';
  if (!shouldUseMultimodalChatModel(config, { hasImages })) return textModel;
  return config?.multimodalModel || textModel;
}

function extractExplicitWebUrls(text = '') {
  const matches = String(text || '').match(EXPLICIT_URL_REGEX) || [];
  return [...new Set(matches.map(url => url.trim().replace(/[),.!?]+$/, '')))].filter(Boolean);
}

function normalizeMessageText(value, fallback) {
  const text = typeof value === 'string' ? value.trim() : String(value ?? '').trim();
  return text || fallback;
}

export function buildChatCompletionMessages({
  prompt,
  targetMessage,
  imageUrls = [],
  phase = 'initial',
} = {}) {
  const normalizedPhase = Object.hasOwn(USER_MESSAGE_FALLBACKS, phase) ? phase : 'initial';
  const systemContent = normalizeMessageText(prompt, '请根据当前上下文完成用户请求。');
  // 目标消息正文统一放在 user message：初始轮次就是原文；
  // 工具跟进/收尾轮次原本只有一句通用指令，这里把原文补回来，
  // 避免系统提示里再重复一份正文。
  const fallbackInstruction = USER_MESSAGE_FALLBACKS[normalizedPhase];
  const targetText = normalizeMessageText(targetMessage?.content, '');
  const userText = normalizedPhase === 'initial'
    ? normalizeMessageText(targetMessage?.content, USER_MESSAGE_FALLBACKS.initial)
    : [targetText, fallbackInstruction].filter(Boolean).join('\n\n');
  const normalizedImages = normalizedPhase === 'initial' && Array.isArray(imageUrls)
    ? imageUrls.filter(Boolean)
    : [];

  const userContent = normalizedImages.length > 0
    ? [
        { type: 'text', text: userText },
        ...normalizedImages.map(url => ({ type: 'image_url', image_url: { url } })),
      ]
    : userText;

  return [
    { role: 'system', content: systemContent },
    { role: 'user', content: userContent },
  ];
}

export function shouldForceSearch(targetMessage, chatTools = []) {
  const text = String(targetMessage?.content || '').trim();
  if (!text) return false;
  if (extractExplicitWebUrls(text).length > 0) return false;
  // 当前插件/工作区的问题优先走本地 Agent，不能强制联网搜“版本”
  if (shouldPreferLocalAgent(text)) return false;
  if (shouldPreferStructuredSkill(targetMessage, chatTools)) return false;
  return /(什么时候|何时|最新|刚刚|今天|目前|现在|上线|上架|发布|公告|更新|版本|卡池|up|UP|官网|官宣|前瞻|截至|截止|有效期|到期|日程|赛程|档期|排期|倒计时|限时|活动时间)/i.test(text);
}

// 本轮最多两次搜索：第一次用于主查询，第二次用于换词纠正/补充；
// 重复 query 仍然拒绝，避免模型原地打转。
export const MAX_SEARCH_CALLS_PER_TURN = 2;

export function normalizeSearchQuery(value = '') {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function evaluateSearchCall(options = {}) {
  const normalized = normalizeSearchQuery(options.query);
  const usedQueries = options.usedQueries instanceof Set ? options.usedQueries : new Set();
  const attempts = Math.max(0, Number(options.attempts) || 0);
  const maxCalls = Math.max(1, Number(options.maxCalls) || MAX_SEARCH_CALLS_PER_TURN);
  if (!normalized) {
    return { allowed: false, reason: '搜索关键词不能为空' };
  }
  if (attempts >= maxCalls) {
    return { allowed: false, reason: `本轮搜索次数已达上限（${maxCalls} 次），请基于已有结果回答` };
  }
  if (usedQueries.has(normalized)) {
    return { allowed: false, reason: '本轮已搜索过相同关键词，请换一个不同的查询或直接回答' };
  }
  return { allowed: true, normalized };
}

export async function runChat(ai, toolCtx, history, targetMessage, promptCtx, humanize) {
  const allToolCalls = [];
  let toolResults = [];
  let lastToolReturnToAI = false;
  let lastTextContent = '';
  let finalAnswerFromToolRound = false;
  let hasDeliveredToolOnlyResult = false;
  const calledTools = new Set();
  // search_web 单独计数：每轮最多两次，且 query 不能重复；
  // 失败也会占用一次尝试额度，避免模型无限换词重试。
  let searchAttempts = 0;
  const usedSearchQueries = new Set();
  let forceFinalAnswer = false;
  const builtinTools = await getBuiltinTools(toolCtx);
  const skillToolsDisabled = toolCtx.disableSkillTools === true || toolCtx.config?.skillToolsEnabled === false;
  const sessionSkillTools = skillToolsDisabled
    ? []
    : Array.from(toolCtx.skillManager?.getTools(toolCtx.sessionId)?.values?.() || []);
  const toolsDisabled = toolCtx.config?.toolsEnabled === false || toolCtx.disableTools === true;
  const searchDisabled = toolsDisabled || toolCtx.disableSearchTools === true || toolCtx.config?.searchToolsEnabled === false;
  const voiceDisabled = toolCtx.disableVoiceTools === true || toolCtx.config?.voiceToolsEnabled === false;
  const availableTools = toolsDisabled
    ? []
    : mergeChatTools(builtinTools, sessionSkillTools).filter(tool => (
        (!searchDisabled || !['search_web', 'fetch_web_markdown', 'image_search', 'read_public_api'].includes(tool?.name))
        && (!voiceDisabled || !['list_tts_models', 'speak_text'].includes(tool?.name))
      ));
  const forceSearch = !searchDisabled && shouldForceSearch(targetMessage, availableTools);
  const agentAutoEnabled = availableTools.some(tool => tool?.name === 'agent_analyze');
  const agentExecuteEnabled = availableTools.some(tool => tool?.name === 'agent_execute');
  const effectivePromptCtx = {
    ...promptCtx,
    agentAutoEnabled,
    agentExecuteEnabled,
    // 提示词里只宣传本轮真正可用的搜索能力，避免禁用搜索后仍诱导模型调用 search_web
    searchToolsEnabled: !searchDisabled,
  };
  let lastFailureReason = '';
  let usedFallbackPrompt = false;
  let usedFinalToolPrompt = false;
  const explicitUrls = extractExplicitWebUrls(targetMessage?.content);
  const explicitPageUrl = explicitUrls[0] || '';
  const initialImageUrls = Array.isArray(toolCtx.pendingImageUrls)
    ? toolCtx.pendingImageUrls.filter(Boolean)
    : [];
  const hasInitialImages = initialImageUrls.length > 0;
  const useMultimodalModel = shouldUseMultimodalChatModel(toolCtx.config, { hasImages: hasInitialImages });
  const chatModel = resolveChatModel(toolCtx.config, { hasImages: hasInitialImages });

  const traceId = safeTraceCall(() => sharedAiTraceStore.beginTrace({
    sessionId: toolCtx?.sessionId || '',
    groupId: toolCtx?.groupId || '',
    userId: targetMessage?.userId || toolCtx?.userId || '',
    userName: targetMessage?.userName || '',
    model: chatModel,
    input: {
      ...aiTraceFormatters.summarizeTargetMessage(targetMessage),
      imageCount: initialImageUrls.length,
    },
    context: aiTraceFormatters.buildContextSummary(effectivePromptCtx, history, availableTools, {
      maxIterations: toolCtx?.config?.maxIterations ?? 20,
      forceSearch,
      toolsEnabled: !toolsDisabled,
    }),
  }))?.id || null;

  logger.info(
    `[chat-engine] Session ${toolCtx.sessionId} | target: ${targetMessage.userName}(${targetMessage.userId}): "${targetMessage.content}"`
  );
  logger.info(
    `[chat-engine] Model route: ${chatModel || 'unset'} | images=${hasInitialImages} | multimodal=${toolCtx.config?.multimodalEnabled === true} | smart=${toolCtx.config?.smartMultimodal === true}`
  );

  if (explicitPageUrl && !searchDisabled) {
    const fetchWebTool = builtinTools.find(tool => tool.name === 'fetch_web_markdown');
    if (fetchWebTool?.handler) {
      logger.info(
        `[chat-engine] Explicit URL detected, prefetching page markdown: ${explicitPageUrl}`
      );
      try {
        const prefetchStart = Date.now();
        const result = await fetchWebTool.handler({ url: explicitPageUrl }, toolCtx);
        safeTraceCall(() => sharedAiTraceStore.recordToolStep(traceId, {
          iteration: -1,
          name: fetchWebTool.name,
          label: fetchWebTool.displayName || fetchWebTool.name,
          args: { url: explicitPageUrl },
          result,
          durationMs: Date.now() - prefetchStart,
        }));
        calledTools.add(fetchWebTool.name);
        allToolCalls.push({
          name: fetchWebTool.name,
          args: { url: explicitPageUrl },
          result,
        });
        toolResults = [
          {
            toolName: fetchWebTool.name,
            result,
          },
        ];
        if (result?.success === false) {
          lastFailureReason = result.error || 'fetch_web_markdown failed';
        }
      } catch (error) {
        const result = {
          success: false,
          error: error.message || 'fetch_web_markdown failed',
        };
        safeTraceCall(() => sharedAiTraceStore.recordToolStep(traceId, {
          iteration: -1,
          name: fetchWebTool.name,
          args: { url: explicitPageUrl },
          result,
          error: result.error,
          durationMs: 0,
        }));
        calledTools.add(fetchWebTool.name);
        lastFailureReason = result.error;
        toolResults = [
          {
            toolName: fetchWebTool.name,
            result,
          },
        ];
        allToolCalls.push({
          name: fetchWebTool.name,
          args: { url: explicitPageUrl },
          result,
        });
      }
    }
  }

  const maxIterations = toolCtx.config.maxIterations ?? 20;

  for (let iteration = 0; maxIterations === -1 || iteration < maxIterations; iteration++) {
    const prompt = buildSystemPrompt({
      ...effectivePromptCtx,
      toolResults: toolResults.length > 0 ? toolResults : undefined,
      chatHistory: history,
      targetMessage,
      emojiAgent: humanize.emojiAgent,
      forceSearch,
        allowAiVoice: toolCtx.config?.tools?.tts?.allowAiTrigger,
    });

    logger.info(`[chat-engine] === Prompt (iter ${iteration}) ===`);
    logger.info(prompt);
    logger.info(`[chat-engine] === End Prompt ===`);

    const openaiTools = buildOpenAITools(availableTools);

    const messages = buildChatCompletionMessages({
      prompt,
      targetMessage,
      imageUrls: iteration === 0 ? initialImageUrls : [],
      phase: iteration === 0 ? 'initial' : 'tool_followup',
    });

    safeTraceCall(() => {
      if (traceId) {
        const t = sharedAiTraceStore.getTrace(traceId);
        if (t?.context) t.context.systemPromptChars = Math.max(t.context.systemPromptChars || 0, prompt.length);
      }
    });

    if (iteration === 0 && hasInitialImages) {
      toolCtx.pendingImageUrls = [];
    }

    const llmStartMs = Date.now();
    const resp = await ai.complete({
      model: chatModel,
      multimodal: useMultimodalModel,
      messages,
      tools: openaiTools.length > 0 ? openaiTools : undefined,
      temperature: toolCtx.config.temperature,
      scene: 'chat_engine',
      sessionId: toolCtx.sessionId,
      groupId: toolCtx.groupId,
      userId: toolCtx.userId,
    });
    safeTraceCall(() => sharedAiTraceStore.recordLlmStep(traceId, {
      phase: iteration === 0 ? 'initial' : 'tool_followup',
      iteration,
      model: chatModel,
      multimodal: useMultimodalModel,
      promptChars: prompt.length,
      systemPrompt: prompt,
      messageCount: messages.length,
      toolCount: openaiTools.length,
      content: resp?.content || '',
      reasoning: resp?.reasoning || '',
      toolCalls: resp?.toolCalls || [],
      usage: resp?.usage,
      error: resp?.error || '',
      durationMs: Date.now() - llmStartMs,
    }));

    if (resp.reasoning) {
      logger.info(`[chat-engine] AI reasoning (iter ${iteration}): ${resp.reasoning}`);
    }

    const hasToolCalls = Array.isArray(resp.toolCalls) && resp.toolCalls.length > 0;

    if (resp.error && !resp.content && !hasToolCalls) {
      lastFailureReason = resp.error;
      logger.warn(`[chat-engine] AI complete error (iter ${iteration}): ${resp.error}`);
    }

    if (resp.content) {
      logger.info(`[chat-engine] AI reply (iter ${iteration}): "${resp.content}"`);

      if (!hasToolCalls) {
        lastTextContent = resp.content;
        finalAnswerFromToolRound = false;
      }

      if (toolCtx.onTextContent && resp.content.trim() && !hasToolCalls) {
        const cleanedForCallback = lastTextContent
          .replace(/\[meme:[^\]]+\]/gi, '')
          .replace(/\n{3,}/g, '\n\n')
          .split('\n')
          .map(l => l.trim())
          .join('\n')
          .trim();

        const messages = parseMessages(cleanedForCallback);
        if (messages.length > 0) {
          if (!toolCtx.sentMessageIndices) {
            toolCtx.sentMessageIndices = new Set();
          }
          toolCtx.sentMessageIndices.add(0);

          const callbackResult = toolCtx.onTextContent(cleanedForCallback, 0, messages.length);
          if (callbackResult && typeof callbackResult.then === 'function') {
            callbackResult.catch(err =>
              logger.warn(`[chat-engine] onTextContent callback failed: ${err}`)
            );
          }
        }
      }
    }

    if (!hasToolCalls) {
      break;
    }

    const newToolResults = [];
    let hasReturnToAI = false;

    for (const tc of resp.toolCalls) {
      let args;
      try {
        args = JSON.parse(tc.arguments || '{}');
      } catch {
        args = {};
      }

      if (tc.name === 'end_session') {
        logger.info(`[chat-engine] Session ended: ${args.reason || 'no reason'}`);
        safeTraceCall(() => {
          sharedAiTraceStore.recordToolStep(traceId, {
            iteration,
            name: tc.name,
            args,
            result: { ended: true, reason: args.reason || '' },
            durationMs: 0,
          });
          sharedAiTraceStore.finishTrace(traceId, { endedSession: true, text: '', failureReason: '' });
        });
        return {
          messages: [],
          pendingAt: [],
          pendingPoke: [],
          pendingQuote: undefined,
          toolCalls: allToolCalls,
          emojiPath: null,
          emojiMeta: null,
          forceSearch,
          usedFallbackPrompt,
          usedFinalToolPrompt,
          ...(traceId ? { traceId } : {}),
        };
      }

      logger.info(`[chat-engine] Tool call: ${tc.name}(${JSON.stringify(args).substring(0, 100)})`);
      toolCtx.onToolStatus?.(`正在调用工具：${tc.name}`);

      const isSearchTool = tc.name === 'search_web';
      const searchDecision = isSearchTool
        ? evaluateSearchCall({
          query: args.query,
          usedQueries: usedSearchQueries,
          attempts: searchAttempts,
        })
        : null;

      if ((isSearchTool && !searchDecision?.allowed) || (!isSearchTool && calledTools.has(tc.name))) {
        const result = {
          success: false,
          error: isSearchTool
            ? (searchDecision?.reason || '本轮搜索次数已达上限')
            : `工具 ${tc.name} 在当前会话轮次中已调用过，禁止重复调用`,
        };
        lastFailureReason = result.error;
        logger.warn(`[chat-engine] Skip duplicate tool call: ${tc.name} (${result.error})`);
        safeTraceCall(() => sharedAiTraceStore.recordToolStep(traceId, {
          iteration,
          name: tc.name,
          args,
          result,
          skipped: true,
          skipReason: result.error,
          durationMs: 0,
        }));
        allToolCalls.push({ name: tc.name, args, result });
        newToolResults.push({
          toolName: tc.name,
          result,
        });
        forceFinalAnswer = true;
        continue;
      }

      allToolCalls.push({ name: tc.name, args, result: { processed: true } });
      const matchedTool = availableTools.find(tool => tool.name === tc.name);
      if (matchedTool) {
        if (isSearchTool) {
          searchAttempts += 1;
          usedSearchQueries.add(searchDecision.normalized);
        } else {
          calledTools.add(tc.name);
        }
        try {
          const toolStartMs = Date.now();
          const result = await matchedTool.handler(args, toolCtx);
          safeTraceCall(() => sharedAiTraceStore.recordToolStep(traceId, {
            iteration,
            name: tc.name,
            label: matchedTool.displayName || tc.name,
            args,
            result,
            durationMs: Date.now() - toolStartMs,
          }));
          const toolLabel = matchedTool.displayName || tc.name;
          toolCtx.onToolStatus?.(result?.success === false ? `工具 ${toolLabel} 调用失败` : `工具 ${toolLabel} 调用完成`);
          newToolResults.push({
            toolName: matchedTool.displayName || tc.name,
            result,
          });
          allToolCalls[allToolCalls.length - 1].result = result;
          if (!matchedTool.returnToAI && matchedTool.suppressEmptyReply === true && result?.success !== false) {
            hasDeliveredToolOnlyResult = true;
          }
          if (matchedTool.returnToAI && !(matchedTool.stopOnFailure && result?.success === false)) {
            hasReturnToAI = true;
          }
          if (matchedTool.stopOnFailure && result?.success === false) {
            lastFailureReason = result?.error || `工具 ${tc.name} 调用失败`;
            // 搜索失败时允许用不同 query 再试一次；其他工具保持原有一击失败即收尾
            if (isSearchTool && searchAttempts < MAX_SEARCH_CALLS_PER_TURN) {
              hasReturnToAI = true;
            } else {
              forceFinalAnswer = true;
            }
          }
        } catch (error) {
          safeTraceCall(() => sharedAiTraceStore.recordToolStep(traceId, {
            iteration,
            name: tc.name,
            label: matchedTool.displayName || tc.name,
            args,
            result: { success: false, error: error.message || String(error) },
            error: error.message || String(error),
            durationMs: 0,
          }));
          toolCtx.onToolStatus?.(`工具 ${matchedTool.displayName || tc.name} 调用异常`);
          const result = {
            success: false,
            error: error.message,
          };
          lastFailureReason = error.message || `工具 ${tc.name} 调用异常`;
          newToolResults.push({
            toolName: matchedTool.displayName || tc.name,
            result,
          });
          allToolCalls[allToolCalls.length - 1].result = result;
          if (!matchedTool.stopOnFailure) {
            hasReturnToAI = true;
          } else if (isSearchTool && searchAttempts < MAX_SEARCH_CALLS_PER_TURN) {
            hasReturnToAI = true;
          } else {
            forceFinalAnswer = true;
          }
        }
        continue;
      }
    }

    toolResults = newToolResults;
    lastToolReturnToAI = hasReturnToAI;

    if (forceFinalAnswer) {
      usedFallbackPrompt = true;
      const fallbackPrompt = buildSystemPrompt({
        ...effectivePromptCtx,
        toolResults: newToolResults,
        chatHistory: history,
        targetMessage,
        emojiAgent: humanize.emojiAgent,
      });
      logger.info(`[chat-engine] === Fallback Prompt ===`);
      logger.info(fallbackPrompt);
      logger.info(`[chat-engine] === End Fallback Prompt ===`);

      const fallbackStartMs = Date.now();
      const fallbackResp = await ai.complete({
        model: chatModel,
        multimodal: useMultimodalModel,
        messages: buildChatCompletionMessages({
          prompt: fallbackPrompt,
          targetMessage,
          phase: 'fallback',
        }),
        temperature: toolCtx.config.temperature,
        scene: 'chat_engine_fallback',
        sessionId: toolCtx.sessionId,
        groupId: toolCtx.groupId,
        userId: toolCtx.userId,
      });
      safeTraceCall(() => sharedAiTraceStore.recordLlmStep(traceId, {
        phase: 'fallback',
        iteration,
        model: chatModel,
        multimodal: useMultimodalModel,
        promptChars: fallbackPrompt.length,
        systemPrompt: fallbackPrompt,
        messageCount: 2,
        toolCount: 0,
        content: fallbackResp?.content || '',
        reasoning: fallbackResp?.reasoning || '',
        toolCalls: fallbackResp?.toolCalls || [],
        usage: fallbackResp?.usage,
        error: fallbackResp?.error || '',
        durationMs: Date.now() - fallbackStartMs,
      }));

      if (fallbackResp.content) {
        lastTextContent = fallbackResp.content;
        finalAnswerFromToolRound = true;
        logger.info(`[chat-engine] Fallback AI reply: "${fallbackResp.content}"`);
      } else if (fallbackResp.error) {
        lastFailureReason = fallbackResp.error;
      }
      break;
    }

    if (!hasReturnToAI) {
      break;
    }
  }

  if (toolResults.length > 0 && !finalAnswerFromToolRound && lastToolReturnToAI) {
    usedFinalToolPrompt = true;
    const finalPrompt = buildSystemPrompt({
      ...effectivePromptCtx,
      toolResults,
      chatHistory: history,
      targetMessage,
      emojiAgent: humanize.emojiAgent,
    });
    logger.info(`[chat-engine] === Final Tool Prompt ===`);
    logger.info(finalPrompt);
    logger.info(`[chat-engine] === End Final Tool Prompt ===`);

    const finalStartMs = Date.now();
    const finalResp = await ai.complete({
      model: chatModel,
      multimodal: useMultimodalModel,
      messages: buildChatCompletionMessages({
        prompt: finalPrompt,
        targetMessage,
        phase: 'final',
      }),
      temperature: toolCtx.config.temperature,
      scene: 'chat_engine_final',
      sessionId: toolCtx.sessionId,
      groupId: toolCtx.groupId,
      userId: toolCtx.userId,
    });
    safeTraceCall(() => sharedAiTraceStore.recordLlmStep(traceId, {
      phase: 'final',
      iteration: maxIterations === -1 ? 0 : maxIterations,
      model: chatModel,
      multimodal: useMultimodalModel,
      promptChars: finalPrompt.length,
      systemPrompt: finalPrompt,
      messageCount: 2,
      toolCount: 0,
      content: finalResp?.content || '',
      reasoning: finalResp?.reasoning || '',
      toolCalls: finalResp?.toolCalls || [],
      usage: finalResp?.usage,
      error: finalResp?.error || '',
      durationMs: Date.now() - finalStartMs,
    }));

    if (finalResp.content) {
      lastTextContent = finalResp.content;
      finalAnswerFromToolRound = true;
      logger.info(`[chat-engine] Final AI reply from tool results: "${finalResp.content}"`);
    } else if (finalResp.error) {
      lastFailureReason = finalResp.error;
    }
  }

  if (!lastTextContent.trim() && hasDeliveredToolOnlyResult) {
    safeTraceCall(() => sharedAiTraceStore.finishTrace(traceId, {
      deliveredToolOnly: true,
      text: '',
      failureReason: '',
      voiceCount: Array.isArray(toolCtx.voiceMessages) ? toolCtx.voiceMessages.length : 0,
    }));
    return {
      messages: [],
      voiceMessages: toolCtx.voiceMessages || [],
      pendingAt: [],
      pendingPoke: [],
      pendingQuote: undefined,
      toolCalls: allToolCalls,
      emojiPath: null,
      emojiMeta: null,
      failureReason: '',
      forceSearch,
      usedFallbackPrompt,
      usedFinalToolPrompt,
      deliveredToolOnlyResult: true,
      ...(traceId ? { traceId } : {}),
        };
  }

  const cleanedText = cleanMarkers(lastTextContent);
  const messages = parseMessages(cleanedText);

  let emojiPath = null;
  let emojiMeta = null;
  let finalText = cleanedText;
  if (cleanedText.trim()) {
    const memeResult = await humanize.emojiAgent.processMemeResponse(cleanedText, toolCtx.sessionId);
    if (memeResult.success && memeResult.emojiPath) {
      emojiPath = memeResult.emojiPath;
      emojiMeta = memeResult.emojiMeta || null;
      finalText = memeResult.cleanedText || cleanedText;
      logger.info(
        `[chat-engine] Meme selected: ${memeResult.emojiDescription}, cleaned text: "${finalText}"`
      );
    }
  }

  const finalMessages = parseMessages(finalText);

  logger.info(
    `[chat-engine] Session ${toolCtx.sessionId} done | ${finalMessages.length} msg(s), ${allToolCalls.length} tool call(s)`
  );

  safeTraceCall(() => sharedAiTraceStore.finishTrace(traceId, {
    text: finalMessages.join('\n'),
    segments: finalMessages,
    failureReason: lastFailureReason,
    hasEmoji: Boolean(emojiPath),
    voiceCount: Array.isArray(toolCtx?.voiceMessages) ? toolCtx.voiceMessages.length : 0,
    usedFallbackPrompt,
    usedFinalToolPrompt,
  }));

  const result = {
    messages: finalMessages,
    voiceMessages: toolCtx.voiceMessages || [],
    pendingAt: [],
    pendingPoke: [],
    pendingQuote: undefined,
    toolCalls: allToolCalls,
    emojiPath,
    emojiMeta,
    failureReason: lastFailureReason,
    forceSearch,
    usedFallbackPrompt,
    usedFinalToolPrompt,
    deliveredToolOnlyResult: hasDeliveredToolOnlyResult,
  };
  return traceId && Object.isExtensible(result) ? { ...result, traceId } : result;
}

function cleanMarkers(text) {
  return text.trim();
}

function parseMessages(text) {
  if (!text.trim()) return [];

  if (/\n---\n/.test(text)) {
    return text
      .split(/\n---\n/)
      .map(s => s.trim())
      .filter(Boolean);
  }

  return text
    .split(/\n+/)
    .map(s => s.trim())
    .filter(Boolean);
}

function buildOpenAITools(chatTools) {
  const tools = [];

  tools.push({
    type: 'function',
    function: {
      name: 'end_session',
      description: 'End the current conversation session immediately. Use this when the conversation is complete or you want to stop responding.',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            description: 'Reason for ending the session (optional)',
          },
        },
      },
    },
  });

  for (const tool of chatTools) {
    tools.push({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    });
  }

  return tools;
}

function mergeChatTools(builtinTools = [], skillTools = []) {
  const merged = [];
  const seen = new Set();

  for (const tool of [...builtinTools, ...skillTools]) {
    if (!tool?.name || seen.has(tool.name)) {
      continue;
    }
    seen.add(tool.name);
    merged.push(tool);
  }

  return merged;
}

function hasChatTool(chatTools = [], displayName) {
  return Array.isArray(chatTools) && chatTools.some(tool => tool?.displayName === displayName);
}

function shouldPreferStructuredSkill(targetMessage, chatTools = []) {
  const text = String(targetMessage?.content || '').trim();
  if (!text) {
    return false;
  }

  if (
    hasChatTool(chatTools, 'weather.get_weather') &&
    /(天气|气温|温度|下雨|降雨|降水|湿度|风力|风向|天气预报|预报|体感|穿衣|紫外线|空气质量|分钟级降水)/i.test(text)
  ) {
    return true;
  }

  if (
    hasChatTool(chatTools, 'tracking.get_tracking') &&
    /(快递|物流|单号|运单|包裹|查询快递|查物流|tracking)/i.test(text)
  ) {
    return true;
  }

  if (
    hasChatTool(chatTools, 'tracking.detect_carrier') &&
    /(什么快递|哪家快递|识别快递|快递公司|物流公司)/i.test(text)
  ) {
    return true;
  }

  if (
    hasChatTool(chatTools, 'hotboard.get_hotboard') &&
    /(热搜|热榜|热度榜|榜单|热门榜|趋势榜|平台热榜|微博热搜|知乎热榜|B站热榜|抖音热榜|天气预警|地震速报|历史上的今天)/i.test(text)
  ) {
    return true;
  }

  if (
    hasChatTool(chatTools, 'calendar.get_holiday_calendar') &&
    /(节假日|放假吗|放假安排|调休|工作日|休息日|万年历|黄历|节气)/i.test(text)
  ) {
    return true;
  }

  if (
    hasChatTool(chatTools, 'calendar.get_lunartime') &&
    /(农历|阴历|干支|生肖|今天几号|今天是几月几日|今天星期几|周几)/i.test(text)
  ) {
    return true;
  }

  if (
    hasChatTool(chatTools, 'webparse.get_metadata') &&
    /\bhttps?:\/\/[^\s<>"']+/i.test(text) &&
    /(标题|简介|描述|链接预览|元数据|网站信息|favicon|图标|canonical)/i.test(text)
  ) {
    return true;
  }

  if (
    hasChatTool(chatTools, 'webparse.extract_images') &&
    /\bhttps?:\/\/[^\s<>"']+/i.test(text) &&
    /(图片|图链|提取图片|网页图片|页面图片|封面图)/i.test(text)
  ) {
    return true;
  }

  return false;
}
