import {
  buildKiroCreateResponseUrl,
  buildKiroCreateResponseBody,
  buildKiroCreateResponseHeaders,
  transformCreateResponseStreamToSSE
} from "../utils/kiroCreateResponse.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import {
  KIRO_CODEWHISPERER_TARGET,
  KIRO_ENDPOINT_FALLBACK_STATUSES,
  KIRO_RUNTIME_REGIONS,
  resolveKiroModel,
} from "../config/kiroConstants.js";
import { v4 as uuidv4 } from "uuid";
import { refreshKiroToken } from "../services/tokenRefresh.js";
import { SSE_DONE, SSE_HEADERS } from "../utils/sseConstants.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { STREAM_FIRST_CHUNK_TIMEOUT_MS } from "../config/runtimeConfig.js";
import { estimateInputTokens } from "../utils/usageTracking.js";
import { AWS_EVENTSTREAM } from "../config/awsConstants.js";
import { crc32, parseEventFrame } from "../utils/awsEventStream.js";
import { splitThinkTaggedText, flushThinkTaggedState } from "../translator/concerns/thinkingTags.js";

const KIRO_REPAIR_BUFFER_MAX_BYTES = 8 * 1024 * 1024;
// Regions per service host; a region outside the set is never spliced into the hostname.
const KIRO_SERVICE_REGIONS = {
  q: new Set(["us-east-1", "eu-central-1"]),
  runtime: KIRO_RUNTIME_REGIONS,
  codewhisperer: new Set(["us-east-1"]),
};
// Social sign-ins (Google/GitHub) and imported CLI tokens use the Kiro V2 data
// plane: kiro-cli posts GenerateAssistantResponse to the runtime root with an
// X-Amz-Target header. The Amazon Q / CodeWhisperer surfaces answer that token
// family with a version 400, so these methods must not fall back to them.
const KIRO_SOCIAL_AUTH_METHODS = new Set(["google", "github", "imported"]);
const KIRO_REPAIR_HEARTBEAT_MS = 10_000;
const KIRO_SHORT_FINAL_MAX_CHARS = 800;
const EVENTSTREAM_MAX_MESSAGE_BYTES = AWS_EVENTSTREAM.maxMessageBytes;
const EVENTSTREAM_MAX_HEADERS_BYTES = AWS_EVENTSTREAM.maxHeadersBytes;
const KIRO_EVENT_TYPES = new Set([
  "assistantResponseEvent",
  "reasoningContentEvent",
  "codeEvent",
  "toolUseEvent",
  "messageStopEvent",
  "metadataEvent",
  "MetadataEvent",
  "contextUsageEvent",
  "meteringEvent",
  "metricsEvent"
]);
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const REPAIR_INSTRUCTIONS = Object.freeze({
  tool: "Retry the previous response because its Kiro tool_call wrapper was malformed. If you use the wrapper tool named tool_call, its input must contain a non-empty name and an arguments field.",
  ellipsis: "Retry the previous response because it ended with only an ellipsis. Return the complete final answer, not only ... or ….",
  short_final: "Retry the previous response because its final only announced a future action. Complete the check now and return the result or a concrete blocker."
});
const SHORT_FUTURE_ACTION = /^(?:(?:(?:現在|接著|接下來|下一步)[，,:：\s]*(?:我(?:只)?(?:會|要|將|再)?\s*)?|我只再)(?:補|查|確認|驗證|追(?:查|蹤)?|繼續|檢查|測試)|我(?:會|要|將)(?:再|重新)?(?:補(?:齊|查)?|抓取|查(?:詢)?|確認|驗證|追(?:查|蹤)?|繼續|檢查|測試)|(?:(?:next|now|then)\b[\s,:-]*)?(?:i(?:'ll| will| am going to| need to)|let me)\s+(?:verify|check|confirm|validate|investigate|trace|continue|follow up|test)\b)/iu;
// Keep this tied to the observed whole-response signature. Broader Chinese
// result/progress heuristics create false positives for completed findings.
const OBSERVED_TRAILING_FUTURE_ACTION = /^目前證據顯示[\s\S]{1,700}[。.!?；;]\s*最後補查\s+504\s+access\s+log[，,]\s*確認\s+host[／/]路徑與是否為集中流量[。.!]?$/iu;
const ENGLISH_FUTURE_ACTION = /^(?:(?:next|now|then)\b[\s,:-]*)?(?:i(?:'ll| will| am going to| need to)|let me)\s+(?:verify|check|confirm|validate|investigate|trace|continue|follow up|test)\b/iu;
const ENGLISH_RESULT_CLAUSE = /(?:[:;\n]|[.!?]\s+\S|\b(?:status|checksum|response|deployment)\s+(?:is|are|was|were|matches?|equals?|returned)\b)/iu;
const CHINESE_FUTURE_ACTION = /^(?:(?:現在|接著|接下來|下一步)[，,:：\s]*(?:我(?:只)?(?:會|要|將|再)?\s*)?|我只再|我(?:會|要|將)(?:再|重新)?)(?:補|抓取|查|確認|驗證|追|繼續|檢查|測試)/u;
const CHINESE_RESULT_CLAUSE = /(?:[。！？]\s*\S|(?:版本|狀態|回應|結果|部署|校驗碼)(?:是|為|等於|顯示))/u;
const USER_WAIT = /(?:請(?:你|先)|你(?:先|需要|可以|提供|確認|批准|允許)|等待(?:你|使用者)|等你|核准|同意|授權|\b(?:after|when|once)\s+you\b|\byour\s+(?:approval|confirmation|permission|input)\b|\bwait(?:ing)?\s+for\s+you\b|\bplease\s+(?:approve|confirm|provide|send)\b)/iu;
const COMPLETED_FINAL = /(?:已(?:經)?完成|完成(?:了|驗證|確認)|修復完成|確認無誤|驗證(?:完成|通過)|測試(?:均)?通過|結論|總結|\b(?:done|completed|fixed|verified|confirmed|passed|in conclusion|summary)\b|\b(?:is|are) complete\b)/iu;
const RESULT_EVIDENCE = /(?:顯示|發現|因此|成功|失敗|正常|無錯誤|沒有錯誤|\b(?:found|shows?|showed|because|therefore|succeeded|failed|healthy|green|no errors?)\b)/iu;

function envPositiveInt(name, fallback) {
  const parsed = Number.parseInt(process.env?.[name] || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function concatChunks(chunks, totalBytes) {
  const output = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function makeAbortError(reason) {
  const error = new Error(reason?.message || reason || "Request aborted");
  error.name = "AbortError";
  return error;
}

async function readWithTimeout(reader, signal, timeoutMs, message) {
  if (signal?.aborted) throw makeAbortError(signal.reason);
  let timeout;
  let abortHandler;
  const timeoutPromise = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  const abortPromise = new Promise((_, reject) => {
    abortHandler = () => reject(makeAbortError(signal.reason));
    signal?.addEventListener("abort", abortHandler, { once: true });
  });
  try {
    return await Promise.race([reader.read(), timeoutPromise, abortPromise]);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener?.("abort", abortHandler);
  }
}

async function readResponsePrefix(response, signal, maxBytes, timeoutMs) {
  const reader = response?.body?.getReader?.();
  if (!reader) return "";
  const chunks = [];
  let totalBytes = 0;
  try {
    while (totalBytes < maxBytes) {
      const { done, value } = await readWithTimeout(
        reader,
        signal,
        timeoutMs,
        "Kiro retry error body stalled"
      );
      if (done) break;
      const remaining = maxBytes - totalBytes;
      const chunk = value.byteLength > remaining ? value.slice(0, remaining) : value;
      chunks.push(chunk);
      totalBytes += chunk.byteLength;
      if (value.byteLength > remaining) break;
    }
  } finally {
    await reader.cancel("bounded Kiro retry error body").catch(() => {});
  }
  return decoder.decode(concatChunks(chunks, totalBytes));
}

// The instruction goes into the current user turn, never into a top-level
// `systemPrompt`: kiro.dev answers any body carrying that field with
// 400 REQUEST_BODY_INVALID, so writing it here turned every repair retry into
// a hard failure.
function appendRepairInstruction(body, kind) {
  const repaired = structuredClone(body || {});
  const instruction = REPAIR_INSTRUCTIONS[kind] || "Retry the previous incomplete Kiro response.";
  const msg = repaired?.conversationState?.currentMessage?.userInputMessage;
  if (msg) {
    const content = typeof msg.content === "string" ? msg.content : "";
    msg.content = content ? `${content}\n\n${instruction}` : instruction;
  }
  return repaired;
}

function normalizeStopReason(value) {
  const reason = String(value || "").trim().replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().replace(/[\s-]+/g, "_");
  if (["endturn", "end_turn", "stop", "stop_sequence"].includes(reason)) return "end_turn";
  if (["tooluse", "tool_use", "tool_calls"].includes(reason)) return "tool_use";
  if (["maxtokens", "max_tokens", "max_output_tokens", "length"].includes(reason)) return "max_tokens";
  return reason || null;
}

// Of the reasons stopDisposition() folds into "terminal_incomplete", only these
// mean "usable as far as it got, then the budget ran out" -- the case
// finish_reason "length" exists for. cancelled / pause_turn are abandoned turns
// whose partial content must stay private, so they are deliberately absent.
const KIRO_TRUNCATION_STOP_REASONS = new Set(["model_context_window_exceeded", "max_tokens"]);

function stopDisposition(stopReason, hasToolCalls) {
  if (["malformed_model_output", "invalid_model_output"].includes(stopReason)) return "retryable_protocol_failure";
  if (["cancelled", "pause_turn", "model_context_window_exceeded"].includes(stopReason)) return "terminal_incomplete";
  if (stopReason === "refusal" || /(?:content.*filter|guardrail|safety|policy|blocked)/u.test(stopReason)) return "terminal_refusal";
  if (stopReason === "max_tokens") return hasToolCalls ? "terminal_incomplete" : "length";
  if (stopReason && !["end_turn", "tool_use"].includes(stopReason)) return "unknown_failure";
  if (hasToolCalls || stopReason === "tool_use") return "tool_use";
  if (!stopReason || stopReason === "end_turn") return "complete";
  return "unknown_failure";
}

function mergeStopReason(current, incoming) {
  if (!incoming) return current;
  if (!current) return incoming;
  const severity = (reason) => {
    const disposition = stopDisposition(reason, false);
    if (disposition === "terminal_refusal") return 6;
    if (disposition === "terminal_incomplete") return 5;
    if (disposition === "unknown_failure") return 4;
    if (disposition === "retryable_protocol_failure") return 3;
    if (disposition === "length") return 2;
    return 1;
  };
  return severity(incoming) > severity(current) ? incoming : current;
}

function isEllipsisOnly(value) {
  return ["...", "…"].includes(String(value || "").trim());
}

/**
 * Does this turn carry tool specs — i.e. is Kiro acting as an agent?
 *
 * The two content heuristics below (`isEllipsisOnly`, `isShortFutureAction`)
 * assume the model has ongoing work that a short reply could have interrupted:
 * an agent that says "I'll check the logs next" and stops really did stop
 * mid-task. A plain chat answer has no such work, so "..." or a short sentence
 * is simply the answer.
 *
 * Kiro sends the tool catalog in the current user turn's context. When it is
 * absent, the turn is chat and the heuristics must not run: a user who asks for
 * exactly "..." gets exactly "...", not a retry that explains itself.
 */
function isAgenticTurn(body) {
  const tools = body?.conversationState?.currentMessage?.userInputMessage
    ?.userInputMessageContext?.tools;
  return Array.isArray(tools) && tools.length > 0;
}

/**
 * Can the gate stop holding output and stream from here on?
 *
 * Retry and streaming are mutually exclusive for one turn: a retry replaces the
 * whole response, so once a byte reaches the client it can never be taken back.
 * The gate therefore holds output only while a retry is still possible, and
 * releases the moment one is not.
 *
 * The two signals become dead at very different sizes, so they are tested
 * separately rather than through one combined length.
 *
 * Reasoning: the only branch that reads it fires when `!content.trim()` and the
 * reasoning is *exactly* "..." or "…". Accumulation only ever appends, so once
 * reasoning passes 3 characters that branch can never match again — waiting for
 * a full threshold would hold the entire thinking phase for nothing. This is the
 * case that made thinking arrive in one block: a model can spend thousands of
 * characters reasoning before its first word of content, and none of that was
 * released.
 *
 * Content: `isEllipsisOnly` needs exactly 3 characters, and
 * `isShortFutureAction` returns false past KIRO_SHORT_FINAL_MAX_CHARS, so that
 * is the bound for holding content.
 *
 * Below both bounds everything stays buffered, which is what keeps a cancelled /
 * pause_turn / content_filtered turn private: those dispositions are only known
 * at EOF, and short partial output is exactly what must not leak as a final
 * answer.
 *
 * What is given up is protocol-level retry (`malformed_model_output`) on turns
 * that already streamed. Those can no longer be replaced; the failure is still
 * reported inline, so the client never mistakes the turn for a clean stop.
 */
function canReleaseContent(output) {
  // Reasoning past 3 characters can no longer satisfy the ellipsis branch.
  if (output.reasoning.trim().length > 3) return true;
  return output.content.length > KIRO_SHORT_FINAL_MAX_CHARS;
}

function isShortFutureAction(value) {
  const text = String(value || "").trim().replaceAll("’", "'");
  if (OBSERVED_TRAILING_FUTURE_ACTION.test(text)) return true;
  if (ENGLISH_FUTURE_ACTION.test(text) && ENGLISH_RESULT_CLAUSE.test(text)) return false;
  if (CHINESE_FUTURE_ACTION.test(text) && CHINESE_RESULT_CLAUSE.test(text)) return false;
  return text.length > 0 && text.length <= KIRO_SHORT_FINAL_MAX_CHARS &&
    SHORT_FUTURE_ACTION.test(text) && !USER_WAIT.test(text) &&
    !COMPLETED_FINAL.test(text) && !RESULT_EVIDENCE.test(text);
}

function encodeSSEError(code, message, details) {
  return encoder.encode(`data: ${JSON.stringify({ error: {
    message,
    type: "upstream_error",
    code,
    ...(details ? { details } : {})
  } })}\n\ndata: [DONE]\n\n`);
}

function inspectSSEChunk(chunk, state) {
  for (const line of decoder.decode(chunk).split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const data = line.slice(6).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const event = JSON.parse(data);
      if (event.error) state.error = event.error;
      for (const choice of event.choices || []) {
        const delta = choice.delta || {};
        if (typeof delta.content === "string") state.content += delta.content;
        if (typeof delta.reasoning_content === "string") state.reasoning += delta.reasoning_content;
        if (delta.tool_calls?.length) state.hasToolCalls = true;
      }
    } catch { /* a malformed SSE line is diagnosed by the transformer */ }
  }
}

/**
 * KiroExecutor - Executor for Kiro AI (AWS CodeWhisperer)
 * Uses AWS CodeWhisperer streaming API with AWS EventStream binary format
 */
export class KiroExecutor extends BaseExecutor {
  constructor() {
    super("kiro", PROVIDERS.kiro);
  }

  buildHeaders(credentials, stream = true, url = "") {
    const headers = {
      ...this.config.headers,
      "Amz-Sdk-Request": "attempt=1; max=3",
      "Amz-Sdk-Invocation-Id": uuidv4()
    };
    // AWS JSON surfaces select the operation with X-Amz-Target; the runtime root
    // and the CodeWhisperer path both take GenerateAssistantResponse, while the
    // Amazon Q surface does not.
    if (url.includes("://codewhisperer.") || url.includes("://runtime.")) {
      headers["X-Amz-Target"] = KIRO_CODEWHISPERER_TARGET;
    } else {
      delete headers["X-Amz-Target"];
    }

    // API-key auth: the key is stored as accessToken and sent as a bearer token
    // exactly like an OAuth access token, but with an extra `tokentype: API_KEY`
    // header so CodeWhisperer treats it as a long-lived API key rather than an
    // OIDC/social access token. Mirrors the Kiro IDE headless-auth behavior.
    // Enterprise / Microsoft Entra (external_idp) tokens are OAuth access tokens,
    // but CodeWhisperer requires TokenType=EXTERNAL_IDP to bind them to profiles.
    const authMethod = credentials?.providerSpecificData?.authMethod;
    const isApiKey = authMethod === "api_key";
    const isExternalIdp = authMethod === "external_idp";

    const apiKey = credentials?.apiKey || (isApiKey ? credentials?.accessToken : null);
    if (isApiKey && apiKey) {
      headers["Authorization"] = `Bearer ${apiKey}`;
      headers["TokenType"] = "API_KEY";
    } else if (credentials?.accessToken) {
      headers["Authorization"] = `Bearer ${credentials.accessToken}`;
      if (isExternalIdp) {
        headers["TokenType"] = "EXTERNAL_IDP";
      }
    }

    // Identity split, deliberately:
    //
    //   - `x-amzn-codewhisperer-machine-id: kiro-desktop` is GONE. It is an
    //     IDE identity string, and the whole point of this change is that an
    //     account presents the CLI, not the desktop app.
    //   - `x-amz-sso-bearer` STAYS for compatibility with existing requests;
    //     it carries the same token as Authorization.
    //
    // `x-amzn-kiro-agent-mode` is also kept: kiro-cli knows this header (it is
    // in the CLI binary's field table) and normally carries agent mode in the
    // body instead.
    if (credentials?.accessToken) {
      headers["x-amz-sso-bearer"] = credentials.accessToken;
    }
    headers["x-amzn-kiro-agent-mode"] = "spec";
    // kiro-cli stamps its own attempt counter alongside Amz-Sdk-Request.
    headers["x-kiro-attempt"] = "1;max=3";
    const profileArn = credentials?.providerSpecificData?.profileArn;
    if (profileArn) {
      headers["x-amzn-codewhisperer-profile-arn"] = profileArn;
    }

    return headers;
  }

  /**
   * Auth-aware endpoint ordering.
   *
   * kiro-cli's V2 data plane is the runtime root: POST
   * https://runtime.us-east-1.kiro.dev/ with
   * `X-Amz-Target: AmazonCodeWhispererStreamingService.GenerateAssistantResponse`.
   * Social (Google/GitHub) and imported CLI tokens use that surface. Amazon Q
   * rejects the captured CLI identity with a 400 unsupported-version, so these
   * auth methods use the runtime root only: a runtime 429 must surface as a
   * 429 instead of being masked by a later 400.
   *
   * API-key Kiro connections use the Amazon Q surface. The legacy
   * codewhisperer.* GenerateAssistantResponse endpoint can authenticate the key
   * but rejects the same valid payload with REQUEST_BODY_INVALID. Since a 400
   * is terminal in BaseExecutor, q.* must come before CodeWhisperer for api_key.
   *
   * IAM Identity Center (idc) tokens are AWS SSO access tokens — the same
   * family as external_idp/api_key. The runtime gateway rejects them with
   * 403 "bearer token invalid", so they hit the CodeWhisperer
   * *.amazonaws.com surface, in the region the token was minted in.
   * External IdP enterprise tokens also use the CodeWhisperer surface, with
   * the `TokenType: EXTERNAL_IDP` header. Builder ID keeps the Amazon-first
   * order because there is no verified runtime-root evidence for it.
   *
   * Amazon surfaces reject foreign tokens with 401/403, which DO fall through,
   * so q/codewhisperer-first is safe for the non-social methods.
   */
  getOrderedBaseUrls(credentials) {
    const baseUrls = this.getBaseUrls();
    const authMethod = credentials?.providerSpecificData?.authMethod;

    // Only a covered region reaches the hostname that receives the bearer token.
    const requestedRegion = (credentials?.providerSpecificData?.region || "us-east-1").trim();
    const regionalize = (u) => {
      if (!u.includes("amazonaws.com")) return u;
      const service = u.match(/\/\/([a-z]+)\.[a-z0-9-]+\.amazonaws\.com/)?.[1];
      const covered = KIRO_SERVICE_REGIONS[service];
      if (!covered || !covered.has(requestedRegion)) return u;
      return u.replace(/([a-z]+)\.[a-z0-9-]+\.amazonaws\.com/, `$1.${requestedRegion}.amazonaws.com`);
    };

    const amazon = baseUrls.filter((u) => u.includes("amazonaws.com")).map(regionalize);
    const runtime = baseUrls.filter((u) => !u.includes("amazonaws.com"));
    if (KIRO_SOCIAL_AUTH_METHODS.has(authMethod)) {
      return runtime.length > 0 ? runtime : [baseUrls[0]];
    }

    const q = amazon.filter((u) => u.includes("://q."));
    const remaining = amazon.filter((u) => !u.includes("://q."));
    return q.length > 0
      ? [...q, ...remaining, ...runtime]
      : [...amazon, ...runtime];
  }

  /**
   * BaseExecutor captures getFallbackCount() once and calls
   * shouldRetry(status, urlIndex) without credentials, so an auth-aware chain
   * shorter than config.baseUrls has to travel with the request. Executors are
   * shared singletons, so apply it to a per-request prototype view instead of
   * mutable instance state.
   */
  requestExecutor(credentials) {
    const orderedLength = this.getOrderedBaseUrls(credentials).length;
    if (orderedLength === this.getFallbackCount()) return this;
    const scope = Object.create(this);
    scope.getFallbackCount = () => orderedLength;
    return scope;
  }

  buildUrl(model, stream, urlIndex = 0, credentials = null) {
    const baseUrls = this.getOrderedBaseUrls(credentials);
    const url = baseUrls[urlIndex] || baseUrls[0] || this.config.baseUrl;
    return url;
  }

  // Retry only endpoint/auth-surface failures. Payload-invalid HTTP 400 must be
  // terminal: sending the same malformed body to every surface cannot repair it.
  shouldRetry(status, urlIndex) {
    const hasFallback = urlIndex + 1 < this.getFallbackCount();
    return super.shouldRetry(status, urlIndex)
      || (hasFallback && KIRO_ENDPOINT_FALLBACK_STATUSES.has(status));
  }

  transformRequest(model, body, stream, credentials) {
    return body;
  }

  /**
   * Kiro execute — delegate to BaseExecutor for endpoint fallback + retry, then
   * transform the binary AWS EventStream into OpenAI-shaped SSE on success.
   *
   * Endpoint order comes from getOrderedBaseUrls/buildUrl: social and imported
   * tokens use the runtime root only, while api_key/idc/external_idp start at
   * q.* and builder-id keeps the Amazon-first order. BaseExecutor advances to
   * the next host on 429 (shouldRetry) and on network/5xx errors, while tryRetry
   * handles in-place retries per `retry: {429: 0}`.
   * Note: the baseUrls are alternate surfaces of one regional service, so rotation
   * is edge-level failover — it does not grant fresh 429 quota. Per-account 429
   * spreading is handled upstream by account rotation in sse/handlers/chat.js.
   *
   * Errors are returned untransformed so the upstream handler can read the body,
   * classify the status, and trigger account fallback/cooldown.
   */
  async execute(args) {
    const crMode = (process.env.NINEROUTER_KIRO_CREATE_RESPONSE || process.env.KIRO_CREATE_RESPONSE || "auto").toLowerCase();

    // Direct mode: if configured to always use CreateResponse, skip legacy generateAssistantResponse
    if (crMode === "always" && args?.body?.conversationState) {
      args.log?.debug?.("KIRO", "Using /v1/responses CreateResponse (direct mode)");
      const crResult = await this.executeCreateResponse(args);
      if (crResult?.response?.ok) {
        return crResult;
      }
      if (crResult?.response) {
        return crResult;
      }
    }

    let result = await BaseExecutor.prototype.execute.call(this.requestExecutor(args.credentials), args);

    // CreateResponse fallback: accounts enrolled in the create_response_api
    // experiment receive 429 USER_REQUEST_RATE_EXCEEDED on legacy generateAssistantResponse
    // even with full quota (see #5631). Fall back to POST runtime.<region>.kiro.dev/v1/responses.
    if (result?.response?.status === 429 && args?.body?.conversationState && crMode !== "off") {
      let isRateExceeded = false;
      let errorBody = "";
      try {
        if (typeof result.response.clone === "function") {
          errorBody = await result.response.clone().text();
        } else {
          errorBody = await result.response.text();
          // Restore response body so it remains readable upstream
          result.response = new Response(errorBody, {
            status: result.response.status,
            statusText: result.response.statusText,
            headers: result.response.headers
          });
        }
        isRateExceeded = errorBody.includes("USER_REQUEST_RATE_EXCEEDED");
      } catch {}

      if (isRateExceeded) {
        args.log?.warn?.("KIRO", "generateAssistantResponse hit USER_REQUEST_RATE_EXCEEDED, falling back to /v1/responses CreateResponse");
        try {
          const fallbackResult = await this.executeCreateResponse(args);
          if (fallbackResult?.response?.ok) {
            return fallbackResult;
          }
          if (fallbackResult?.response) {
            return fallbackResult;
          }
        } catch (err) {
          args.log?.error?.("KIRO", `CreateResponse fallback failed: ${err && err.message || err}`);
        }
      }
    }

    if (result?.response?.ok) {
      // KIRO_INTEGRITY_GATE=off streams through, forfeiting the tool-call repair retry.
      if (process.env.KIRO_INTEGRITY_GATE === "off") {
        result.response = this.transformEventStreamToSSE(result.response, args.model, {
          toolSpecs: args.body?.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.tools || []
        });
      } else {
        this.attachIntegrityGate(result, args);
      }
    }
    return result;
  }

  async executeCreateResponse(args) {
    const { model, body, credentials, signal, log, proxyOptions = null } = args;
    const region = (credentials?.providerSpecificData?.region || "us-east-1").trim() || "us-east-1";
    const url = buildKiroCreateResponseUrl(region);
    const crBody = buildKiroCreateResponseBody({ body, credentials, model });
    const headers = buildKiroCreateResponseHeaders({ credentials, body });

    log?.debug?.("KIRO", `CreateResponse -> ${url} | model=${crBody.model}`);

    let response;
    try {
      response = await proxyAwareFetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(crBody),
        signal
      }, proxyOptions);

      // Kiro upstream enforces a strict 1-concurrent-request window. If rapid sequential
      // or parallel requests hit /v1/responses, retry once after 1500ms backoff to absorb it.
      if (response.status === 429 && !signal?.aborted) {
        log?.warn?.("KIRO", "CreateResponse received 429, waiting 1500ms before retry...");
        await new Promise((resolve) => setTimeout(resolve, 1500));
        if (!signal?.aborted) {
          response = await proxyAwareFetch(url, {
            method: "POST",
            headers,
            body: JSON.stringify(crBody),
            signal
          }, proxyOptions);
        }
      }
    } catch (err) {
      log?.error?.("KIRO", `CreateResponse network failure: ${err && err.message || err}`);
      return null;
    }

    if (!response.ok) {
      log?.warn?.("KIRO", `CreateResponse returned status ${response.status}`);
      return { response, url, headers, transformedBody: crBody };
    }

    const transformedStream = transformCreateResponseStreamToSSE(response.body, model);
    const sseResponse = new Response(transformedStream, {
      status: 200,
      headers: { ...SSE_HEADERS }
    });

    return { response: sseResponse, url, headers, transformedBody: crBody };
  }

  attachIntegrityGate(result, args) {
    const abortController = new AbortController();
    const maxBytes = envPositiveInt("KIRO_TOOL_CALL_REPAIR_BUFFER_MAX_BYTES", KIRO_REPAIR_BUFFER_MAX_BYTES);
    const legacyTimeout = envPositiveInt("KIRO_TOOL_CALL_REPAIR_TIMEOUT_MS", STREAM_FIRST_CHUNK_TIMEOUT_MS);
    const ttftTimeoutMs = envPositiveInt("KIRO_TOOL_CALL_REPAIR_TTFT_TIMEOUT_MS", legacyTimeout);
    const stallTimeoutMs = envPositiveInt("KIRO_TOOL_CALL_REPAIR_STALL_TIMEOUT_MS", legacyTimeout);
    const repairEnabled = args.credentials?.providerSpecificData?.kiroToolCallRepair !== false &&
      process.env.KIRO_TOOL_CALL_REPAIR !== "false";
    const forwardAbort = () => abortController.abort(args.signal?.reason);
    args.signal?.addEventListener("abort", forwardAbort, { once: true });
    let open = true;
    let heartbeatTimer;

    const stream = new ReadableStream({
      start: async (controller) => {
        let released = false;
        const emit = (bytes) => {
          if (!open) return;
          released = true;
          try {
            controller.enqueue(bytes);
          } catch {
            open = false;
          }
        };
        const heartbeat = () => {
          // Once output is flowing the client is no longer waiting on silence,
          // so the keep-alive comment has nothing left to say.
          if (!open || released) return;
          try {
            controller.enqueue(encoder.encode(": kiro-validation\n\n"));
          } catch {
            open = false;
          }
        };
        heartbeat();
        heartbeatTimer = setInterval(heartbeat, KIRO_REPAIR_HEARTBEAT_MS);

        try {
          const bytes = await this.runIntegrityRecovery(result.response, args, {
            signal: abortController.signal,
            maxBytes,
            ttftTimeoutMs,
            stallTimeoutMs,
            repairEnabled,
            // Kiro omits token counts when it sends no metricsEvent; the
            // transformer estimates them from the request body, so it must
            // reach the estimator.
            body: args.body,
            // Stream output as soon as a content-shape retry is no longer
            // possible, instead of holding the whole turn. See canReleaseContent().
            onRelease: emit
          });
          if (abortController.signal.aborted) throw makeAbortError(abortController.signal.reason);
          // A released attempt already forwarded its bytes; `bytes` is null.
          if (bytes) controller.enqueue(bytes);
          controller.close();
        } catch (error) {
          if (open && error.name === "AbortError") {
            controller.error(error);
          } else if (open && error.name !== "AbortError") {
            controller.enqueue(encodeSSEError(
              "kiro_integrity_gate_failed",
              error.message || "Kiro integrity validation failed"
            ));
            controller.close();
          }
        } finally {
          open = false;
          clearInterval(heartbeatTimer);
          args.signal?.removeEventListener?.("abort", forwardAbort);
        }
      },
      cancel(reason) {
        open = false;
        clearInterval(heartbeatTimer);
        abortController.abort(reason || "client cancelled");
      }
    });

    result.response = new Response(stream, {
      status: result.response.status,
      statusText: result.response.statusText,
      headers: { ...SSE_HEADERS }
    });
  }

  async runIntegrityRecovery(rawResponse, args, options) {
    const first = await this.readRecoverableIntegrityAttempt(
      rawResponse,
      args.model,
      options,
      "initial"
    );
    if (first.kind === "complete") return first.bytes;
    // Output already reached the client on this attempt, so there is nothing to
    // return and nothing that could be retried — a retry would append a second
    // response after one the caller has already read.
    if (first.kind === "streamed") return null;
    if (first.kind === "terminal_stop" || first.kind === "upstream_error") {
      return this.integrityFailureSSE(first);
    }
    if (first.kind === "invalid_tool" && !options.repairEnabled) {
      return encodeSSEError("invalid_kiro_tool_call", first.message, first.diagnostics);
    }

    const repairKind = ["ellipsis", "short_final", "invalid_tool"].includes(first.kind)
      ? first.kind
      : null;
    const repairBody = repairKind
      ? appendRepairInstruction(args.body, repairKind === "invalid_tool" ? "tool" : repairKind)
      : structuredClone(args.body || {});

    const retry = await BaseExecutor.prototype.execute.call(this.requestExecutor(args.credentials), {
      ...args,
      body: repairBody,
      signal: options.signal
    });
    if (!retry?.response?.ok) {
      let body = "";
      try {
        body = await readResponsePrefix(
          retry?.response,
          options.signal,
          Math.min(options.maxBytes, 4096),
          options.stallTimeoutMs
        );
      } catch (error) {
        if (error.name === "AbortError") throw error;
      }
      return encodeSSEError(
        "kiro_integrity_retry_upstream_error",
        body || `Kiro integrity retry failed with HTTP ${retry?.response?.status || 502}`,
        { status: retry?.response?.status || 502 }
      );
    }

    const second = await this.readRecoverableIntegrityAttempt(
      retry.response,
      args.model,
      options,
      "retry"
    );
    if (second.kind === "complete") return second.bytes;
    if (second.kind === "streamed") return null;
    if (second.kind === "terminal_stop" || second.kind === "upstream_error") {
      return this.integrityFailureSSE(second);
    }
    const code = second.kind === "ellipsis"
      ? "kiro_ellipsis_retry_failed"
      : second.kind === "short_final"
        ? "kiro_short_final_retry_failed"
        : second.kind === "invalid_tool"
          ? "kiro_tool_call_repair_retry_failed"
          : "kiro_missing_terminal_retry_failed";
    return encodeSSEError(
      code,
      `Kiro integrity validation failed after one bounded retry: ${second.message || second.kind}`,
      { attempts: [first.diagnostics, second.diagnostics].filter(Boolean) }
    );
  }

  integrityFailureSSE(attempt) {
    const disposition = attempt.diagnostics?.stop_disposition;
    const code = attempt.diagnostics?.terminal_provenance === "integrity_buffer_exceeded"
      ? "kiro_integrity_buffer_exceeded"
      : attempt.kind === "upstream_error"
      ? "kiro_upstream_eventstream_error"
      : disposition === "terminal_refusal"
        ? "kiro_terminal_refusal"
        : disposition === "terminal_incomplete"
          ? "kiro_terminal_incomplete"
          : "kiro_unknown_stop_reason";
    return encodeSSEError(code, attempt.message || "Kiro stream ended with a terminal failure", attempt.diagnostics);
  }

  async readRecoverableIntegrityAttempt(rawResponse, model, options, attempt) {
    try {
      return await this.readIntegrityAttempt(rawResponse, model, options, attempt);
    } catch (error) {
      if (error.name === "AbortError") throw error;
      return {
        kind: "missing_terminal",
        message: error.message || "Kiro transport read failed",
        diagnostics: {
          attempt,
          terminal_provenance: "transport_read_error",
          transport_state: "upstream_error",
          stop_reason: null,
          stop_disposition: "terminal_incomplete",
          response_state: "no_semantic_output",
          event_counts: {},
          incomplete_frame_bytes: 0
        }
      };
    }
  }

  /**
   * Read an integrity attempt, optionally releasing output as it arrives.
   *
   * With `options.onRelease` supplied, the attempt stops buffering as soon as
   * canReleaseContent() says a content-shape retry is no longer possible, and
   * streams the rest. The return value then carries `streamed: true` and no
   * bytes: the caller has already forwarded everything and must not forward it
   * again.
   */
  async readIntegrityAttempt(rawResponse, model, options, attempt) {
    let diagnostics;
    const transformed = this.transformEventStreamToSSE(rawResponse, model, {
      maxToolBytes: Math.max(1, Math.floor(options.maxBytes / 2)),
      // Needed for the token estimate when Kiro omits contextUsageEvent.
      body: options.body,
      onTerminalState: (value) => {
        diagnostics = value;
      }
    });
    const reader = transformed.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    let sawChunk = false;
    let released = false;
    const output = { content: "", reasoning: "", hasToolCalls: false, error: null };

    try {
      while (true) {
        const timeoutMs = sawChunk ? options.stallTimeoutMs : options.ttftTimeoutMs;
        const phase = sawChunk ? "stalled" : "timed out before first chunk";
        const { done, value } = await readWithTimeout(
          reader,
          options.signal,
          timeoutMs,
          `Kiro integrity validation ${phase}`
        );
        if (done) break;
        sawChunk = true;

        // Once released, forward every subsequent chunk and stop buffering.
        // `totalBytes` is left alone deliberately: it is the buffered-bytes
        // budget, and nothing is buffered any more. Counting streamed bytes
        // against it would trip integrity_buffer_exceeded on a long answer that
        // had already reached the client.
        if (released) {
          options.onRelease(value);
          continue;
        }

        totalBytes += value.byteLength;
        if (totalBytes > options.maxBytes) {
          await reader.cancel("kiro_integrity_buffer_exceeded").catch(() => {});
          return {
            kind: "terminal_stop",
            message: `Kiro integrity buffer exceeded ${options.maxBytes} bytes`,
            diagnostics: { terminal_provenance: "integrity_buffer_exceeded" }
          };
        }
        chunks.push(value);
        inspectSSEChunk(value, output);

        if (options.onRelease && canReleaseContent(output)) {
          released = true;
          options.onRelease(concatChunks(chunks, totalBytes));
          chunks.length = 0;
        }
      }
    } catch (error) {
      await reader.cancel(error.message).catch(() => {});
      if (released && error.name !== "AbortError") {
        const detail = {
          attempt,
          terminal_provenance: "transport_read_error",
          transport_state: "upstream_error",
          stop_reason: null,
          stop_disposition: "terminal_incomplete"
        };
        options.onRelease(encodeSSEError("kiro_missing_terminal", error.message, detail));
        return { kind: "streamed", released: true, diagnostics: detail };
      }
      throw error;
    }

    const safeDiagnostics = {
      attempt,
      terminal_provenance: diagnostics?.terminal_provenance || "missing_terminal_diagnostics",
      transport_state: diagnostics?.transport_state || "unknown",
      stop_reason: diagnostics?.stop_reason || null,
      stop_disposition: diagnostics?.stop_disposition || "terminal_incomplete",
      response_state: diagnostics?.response_state || "no_semantic_output",
      event_counts: diagnostics?.event_counts || {},
      incomplete_frame_bytes: diagnostics?.incomplete_frame_bytes || 0
    };
    if (safeDiagnostics.stop_disposition === "retryable_protocol_failure") {
      const kind = safeDiagnostics.terminal_provenance === "invalid_tool_call"
        ? "invalid_tool"
        : "retryable_stop";
      // Output already reached the client, so a retry would append a second
      // response to one the caller has read. Report the failure instead of
      // replacing what was delivered.
      if (released) return { kind: "streamed", released: true, diagnostics: safeDiagnostics };
      return { kind, message: output.error?.message, diagnostics: safeDiagnostics };
    }
    if (safeDiagnostics.stop_disposition === "terminal_incomplete" ||
        safeDiagnostics.stop_disposition === "terminal_refusal" ||
        safeDiagnostics.stop_disposition === "unknown_failure") {
      const kind = safeDiagnostics.terminal_provenance === "upstream_eventstream_error"
        ? "upstream_error"
        : safeDiagnostics.terminal_provenance === "integrity_buffer_exceeded"
          ? "terminal_stop"
        : ["metadata_stop_reason", "message_stop_event"].includes(safeDiagnostics.terminal_provenance)
          ? "terminal_stop"
          : "missing_terminal";
      if (released) return { kind: "streamed", released: true, diagnostics: safeDiagnostics };
      return { kind, message: output.error?.message, diagnostics: safeDiagnostics };
    }
    if (output.error) {
      if (released) return { kind: "streamed", released: true, diagnostics: safeDiagnostics };
      return { kind: "missing_terminal", message: output.error.message, diagnostics: safeDiagnostics };
    }
    // Content heuristics apply only to agent turns — see isAgenticTurn(). For a
    // plain chat turn a short reply is the answer, and retrying it makes the
    // model re-answer a question it already answered correctly (verified: a
    // request for exactly "..." came back as a paragraph explaining that the
    // ellipsis had been the complete answer).
    if (!output.hasToolCalls && isAgenticTurn(options.body)) {
      if (isEllipsisOnly(output.content) ||
          (!output.content.trim() && isEllipsisOnly(output.reasoning))) {
        if (released) return { kind: "streamed", released: true, diagnostics: safeDiagnostics };
        return { kind: "ellipsis", diagnostics: safeDiagnostics };
      }
      if (isShortFutureAction(output.content)) {
        if (released) return { kind: "streamed", released: true, diagnostics: safeDiagnostics };
        return { kind: "short_final", diagnostics: safeDiagnostics };
      }
    }
    if (released) return { kind: "streamed", released: true, diagnostics: safeDiagnostics };
    return { kind: "complete", bytes: concatChunks(chunks, totalBytes), diagnostics: safeDiagnostics };
  }

  transformEventStreamToSSE(response, model, options = {}) {
    const responseId = `chatcmpl-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);
    const capabilityModel = resolveKiroModel(model).upstream;
    const contextWindow = getCapabilitiesForModel("kiro", capabilityModel).contextWindow || 200000;
    const maxRawBytes = options.maxRawBytes || EVENTSTREAM_MAX_MESSAGE_BYTES;
    const eventCounts = {};
    const state = {
      buffer: new Uint8Array(0),
      chunkIndex: 0,
      toolCounter: 0,
      tools: new Map(),
      bufferedToolBytes: 0,
      hasText: false,
      hasReasoning: false,
      hasCode: false,
      hasToolCalls: false,
      sawToolUse: false,
      explicitStop: false,
      stopReason: null,
      terminalProvenance: null,
      transportState: "consuming_response",
      totalContentLength: 0,
      contextUsagePercentage: 0,
      hasContextUsage: false,
      hasMetering: false,
      usage: null,
      thinkTag: {},
      skipThinkingNewline: false,
      toolValidationError: null,
      validatedFrames: 0,
      finished: false
    };

    const diagnostics = (overrides = {}) => ({
      terminal_provenance: state.terminalProvenance || "clean_eventstream_eof",
      transport_state: state.transportState,
      stop_reason: state.stopReason,
      stop_disposition: stopDisposition(state.stopReason, state.hasToolCalls),
      response_state: state.hasToolCalls
        ? "valid_tool"
        : state.hasText || state.hasReasoning || state.hasCode
          ? "text_reasoning"
          : state.explicitStop
            ? "explicit_stop"
            : "no_semantic_output",
      event_counts: { ...eventCounts },
      incomplete_frame_bytes: state.buffer.byteLength,
      ...overrides
    });
    const sseChunk = (delta, finishReason = null, usage) => encoder.encode(`data: ${JSON.stringify({
      id: responseId,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...(usage ? { usage } : {})
    })}\n\n`);
    const emitDelta = (controller, delta) => {
      if (state.chunkIndex === 0) delta = { role: "assistant", ...delta };
      state.chunkIndex++;
      controller.enqueue(sseChunk(delta));
    };
    const stripThinking = (text) => {
      if (state.skipThinkingNewline && text) {
        text = text.replace(/^\n/u, "");
        state.skipThinkingNewline = false;
      }
      const source = (state.thinkTag.carry || "") + text;
      if (source) state.skipThinkingNewline = /<\/(?:thinking|think)>$/iu.test(source);
      const split = splitThinkTaggedText(
        source.replace(/(<\/(?:thinking|think)>)\n/giu, "$1"),
        { ...state.thinkTag, carry: "" }
      );
      state.thinkTag = split.state;
      return split.parts.filter(part => part.kind === "content").map(part => part.text).join("");
    };
    const fail = (controller, provenance, code, message, extra = {}) => {
      state.finished = true;
      state.terminalProvenance = provenance;
      state.transportState = extra.transport_state || "corrupt_frame";
      const detail = diagnostics({
        stop_disposition: extra.stop_disposition || "terminal_incomplete",
        ...extra
      });
      options.onTerminalState?.(detail);
      controller.enqueue(encodeSSEError(code, message, detail));
    };
    const assertToolBufferBound = () => {
      if (state.bufferedToolBytes <= (options.maxToolBytes || KIRO_REPAIR_BUFFER_MAX_BYTES / 2)) return;
      const error = new Error("Kiro buffered tool input exceeded the integrity memory bound");
      error.code = "KIRO_BUFFER_EXCEEDED";
      throw error;
    };
    const appendToolInput = (tool, input) => {
      if (input === undefined) return;
      if (typeof input === "string") {
        if (tool.inputKind && tool.inputKind !== "string") throw new Error("Kiro tool input changed fragment type");
        tool.inputKind = "string";
        tool.inputChunks ||= [];
        tool.inputChunks.push(input);
        state.bufferedToolBytes += encoder.encode(input).byteLength;
      } else if (input && typeof input === "object" && !Array.isArray(input)) {
        if (tool.inputKind && tool.inputKind !== "object") throw new Error("Kiro tool input changed fragment type");
        tool.inputKind = "object";
        state.bufferedToolBytes -= tool.inputBytes || 0;
        tool.inputObject = input;
        tool.inputBytes = encoder.encode(JSON.stringify(input)).byteLength;
        state.bufferedToolBytes += tool.inputBytes;
      } else {
        throw new Error("Kiro tool input must be a JSON object");
      }
      assertToolBufferBound();
    };
    const parsedToolInput = (tool) => {
      if (!tool.inputKind) throw new Error("Kiro tool call is missing input");
      if (tool.inputKind === "object") return tool.inputObject;
      try {
        const input = JSON.parse(tool.inputChunks.join(""));
        if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("not an object");
        return input;
      } catch (error) {
        throw new Error(`Kiro tool input must be valid object JSON (${error.message})`);
      }
    };
    const emitTools = (controller) => {
      for (const tool of state.tools.values()) {
        // Validate per tool, not per turn: one unusable fragment used to throw out
        // of emitTools and take every other complete tool call in the same turn
        // with it, which the client saw as a turn that answered nothing.
        let input;
        try {
          input = parsedToolInput(tool);
          if (tool.name === "tool_call") {
            if (typeof input.name !== "string" || !input.name.trim()) {
              throw new Error("Invalid Kiro tool_call payload: missing nested MCP tool name");
            }
            if (!Object.prototype.hasOwnProperty.call(input, "arguments")) {
              throw new Error("Invalid Kiro tool_call payload: missing nested MCP tool arguments");
            }
          }
        } catch (error) {
          state.droppedTools = (state.droppedTools || 0) + 1;
          state.toolValidationError ||= error.message;
          console.error(`[Kiro] dropping unusable tool call ${tool.id} (${tool.name}): ${error.message}`);
          continue;
        }
        const index = state.toolCounter++;
        emitDelta(controller, {
          tool_calls: [{
            index,
            id: tool.id,
            type: "function",
            function: { name: tool.name, arguments: "" }
          }]
        });
        const serializedInput = JSON.stringify(input);
        emitDelta(controller, {
          tool_calls: [{ index, function: { arguments: serializedInput } }]
        });
        // Tool arguments are billed output like any other completion bytes. They
        // were never added to totalContentLength, so the /4 estimator in finish()
        // reported OUT 0 -- or the Math.max floor of 1 -- for every turn whose
        // entire answer was a tool call.
        state.totalContentLength += tool.name.length + serializedInput.length;
        state.hasToolCalls = true;
      }
      state.tools.clear();
      state.bufferedToolBytes = 0;
      // A declared tool turn that emitted no usable call is only fatal when the
      // turn produced nothing else. Throwing unconditionally here escaped
      // emitTools() with provenance "invalid_tool_call", which the integrity gate
      // re-derived into a repair retry -- discarding text the client had already
      // been promised.
      if (state.stopReason === "tool_use" && !state.hasToolCalls &&
          !state.hasText && !state.hasReasoning && !state.hasCode) {
        throw new Error("Kiro tool_use stop reason did not include a complete tool call");
      }
    };
    const processEvent = (event, controller) => {
      const messageType = event.headers[":message-type"];
      if (messageType === "error" || messageType === "exception") {
        fail(
          controller,
          "upstream_eventstream_error",
          "kiro_upstream_eventstream_error",
          event.payload?.message || `Kiro upstream sent an EventStream ${messageType}`,
          { transport_state: "upstream_error" }
        );
        return false;
      }

      const eventType = event.headers[":event-type"] || "";
      const eventCountKey = KIRO_EVENT_TYPES.has(eventType) ? eventType : "other";
      eventCounts[eventCountKey] = (eventCounts[eventCountKey] || 0) + 1;
      if (eventType === "assistantResponseEvent" && typeof event.payload?.content === "string") {
        const content = stripThinking(event.payload.content);
        if (content || !state.hasReasoning) {
          state.hasText ||= content.length > 0;
          state.totalContentLength += content.length;
          emitDelta(controller, { content });
        }
      } else if (eventType === "reasoningContentEvent") {
        const value = event.payload?.reasoningContentEvent || event.payload || {};
        const content = typeof value === "string" ? value : value.text || value.content || "";
        if (content) {
          state.hasReasoning = true;
          state.totalContentLength += content.length;
          emitDelta(controller, { reasoning_content: content });
        }
      } else if (eventType === "codeEvent" && typeof event.payload?.content === "string") {
        state.hasCode = true;
        state.totalContentLength += event.payload.content.length;
        emitDelta(controller, { content: event.payload.content });
      } else if (eventType === "toolUseEvent") {
        state.sawToolUse = true;
        const values = Array.isArray(event.payload) ? event.payload : [event.payload];
        if (!values[0]) throw new Error("Kiro toolUseEvent is empty");
        for (const value of values) {
          const name = typeof value?.name === "string" ? value.name.trim() : "";
          if (!name) throw new Error("Kiro toolUseEvent is missing a tool name");
          let id;
          if (value.toolUseId == null) {
            id = `call_${created}_${state.tools.size + 1}`;
          } else if (typeof value.toolUseId !== "string" || !value.toolUseId.trim()) {
            throw new Error("Kiro toolUseEvent has an invalid toolUseId");
          } else {
            id = value.toolUseId;
          }
          let tool = state.tools.get(id);
          if (!tool) {
            tool = { id, name };
            state.tools.set(id, tool);
            state.bufferedToolBytes += encoder.encode(id).byteLength + encoder.encode(name).byteLength + 32;
            assertToolBufferBound();
          } else if (tool.name !== name) {
            throw new Error("Kiro tool name changed between fragments");
          }
          appendToolInput(tool, value.input);
        }
      } else if (eventType === "messageStopEvent") {
        state.explicitStop = true;
        const reason = normalizeStopReason(
          event.payload?.stopReason ?? event.payload?.stop_reason
        ) || (state.sawToolUse ? "tool_use" : "end_turn");
        const merged = mergeStopReason(state.stopReason, reason);
        if (merged !== state.stopReason) state.terminalProvenance = "message_stop_event";
        state.stopReason = merged;
      } else if (eventType === "metadataEvent" || eventType === "MetadataEvent") {
        const metadata = event.payload?.metadataEvent || event.payload?.metadata || event.payload;
        const reason = normalizeStopReason(metadata?.stopReason ?? metadata?.stop_reason);
        if (reason) {
          state.explicitStop = true;
          const merged = mergeStopReason(state.stopReason, reason);
          if (merged !== state.stopReason) state.terminalProvenance = "metadata_stop_reason";
          state.stopReason = merged;
        }
      } else if (eventType === "contextUsageEvent") {
        const percentage = Number(event.payload?.contextUsagePercentage);
        if (Number.isFinite(percentage)) {
          state.contextUsagePercentage = percentage;
          state.hasContextUsage = true;
        }
      } else if (eventType === "meteringEvent") {
        state.hasMetering = true;
        const metering = event.payload?.meteringEvent || event.payload || {};
        const credits = Number(metering.usage);
        if (Number.isFinite(credits)) {
          state.usage = {
            ...(state.usage || {}),
            kiro_credits: credits,
            kiro_credit_unit: typeof metering.unit === "string" ? metering.unit : "credit"
          };
        }
      } else if (eventType === "metricsEvent") {
        const metrics = event.payload?.metricsEvent || event.payload || {};
        const prompt = Number(metrics.inputTokens) || 0;
        const completion = Number(metrics.outputTokens) || 0;
        if (prompt || completion) {
          state.usage = {
            ...(state.usage || {}),
            prompt_tokens: prompt,
            completion_tokens: completion,
            total_tokens: prompt + completion
          };
          const cacheRead = Number(metrics.cacheReadInputTokens || metrics.cache_read_input_tokens) || 0;
          const cacheCreate = Number(metrics.cacheCreationInputTokens || metrics.cache_creation_input_tokens) || 0;
          if (cacheRead) state.usage.cache_read_input_tokens = cacheRead;
          if (cacheCreate) state.usage.cache_creation_input_tokens = cacheCreate;
        }
      }
      return true;
    };
    const processBytes = (chunk, controller) => {
      const combinedLength = state.buffer.byteLength + chunk.byteLength;
      if (combinedLength > maxRawBytes) {
        fail(
          controller,
          "corrupt_eventstream_frame",
          "kiro_missing_terminal",
          "Kiro EventStream buffered bytes exceed the protocol bound"
        );
        return false;
      }
      if (state.buffer.byteLength === 0) {
        state.buffer = chunk;
      } else {
        const joined = new Uint8Array(combinedLength);
        joined.set(state.buffer);
        joined.set(chunk, state.buffer.byteLength);
        state.buffer = joined;
      }

      while (state.buffer.byteLength >= 12) {
        const view = new DataView(state.buffer.buffer, state.buffer.byteOffset);
        if (view.getUint32(8, false) !== crc32(state.buffer.subarray(0, 8))) {
          fail(controller, "corrupt_eventstream_frame", "kiro_missing_terminal", "Kiro EventStream prelude CRC mismatch");
          return false;
        }
        const totalLength = view.getUint32(0, false);
        const headersLength = view.getUint32(4, false);
        if (totalLength > maxRawBytes) {
          fail(controller, "corrupt_eventstream_frame", "kiro_missing_terminal", "Kiro EventStream buffered bytes exceed the protocol bound");
          return false;
        }
        if (totalLength < 16 || totalLength > EVENTSTREAM_MAX_MESSAGE_BYTES ||
            headersLength > EVENTSTREAM_MAX_HEADERS_BYTES || headersLength > totalLength - 16) {
          fail(controller, "corrupt_eventstream_frame", "kiro_missing_terminal", "Kiro EventStream frame bounds are invalid");
          return false;
        }
        if (state.buffer.byteLength < totalLength) break;
        const frame = state.buffer.slice(0, totalLength);
        state.buffer = state.buffer.slice(totalLength);
        let event;
        try {
          event = parseEventFrame(frame);
        } catch (error) {
          fail(controller, "corrupt_eventstream_frame", "kiro_missing_terminal", error.message);
          return false;
        }
        state.transportState = "valid_complete_frame";
        state.validatedFrames++;
        try {
          if (!processEvent(event, controller)) return false;
        } catch (error) {
          const bufferExceeded = error.code === "KIRO_BUFFER_EXCEEDED";
          if (!bufferExceeded) {
            // Keep whatever is already buffered: the rejected fragment belongs to
            // one tool, and clearing the map dropped the complete calls too.
            state.toolValidationError ||= error.message;
            console.error(`[Kiro] tool fragment rejected, keeping ${state.tools.size} buffered tool(s): ${error.message}`);
            continue;
          }
          fail(
            controller,
            "integrity_buffer_exceeded",
            "kiro_integrity_buffer_exceeded",
            error.message,
            {
              transport_state: state.transportState,
              stop_disposition: "terminal_incomplete"
            }
          );
          return false;
        }
      }
      return true;
    };
    const finish = (controller) => {
      if (state.finished) return;
      if (state.buffer.byteLength) {
        fail(
          controller,
          "incomplete_eventstream_frame",
          "kiro_missing_terminal",
          "Kiro EventStream ended with a truncated frame",
          { transport_state: "incomplete_frame" }
        );
        return;
      }
      state.transportState = "clean_eof";
      const pending = flushThinkTaggedState(state.thinkTag);
      state.thinkTag = pending.state;
      for (const part of pending.parts) {
        if (part.kind !== "content") continue;
        state.hasText = true;
        state.totalContentLength += part.text.length;
        emitDelta(controller, { content: part.text });
      }
      const declaredDisposition = stopDisposition(state.stopReason, state.sawToolUse);
      // model_context_window_exceeded / max_tokens map to terminal_incomplete. When
      // they arrive after the model already streamed content, fail() threw away a
      // complete-enough answer; a truncated turn is what finish_reason "length" is
      // for. chunkIndex > 0 means at least one delta already reached the client.
      const declaredTruncatedAfterOutput = declaredDisposition === "terminal_incomplete" &&
        KIRO_TRUNCATION_STOP_REASONS.has(state.stopReason) && state.chunkIndex > 0;
      if (declaredTruncatedAfterOutput) {
        console.error(`[Kiro] truncated after ${state.chunkIndex} chunk(s) (stop_reason=${state.stopReason}); keeping output`);
      }
      if (!declaredTruncatedAfterOutput && ["retryable_protocol_failure", "terminal_incomplete", "terminal_refusal", "unknown_failure"].includes(declaredDisposition)) {
        const code = declaredDisposition === "retryable_protocol_failure"
          ? "kiro_retryable_protocol_failure"
          : declaredDisposition === "terminal_refusal"
            ? "kiro_terminal_refusal"
            : declaredDisposition === "terminal_incomplete"
              ? "kiro_terminal_incomplete"
              : "kiro_unknown_stop_reason";
        fail(
          controller,
          state.terminalProvenance || "metadata_stop_reason",
          code,
          `Kiro ended with non-success stop reason: ${state.stopReason}`,
          { transport_state: state.transportState, stop_disposition: declaredDisposition }
        );
        return;
      }
      try {
        emitTools(controller);
      } catch (error) {
        fail(
          controller,
          "invalid_tool_call",
          "invalid_kiro_tool_call",
          error.message,
          { transport_state: state.transportState, stop_disposition: "retryable_protocol_failure" }
        );
        return;
      }
      // Fail only when the turn has nothing usable left. emitTools() validates
      // per tool and drops just the unusable ones, so this has to run AFTER it:
      // before, the rejected tool was still buffered and tools.size was never 0.
      // A turn that also produced text keeps that text -- the dropped call is
      // logged, not fatal.
      if (state.toolValidationError && !state.hasToolCalls &&
          !state.hasText && !state.hasReasoning && !state.hasCode) {
        fail(
          controller,
          "invalid_tool_call",
          "invalid_kiro_tool_call",
          state.toolValidationError,
          { transport_state: state.transportState, stop_disposition: "retryable_protocol_failure" }
        );
        return;
      }

      const hasOutput = state.hasText || state.hasReasoning || state.hasCode || state.hasToolCalls;
      if (!hasOutput && !state.explicitStop) {
        fail(
          controller,
          "empty_response_eof",
          "kiro_missing_terminal",
          "Kiro EventStream ended without model output",
          { transport_state: state.transportState }
        );
        return;
      }

      const disposition = stopDisposition(state.stopReason, state.hasToolCalls);
      // Same reasoning as declaredTruncatedAfterOutput above.
      const truncatedAfterOutput = disposition === "terminal_incomplete" &&
        KIRO_TRUNCATION_STOP_REASONS.has(state.stopReason) && state.chunkIndex > 0;
      if (truncatedAfterOutput) {
        console.error(`[Kiro] truncated after ${state.chunkIndex} chunk(s) (stop_reason=${state.stopReason}); closing as length`);
      }
      if (!truncatedAfterOutput && ["retryable_protocol_failure", "terminal_incomplete", "terminal_refusal", "unknown_failure"].includes(disposition)) {
        const code = disposition === "retryable_protocol_failure"
          ? "kiro_retryable_protocol_failure"
          : disposition === "terminal_refusal"
            ? "kiro_terminal_refusal"
            : disposition === "terminal_incomplete"
              ? "kiro_terminal_incomplete"
              : "kiro_unknown_stop_reason";
        fail(
          controller,
          state.terminalProvenance || "metadata_stop_reason",
          code,
          `Kiro ended with non-success stop reason: ${state.stopReason}`,
          { transport_state: state.transportState, stop_disposition: disposition }
        );
        return;
      }

      // Kiro reports token counts only in `metricsEvent`, which it does not
      // always send. Estimate whenever the turn produced no token counts at
      // all: without this a real, billed turn recorded 0 tokens and was then
      // dropped from /dashboard/usage entirely (see saveUsageStats).
      if (!state.usage?.total_tokens) {
        const completion = state.totalContentLength
          ? Math.max(1, Math.floor(state.totalContentLength / 4))
          : 0;
        // contextUsageEvent carries a percentage of the window; without it fall
        // back to the request body, the same estimator other providers use.
        const prompt = state.hasContextUsage
          ? Math.floor(state.contextUsagePercentage * contextWindow / 100)
          : estimateInputTokens(options.body);
        if (prompt || completion) {
          state.usage = {
            ...(state.usage || {}),
            prompt_tokens: prompt,
            completion_tokens: completion,
            total_tokens: prompt + completion,
            estimated: true,
          };
        }
      }
      const finishReason = truncatedAfterOutput
        ? "length"
        : state.hasToolCalls
          ? "tool_calls"
          : disposition === "length"
            ? "length"
            : "stop";
      controller.enqueue(sseChunk({}, finishReason, state.usage));
      controller.enqueue(encoder.encode(SSE_DONE));
      state.finished = true;
      options.onTerminalState?.(diagnostics({
        terminal_provenance: state.terminalProvenance || "clean_eventstream_eof",
        transport_state: state.transportState,
        // Report what this exit actually did, not the raw disposition. The
        // integrity gate re-derives its verdict from stop_disposition, so
        // reporting "terminal_incomplete" for a turn we deliberately kept made
        // it discard the very bytes we just released to the client.
        stop_disposition: truncatedAfterOutput ? "length" : disposition
      }));
    };

    if (!response.body) {
      const detail = diagnostics({
        terminal_provenance: "missing_response_body",
        transport_state: "missing_body",
        stop_disposition: "terminal_incomplete"
      });
      options.onTerminalState?.(detail);
      return new Response(encodeSSEError(
        "kiro_missing_terminal",
        "Kiro response did not include an EventStream body",
        detail
      ), { status: response.status, headers: { ...SSE_HEADERS } });
    }

    const reader = response.body.getReader();
    const stream = new ReadableStream({
      start: async (controller) => {
        try {
          while (!state.finished) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunksBefore = state.chunkIndex;
            const framesBefore = state.validatedFrames;
            for (let offset = 0; offset < value.byteLength && !state.finished;) {
              const size = Math.min(value.byteLength - offset, Math.max(1, maxRawBytes - state.buffer.byteLength));
              if (!processBytes(value.subarray(offset, offset + size), controller)) break;
              offset += size;
            }
            if (state.finished) {
              await reader.cancel("invalid Kiro EventStream").catch(() => {});
              break;
            }
            if (state.validatedFrames > framesBefore && state.chunkIndex === chunksBefore) {
              controller.enqueue(encoder.encode(": kiro-upstream\n\n"));
            }
          }
          finish(controller);
          controller.close();
        } catch (error) {
          if (!state.finished) {
            fail(
              controller,
              "upstream_read_error",
              "kiro_missing_terminal",
              error.message || "Kiro EventStream read failed",
              { transport_state: "upstream_error" }
            );
          }
          controller.close();
        }
      },
      cancel(reason) {
        return reader.cancel(reason);
      }
    });
    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: { ...SSE_HEADERS }
    });
  }

  async refreshCredentials(credentials, log, proxyOptions = null) {
    if (!credentials.refreshToken) return null;

    try {
      // Use centralized refreshKiroToken function (handles both AWS SSO OIDC and Social Auth)
      const result = await refreshKiroToken(
        credentials.refreshToken,
        credentials.providerSpecificData,
        log,
        proxyOptions
      );

      return result;
    } catch (error) {
      log?.error?.("TOKEN", `Kiro refresh error: ${error.message}`);
      return null;
    }
  }
}

export default KiroExecutor;
