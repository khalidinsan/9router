import "open-sse/index.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  decrementConnectionInflight,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { isContextLengthError } from "open-sse/services/accountFallback.js";
import {
  checkGrokCli402Circuit,
  GROK_CLI_MAX_EXHAUSTED_ACCOUNT_SKIPS,
  GROK_CLI_MAX_FALLBACK_ACCOUNTS,
} from "open-sse/services/grokCliSafety.js";
import { cacheClaudeHeaders } from "open-sse/utils/claudeHeaderCache.js";
import { handleAntigravityQuotaError, clearAntigravityStrikes } from "../services/antigravityQuota.js";
import { getSettings } from "@/lib/localDb";
import { getCombos } from "@/lib/db/index.js";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { resolveMistralKeyIdentity } from "open-sse/services/mistralSignIn.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { classifyClaudeError } from "open-sse/utils/claudeCloaking.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities } from "open-sse/services/combo.js";
import {
  augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy,
  createCapabilityRanker, CAPABILITY_TIER,
} from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { getKeyAccessContext, enforceKeyAccess, filterAdapterModels } from "../services/keyAccess.js";
import { resolveSmartChoice } from "../services/systemoneRouter.js";
import { detectClientTool } from "open-sse/utils/clientDetector.js";
import { CLAUDE_COMPACT_HEADER, CLAUDE_COMPACT_TRIGGERS, isValidClaudeCompactModel } from "@/shared/constants/cliTools.js";

function getClaudeCompactModel({ headers, endpoint }, body) {
  const model = headers?.[CLAUDE_COMPACT_HEADER];
  if (!model || !isValidClaudeCompactModel(model)) return null;
  if (!/^\/(?:api\/)?v1\/(?:v1\/)?messages\/?$/.test(endpoint)) return null;
  if (detectClientTool(headers, body) !== "claude") return null;
  if (!CLAUDE_COMPACT_TRIGGERS.includes(headers["x-claude-code-compaction"])) return null;
  const requestClass = headers["x-claude-code-request-class"];
  if (requestClass && requestClass !== "compaction") return null;
  return model.trim();
}

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null) {
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  const { model: originalModel, contextMarker: originalMarker } = stripModelContextMarker(body.model);
  if (originalMarker) body.model = originalModel;

  const compactModel = getClaudeCompactModel(clientRawRequest, body);
  // This per-client preference is private to the gateway, including on normal turns.
  if (clientRawRequest.headers?.[CLAUDE_COMPACT_HEADER] !== undefined) {
    const headers = { ...clientRawRequest.headers };
    delete headers[CLAUDE_COMPACT_HEADER];
    clientRawRequest = { ...clientRawRequest, headers };
  }
  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  const sessionId = session?.sessionId || null;

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (!originalModel) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  // Both targets must be authorized before bypass, combo expansion or credential lookup.
  const keyAccess = await getKeyAccessContext(request);
  const keyAccessDenied = await enforceKeyAccess(keyAccess, originalModel);
  if (keyAccessDenied) return keyAccessDenied;

  const { model: modelStr, contextMarker } = compactModel
    ? stripModelContextMarker(compactModel)
    : { model: originalModel, contextMarker: originalMarker };
  if (modelStr !== originalModel) {
    const compactDenied = await enforceKeyAccess(keyAccess, modelStr);
    if (compactDenied) return compactDenied;
    body.model = modelStr;
  }

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return bypassResponse.response || bypassResponse;

  const context = { clientRawRequest, request, apiKey, settings, keyAccess, sessionId };
  const comboModels = await getComboModels(modelStr);
  if (comboModels) return handleChatCombo(body, modelStr, comboModels, context);

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const requiredCapabilities = detectRequiredCapabilities(body);
  const soloAugmented = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings), [modelStr]);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
    return handleComboChat({
      body,
      models: soloAugmented,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, context),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings)
    });
  }

  return handleSingleModelChat(body, modelStr, context, contextMarker ? `${modelStr.slice(modelStr.indexOf("/") + 1)}[${contextMarker}]` : null);
}

// Top-level and nested combos share one request snapshot, but never share an active path.
async function handleChatCombo(body, modelStr, comboModels, context) {
  const { clientRawRequest, settings, keyAccess, sessionId, deferUnsupported } = context;
  if (!Array.isArray(comboModels)) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid combo members");
  const path = new Set(context.path).add(modelStr);
  const members = comboModels.filter((m) => typeof m === "string" && m && !path.has(m));
  if (!members.length) return errorResponse(HTTP_STATUS.BAD_REQUEST, "No reachable combo members");

  const comboCfg = settings.comboStrategies?.[modelStr] || {};
  const comboStrategy = comboCfg.fallbackStrategy || settings.comboStrategy || "fallback";
  const required = detectRequiredCapabilities(body);
  let comboLookup = context.comboLookup;
  if (!comboLookup && required.size && members.some((m) => !m.includes("/"))) {
    comboLookup = Object.fromEntries((await getCombos()).map((c) => [c.name, c.models]));
  }
  const capabilityRank = required.size ? createCapabilityRanker(required, comboLookup, path) : null;
  const child = { ...context, path, comboLookup, deferUnsupported: null };
  if (comboStrategy === "fusion") {
    const panel = [];
    const remaining = [];
    for (const member of members) {
      if (deferUnsupported && capabilityRank?.(member) === CAPABILITY_TIER.UNSUPPORTED) remaining.push(member);
      else panel.push(member);
    }

    // Buffer by seat: parallel replies, retries and late arrivals must not reorder the parent queue.
    const deferred = new Map(panel.map((m) => [m, null]));
    log.info("CHAT", `Combo "${modelStr}" with ${panel.length} models (strategy: fusion)`);
    try {
      return await handleFusionChat({
        body,
        models: panel,
        handleSingleModel: (b, m, isPanel) => {
          const next = deferUnsupported && deferred.has(m)
            ? { ...child, deferUnsupported: (attempts) => deferred.set(m, attempts) }
            : child;
          if (!isPanel || !clientRawRequest) return handleSingleModelChat(b, m, next);
          const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
          return handleSingleModelChat(b, m, { ...next, clientRawRequest: { ...clientRawRequest, body: cleanBody } });
        },
        log,
        comboName: modelStr,
        judgeModel: comboCfg.judgeModel,
        tuning: comboCfg.fusionTuning,
      });
    } finally {
      // Send one batch per panel so the outer seat retains both child and local fallbacks.
      const later = [...deferred.values()].filter(Boolean).flat();
      if (remaining.length) {
        later.push({
          model: modelStr,
          lastResort: true,
          run: (b) => handleChatCombo(b, modelStr, remaining, { ...context, comboLookup, deferUnsupported: null }),
        });
      }
      if (later.length) deferUnsupported(later);
    }
  }

  const augmented = augmentModelsWithCapacityAdapter(members, required, settings, capabilityRank);
  // The outer key grants original members only; adapter additions still need explicit access.
  const models = await filterAdapterModels(keyAccess, augmented, members);
  const adapterAdded = models.filter((m) => !members.includes(m));
  const comboStickyLimit = settings.comboStickyRoundRobinLimit;
  log.info("CHAT", `Combo "${modelStr}" with ${models.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
  return handleComboChat({
    body, models, comboLookup, capabilityRank, deferUnsupported,
    handleSingleModel: withCapacityAdapterStripping(
      (b, m, defer) => handleSingleModelChat(b, m, defer ? { ...child, deferUnsupported: defer } : child),
      adapterAdded
    ),
    log,
    comboName: modelStr,
    comboStrategy,
    comboStickyLimit,
    sessionId,
    smartPolicy: comboCfg.smartPolicy || "smart",
    sessionSticky: comboCfg.sessionSticky !== false,
    confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
    resolveSmartChoice: comboStrategy === "smart"
      ? (b, m) => resolveSmartChoice({ body: b, models: m, routerModel: comboCfg.routerModel, log })
      : null,
  });
}

async function handleSingleModelChat(body, modelStr, context, requestedModel = null) {
  const { request, comboLookup, path, skipRouting = false } = context;
  if (path?.has(modelStr)) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Circular combo reference");
  if (comboLookup && Object.hasOwn(comboLookup, modelStr) && !modelStr.includes("/")) {
    return handleChatCombo(body, modelStr, comboLookup[modelStr], context);
  }
  const modelInfo = await getModelInfo(modelStr, { skipRouting });
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) return handleChatCombo(body, modelStr, comboModels, context);
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  // If this request was routed from another model (see routingRepo), attempt the
  // routed target first. When it fails (accounts exhausted, provider down, error
  // response or exception), fall back to the originally requested model.
  if (modelInfo.routedFrom && !skipRouting && !request?.headers?.get("x-connection-id")) {
    let response = null;
    let thrownError = null;
    try {
      response = await executeSingleModelChat(body, modelInfo, context, requestedModel);
    } catch (err) {
      thrownError = err;
    }
    if (response?.ok) return response;

    const failureStatus = response?.status || 500;
    log.warn(
      "FALLBACK",
      `[ROUTE] Target "${modelInfo.provider}/${modelInfo.model}" failed (${failureStatus}${thrownError ? `: ${thrownError.message}` : ""}) → falling back to original model "${modelInfo.routedFrom}"`
    );
    return handleSingleModelChat(body, modelInfo.routedFrom, { ...context, skipRouting: true }, requestedModel);
  }

  return executeSingleModelChat(body, modelInfo, context, requestedModel);
}

async function executeSingleModelChat(body, modelInfo, context, requestedModelHint = null) {
  const { clientRawRequest, request, apiKey } = context;
  const { provider, model, requestedModel } = modelInfo;

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";
  // Pin to a specific connection (per-account model test / media-style pin)
  const preferredConnectionId = request?.headers?.get("x-connection-id") || null;
  // Allow probing disabled accounts (re-probe quota/403 — not public clients)
  const requestedInactivePin =
    request.headers.get("x-9r-allow-inactive") === "1" ||
    request.headers.get("x-9r-allow-inactive") === "true";
  const internalCliToken = requestedInactivePin
    ? await getConsistentMachineId("9r-cli-auth")
    : null;
  const allowInactivePin =
    requestedInactivePin &&
    request.headers.get("x-9r-cli-token") === internalCliToken;

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let grokCliSharedFailures = 0;
  let grokCliExhaustedSkips = 0;
  // Antigravity 409/429 = quota exhausted with minutes-long reset. Cap how many
  // EXTRA accounts one request may burn: each attempt holds ~13s and deepens the
  // hole for everyone. Fail fast with the last error past the cap.
  let agQuotaFallbacks = 0;
  const AG_QUOTA_MAX_FALLBACKS = 2;
  // Antigravity no-response timeouts can each wait up to the scaled header
  // budget. Allow one alternate account, then fail instead of sweeping all
  // accounts with the same slow payload.
  let agHeaderTimeoutFallbacks = 0;
  const AG_HEADER_TIMEOUT_MAX_FALLBACKS = 1;
  let lastHeaders = null;

  while (true) {
    const isGrokCli = provider === "grok-cli" || provider === "gcli";
    if (isGrokCli) {
      const circuit = checkGrokCli402Circuit();
      if (circuit.isOpen) {
        log.warn("AUTH", `grok-cli 402 circuit open until ${circuit.openUntil}; stopping request`);
        return unavailableResponse(
          HTTP_STATUS.SERVICE_UNAVAILABLE,
          `[${provider}/${model}] Grok CLI upstream quota circuit is temporarily open`,
          circuit.openUntil,
          "shared 402 protection"
        );
      }
      if (!preferredConnectionId && grokCliSharedFailures >= GROK_CLI_MAX_FALLBACK_ACCOUNTS) {
        log.warn("AUTH", `grok-cli shared-failure cap reached (${GROK_CLI_MAX_FALLBACK_ACCOUNTS})`);
        return errorResponse(
          lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE,
          lastError || `Grok CLI fallback stopped after ${GROK_CLI_MAX_FALLBACK_ACCOUNTS} shared failures`
        );
      }
      if (!preferredConnectionId && grokCliExhaustedSkips >= GROK_CLI_MAX_EXHAUSTED_ACCOUNT_SKIPS) {
        log.warn("AUTH", `grok-cli exhausted-account skip cap reached (${GROK_CLI_MAX_EXHAUSTED_ACCOUNT_SKIPS})`);
        return errorResponse(
          lastStatus || HTTP_STATUS.RATE_LIMITED,
          lastError || `Grok CLI stopped after skipping ${GROK_CLI_MAX_EXHAUSTED_ACCOUNT_SKIPS} exhausted accounts`
        );
      }
    }

    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, {
      preferredConnectionId,
      allowInactivePin: allowInactivePin && !!preferredConnectionId,
      requestedModel: requestedModelHint || model,
    });

    // Explicit pin failed (connection missing / disabled / locked)
    if (credentials?.pinFailed) {
      log.warn("AUTH", `Pin failed for ${provider}: ${credentials.error}`);
      return errorResponse(HTTP_STATUS.BAD_REQUEST, credentials.error || "Pinned connection unavailable");
    }

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(
          HTTP_STATUS.NOT_FOUND,
          `No active credentials for provider: ${provider}. ` +
            (provider === "grok-cli" || provider === "gcli"
              ? "Need isActive=true and not reauth/quota_exhausted/permission_denied. bot_flag does not block pick."
              : "Enable at least one active connection for this provider.")
        );
      }
      log.warn("CHAT", "No more accounts available", { provider });
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", lastHeaders);
    }

    // Account selection shown in the unified "▶" line (acc:...)
    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Keys stored before the Mistral key family was recorded (or inserted
    // straight into the database) are identified once, here, and persisted:
    // later requests for the same connection read the stored value. The short
    // timeout keeps a slow console from stalling the first turn, and the prefix
    // fallback still tags `mstrl_` keys correctly when it times out.
    if (provider === "mistral" && !refreshedCredentials.providerSpecificData?.keyType && refreshedCredentials.apiKey) {
      const identity = await resolveMistralKeyIdentity(refreshedCredentials.apiKey, { timeoutMs: 2500 });
      refreshedCredentials.providerSpecificData = {
        ...(refreshedCredentials.providerSpecificData || {}),
        ...identity,
      };
      updateProviderCredentials(credentials.connectionId, {
        providerSpecificData: identity,
        existingProviderSpecificData: credentials.providerSpecificData,
      }).catch(() => { });
    }

    // Use shared chatCore
    const chatSettings = await getSettings();
    const { active, presets } = chatSettings.customPromptConfig || {};
    const promptPreset = chatSettings.customPromptEnabled && presets?.find(p => p.name === active);
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    let result;
    try {
      result = await handleChatCore({
        body: { ...body, model: `${provider}/${model}` },
        modelInfo: { provider, model, requestedModel },
        accountChanged: excludeConnectionIds.size > 0,
        credentials: refreshedCredentials,
        log,
        clientRawRequest,
        connectionId: credentials.connectionId,
        userAgent,
        apiKey,
        ccFilterNaming: !!chatSettings.ccFilterNaming,
        rtkEnabled: !!chatSettings.rtkEnabled,
        headroomEnabled: !!chatSettings.headroomEnabled,
        headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
        headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
        headroomTimeoutMs: chatSettings.headroomTimeoutMs,
        cavemanEnabled: !!chatSettings.cavemanEnabled,
        cavemanLevel: chatSettings.cavemanLevel || "full",
        ponytailEnabled: !!chatSettings.ponytailEnabled,
        ponytailLevel: chatSettings.ponytailLevel || "full",
        customPromptEnabled: !!chatSettings.customPromptEnabled,
        customPrompt: promptPreset?.system ?? chatSettings.customPrompt ?? "",
        customPromptPairs: promptPreset?.pairs,
        reaAllowEnabled: !!chatSettings.reaAllowEnabled,
        pxpipeEnabled: !!chatSettings.pxpipeEnabled,
        pxpipeMinChars: chatSettings.pxpipeMinChars,
        pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
        // Lazily warms the in-process module on first use; null when not installed (fail-open)
        pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
        onPxpipeEvent: appendPxpipeEvent,
        providerThinking,
        // Per-provider user overrides (custom headers / connect timeout) from settings
        providerOverrides: (chatSettings.providerOverrides || {})[provider] || null,
        // Detect source format by endpoint + body
        sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
        onCredentialsRefreshed: async (newCreds) => {
          await updateProviderCredentials(credentials.connectionId, {
            ...newCreds,
            existingProviderSpecificData: credentials.providerSpecificData,
            testStatus: "active"
          });
        },
        onRequestSuccess: async () => {
          await clearAccountError(credentials.connectionId, credentials, model);
          // "Consecutive" strikes: a success clears the breaker for this pair.
          clearAntigravityStrikes(credentials.connectionId, model);
        }
      });
    } finally {
      decrementConnectionInflight(credentials.connectionId);
    }

    if (result.success) return result.response;

    // A request-scoped Claude failure (model-level 429, entitlement refusal,
    // transport error) belongs to this request. Rotating accounts or cooling
    // the credential down would evict a healthy connection.
    const claudeError = provider === "claude"
      ? classifyClaudeError(result.status, result.error, result.response?.headers)
      : null;
    if (claudeError?.requestScoped) return result.response;

    const transientUpstreamTimeout =
      provider === "antigravity" &&
      result.status === HTTP_STATUS.GATEWAY_TIMEOUT &&
      result.transientUpstreamTimeout === true;
    const markOptions = transientUpstreamTimeout ? { transientUpstreamTimeout: true } : undefined;

    // ── Pinned request (per-account model test / re-probe disabled) ──
    // Never rotate to another account. One pin = one attempt = one result.
    if (preferredConnectionId) {
      // Re-probe of already-disabled accounts: do NOT mark unavailable again
      // (that spams DISABLE logs and can race-flip a just-enabled row).
      if (!allowInactivePin) {
        await markAccountUnavailable(
          credentials.connectionId,
          result.status,
          result.error,
          provider,
          model,
          result.resetsAtMs,
          markOptions
        );
      } else {
        log.warn(
          "AUTH",
          `re-probe fail ${credentials.connectionName || preferredConnectionId.slice(0, 8)} [${result.status}] (no fallback, no re-disable)`
        );
      }
      return result.response;
    }

    // Antigravity 409/429: refresh live quota to get exact resetAt before locking
    let quotaResetMs = null;
    let resetsAtMs = result.resetsAtMs || claudeError?.resetsAtMs;
    if (provider === "antigravity" && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleAntigravityQuotaError(
        credentials.connectionId, result.status, model,
        refreshedCredentials.accessToken, credentials.providerSpecificData
      );
      if (quotaResetMs) {
        resetsAtMs = quotaResetMs;
      } else {
        // Quota is not exhausted upstream — transient rate/concurrency limit.
        // Cap cooldown to 3 seconds with zero backoff escalation.
        resetsAtMs = Date.now() + 3000;
      }
    }

    // Exhausted Antigravity model is blocked only in RAM cache until upstream resetAt.
    // Do not persist a modelLock_* for this path. Other providers mark the account
    // unavailable (auto-calculates cooldown with exponential backoff, or precise resetsAtMs).
    const fallbackState = quotaResetMs
      ? { shouldFallback: true }
      : await markAccountUnavailable(
          credentials.connectionId,
          result.status,
          result.error,
          provider,
          model,
          resetsAtMs,
          markOptions
        );
    const shouldFallback = fallbackState.shouldFallback;

    if (shouldFallback) {
      if (isGrokCli) {
        if (fallbackState.authoritativeQuotaExhausted) grokCliExhaustedSkips += 1;
        else grokCliSharedFailures += 1;
      }
      if (transientUpstreamTimeout) {
        agHeaderTimeoutFallbacks += 1;
        if (agHeaderTimeoutFallbacks > AG_HEADER_TIMEOUT_MAX_FALLBACKS) {
          log.warn("CHAT", `Antigravity header-timeout fallback cap reached (${AG_HEADER_TIMEOUT_MAX_FALLBACKS} extra account) — failing fast with last ${result.status} instead of sweeping all accounts`);
          return result.response;
        }
      }
      // Fail fast past the cap: a 3rd consecutive quota error means global
      // exhaustion, not one bad account — sweeping the rest only burns them.
      if (!isGrokCli && provider === "antigravity" && (result.status === 409 || result.status === 429)) {
        agQuotaFallbacks += 1;
        if (agQuotaFallbacks > AG_QUOTA_MAX_FALLBACKS) {
          log.warn("CHAT", `Antigravity quota fallback cap reached (${AG_QUOTA_MAX_FALLBACKS} extra accounts) — failing fast with last ${result.status} instead of burning remaining accounts`);
          return result.response;
        }
      }
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers);
      continue;
    }

    if (isContextLengthError(result.status, result.error)) {
      log.warn(
        "CHAT",
        `Context/prompt too large — returning 400 without rotating accounts · ACC:${credentials.connectionName} · ${String(result.error || "").slice(0, 160)}`
      );
    }

    return result.response;
  }
}
