import { ERROR_RULES, BACKOFF_CONFIG, TRANSIENT_COOLDOWN_MS } from "../config/errorConfig.js";

/**
 * Patterns that indicate the Kimchi provider has exhausted its credits.
 * Specific enough to avoid matching transient errors like "exhausted all retries".
 */
const KIMCHI_QUOTA_EXHAUSTED_PATTERNS = [
  /credits?.{0,20}exhausted/i,
  /quota.{0,20}exhausted/i,
  /no remaining credits/i,
  /insufficient[ _-]?credits/i,
  /payment.{0,10}required/i,
  /has exhausted its credits/i,
];

/**
 * Detect whether an error body / message indicates Kimchi quota exhaustion.
 * @param {string} provider - provider id (e.g. "kimchi")
 * @param {string|object} errorText - raw error body or message
 * @returns {boolean}
 */
export function isKimchiQuotaExhausted(provider, errorText) {
  if (!errorText || provider !== "kimchi") return false;
  const text = typeof errorText === "string"
    ? errorText
    : (() => { try { return JSON.stringify(errorText); } catch { return String(errorText); } })();
  return KIMCHI_QUOTA_EXHAUSTED_PATTERNS.some(p => p.test(text));
}

function errorTextToLower(errorText) {
  if (!errorText) return "";
  const text = typeof errorText === "string"
    ? errorText
    : (() => { try { return JSON.stringify(errorText); } catch { return String(errorText); } })();
  return text.toLowerCase();
}

function isGrokCliProvider(provider) {
  const pid = String(provider || "").toLowerCase();
  return pid === "grok-cli" || pid === "gcli";
}

/**
 * Grok CLI: xAI denies chat (bot-flag / free gate / permission-denied).
 * @param {string} provider
 * @param {number} status
 * @param {string|object} errorText
 */
export function isGrokCliChatPermissionDenied(provider, status, errorText) {
  if (!isGrokCliProvider(provider)) return false;
  if (Number(status) !== 403) return false;
  const lower = errorTextToLower(errorText);
  return (
    lower.includes("permission-denied") ||
    lower.includes("access to the chat endpoint is denied")
  );
}

/**
 * Grok CLI free promo / token pool exhausted (or paid spending limit).
 * Prefer disable over delete so the row remains for audit/reauth.
 */
export function parseGrokCliFreeUsageTokens(errorText) {
  const lower = errorTextToLower(errorText);
  const match = lower.match(/tokens\s*\(actual\/limit\)\s*:\s*([\d,]+)\s*\/\s*([\d,]+)/i);
  if (!match) return { actual: null, limit: null };
  const actual = Number(match[1].replace(/,/g, ""));
  const limit = Number(match[2].replace(/,/g, ""));
  return {
    actual: Number.isFinite(actual) ? actual : null,
    limit: Number.isFinite(limit) && limit > 0 ? limit : null,
  };
}

export function isGrokCliAuthoritativeFreeUsageExhausted(provider, status, errorText) {
  if (!isGrokCliProvider(provider)) return false;
  const code = Number(status);
  const lower = errorTextToLower(errorText);
  // This response contains account-specific rolling-pool evidence. It is safe
  // to remove only this connection from rotation immediately.
  return (
    code === 429 &&
    (lower.includes("subscription:free-usage-exhausted") ||
      lower.includes("free-usage-exhausted") ||
      lower.includes("tokens (actual/limit)"))
  );
}

export function isGrokCliFreeOrCreditExhausted(provider, status, errorText) {
  if (!isGrokCliProvider(provider)) return false;
  const code = Number(status);
  const lower = errorTextToLower(errorText);
  if (
    lower.includes("free-usage-exhausted") ||
    lower.includes("free usage exhausted") ||
    lower.includes("tokens (actual/limit)") ||
    lower.includes("personal-team-blocked:spending-limit") ||
    lower.includes("spending-limit") ||
    lower.includes("spending limit")
  ) {
    return true;
  }
  // 402 from Build often means spending limit / no remaining credits
  if (code === 402) return true;
  return false;
}

/**
 * Payload to deactivate a grok-cli connection that hit free/credit exhaustion.
 * isActive=false only — never auto-delete the connection row.
 */
export function buildGrokCliQuotaExhaustedUpdate(now = new Date()) {
  return {
    isActive: false,
    testStatus: "quota_exhausted",
    lastErrorType: "quota_exhausted",
    errorCode: 402,
    lastError: "Grok free/credit quota exhausted",
    lastErrorAt: now.toISOString(),
    quotaExhaustedAt: now.toISOString(),
  };
}

/**
 * Payload to deactivate a grok-cli connection on 403 chat permission-denied.
 * isActive=false only — never auto-delete (row stays for reauth / audit).
 */
export function buildGrokCliPermissionDeniedUpdate(now = new Date()) {
  return {
    isActive: false,
    testStatus: "permission_denied",
    lastErrorType: "permission_denied",
    errorCode: 403,
    lastError: "Grok chat permission-denied",
    lastErrorAt: now.toISOString(),
  };
}

/**
 * Token Harbor: rolling 7-day free allowance exhausted. The upstream 429 is
 * account-specific and authoritative — remove the connection from rotation
 * until the allowance resets (embedded in the error as "next rolling 7-day
 * period starts at <ISO>").
 */
const TOKENHARBOR_FREE_TIER_PATTERNS = [
  /free_tier_limit_reached/i,
  /this period's free allowance/i,
];

/**
 * Detect whether an error body / message indicates Token Harbor free-tier
 * allowance exhaustion (account-specific, safe to disable).
 * @param {string} provider - provider id (e.g. "tokenharbor")
 * @param {number} status - HTTP status
 * @param {string|object} errorText - raw error body or message
 * @returns {boolean}
 */
export function isTokenHarborFreeTierExhausted(provider, status, errorText) {
  if (!errorText || String(provider || "").toLowerCase() !== "tokenharbor") return false;
  if (Number(status) !== 429) return false;
  const lower = errorTextToLower(errorText);
  return TOKENHARBOR_FREE_TIER_PATTERNS.some(p => p.test(lower));
}

/**
 * Extract the rolling-period reset timestamp from the Token Harbor 429 body
 * ("Your next rolling 7-day period starts at 2026-08-30T14:17:40.804326+00:00").
 * @param {string|object} errorText - raw error body or message
 * @returns {string|null} ISO timestamp when the free allowance resets
 */
export function parseTokenHarborFreeTierResetsAt(errorText) {
  const lower = errorTextToLower(errorText);
  const match = lower.match(/next rolling 7-day period starts at\s*(\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:\d{2}))/);
  if (!match) return null;
  const t = new Date(match[1]);
  return Number.isFinite(t.getTime()) ? t.toISOString() : null;
}

/**
 * Token Harbor: account flagged by upstream ("We can't serve our models on
 * this account right now."). The account is unusable — remove it entirely
 * from the connection pool.
 */
const TOKENHARBOR_ACCOUNT_FLAGGED_PATTERNS = [
  /can'?t serve our models on this account/i,
  /cannot serve our models on this account/i,
];

/**
 * Detect whether a Token Harbor error indicates the account itself was
 * flagged/banned upstream (402). Such accounts never recover — delete them.
 * @param {string} provider - provider id (e.g. "tokenharbor")
 * @param {number} status - HTTP status
 * @param {string|object} errorText - raw error body or message
 * @returns {boolean}
 */
export function isTokenHarborAccountFlagged(provider, status, errorText) {
  if (!errorText || String(provider || "").toLowerCase() !== "tokenharbor") return false;
  if (Number(status) !== 402) return false;
  const lower = errorTextToLower(errorText);
  return TOKENHARBOR_ACCOUNT_FLAGGED_PATTERNS.some(p => p.test(lower));
}

/**
 * Payload to deactivate a tokenharbor connection that hit free-tier
 * exhaustion. isActive=false only — never auto-delete the connection row.
 */
export function buildTokenHarborFreeTierExhaustedUpdate(conn, status = 429, error = null, now = new Date()) {
  const resetsAt = parseTokenHarborFreeTierResetsAt(error);
  return {
    isActive: false,
    testStatus: "quota_exhausted",
    lastErrorType: "quota_exhausted",
    errorCode: Number(status) || 429,
    lastError: error ? String(error).slice(0, 240) : "Token Harbor free tier allowance exhausted",
    lastErrorAt: now.toISOString(),
    quotaExhaustedAt: now.toISOString(),
    providerSpecificData: {
      ...(conn?.providerSpecificData || {}),
      quotaExhausted: true,
      quotaExhaustedAt: now.toISOString(),
      quotaErrorCode: "free_tier_limit_reached",
      ...(resetsAt ? { freeTierResetsAt: resetsAt } : {}),
      lastQuotaCheckAt: now.toISOString(),
    },
  };
}

/**
 * Payload after a successful re-probe of a disabled grok-cli account
 * (free quota reset / 402–403 recovered).
 */
export function buildGrokCliReprobeEnabledUpdate(now = new Date()) {
  return {
    isActive: true,
    testStatus: "active",
    lastErrorType: null,
    errorCode: null,
    lastError: null,
    lastErrorAt: null,
  };
}

/**
 * Compute the next-month reset timestamp (00:00 UTC on the 1st of next month).
 * If today is already the 1st, returns today's 00:00 UTC.
 * @param {Date} [now=new Date()]
 * @returns {Date}
 */
export function getNextMonthReset(now = new Date()) {
  const d = new Date(now.getTime());
  if (d.getUTCDate() === 1) {
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0, 0));
  }
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0));
}

/**
 * Build update payload that deactivates a Kimchi account due to quota exhaustion.
 * @param {Date} [now]
 * @returns {{ isActive: boolean, rateLimitedUntil: string, testStatus: string, lastErrorType: string, errorCode: number, quotaExhaustedAt: string, quotaResetsAt: string }}
 */
export function buildKimchiQuotaExhaustedUpdate(now = new Date()) {
  const reset = getNextMonthReset(now);
  return {
    isActive: false,
    rateLimitedUntil: reset.toISOString(),
    testStatus: "quota_exhausted",
    lastErrorType: "quota_exhausted",
    errorCode: 402,
    quotaExhaustedAt: now.toISOString(),
    quotaResetsAt: reset.toISOString(),
  };
}

/**
 * Build update payload to reactivate a quota-exhausted Kimchi account whose
 * rateLimitedUntil has passed.
 * @returns {{ isActive: boolean, rateLimitedUntil: null, testStatus: string, quotaExhaustedAt: null, quotaResetsAt: null }}
 */
export function buildKimchiQuotaReactivatedUpdate() {
  return {
    isActive: true,
    rateLimitedUntil: null,
    testStatus: "active",
    quotaExhaustedAt: null,
    quotaResetsAt: null,
  };
}

/**
 * Calculate exponential backoff cooldown for rate limits (429)
 * Level 1: 1s, Level 2: 2s, Level 3: 4s... → max 4 min
 * @param {number} backoffLevel - Current backoff level
 * @returns {number} Cooldown in milliseconds
 */
export function getQuotaCooldown(backoffLevel = 0) {
  const level = Math.max(0, backoffLevel - 1);
  const cooldown = BACKOFF_CONFIG.base * Math.pow(2, level);
  return Math.min(cooldown, BACKOFF_CONFIG.max);
}

/**
 * Whether a text rule matches the lowercased error body.
 * @param {{ text?: string, requireAll?: string[] }} rule
 * @param {string} lowerError
 */
function textRuleMatches(rule, lowerError) {
  if (!rule.text || !lowerError || !lowerError.includes(rule.text)) return false;
  // Optional extra substrings that must all be present (narrows broad primary text)
  if (Array.isArray(rule.requireAll) && rule.requireAll.length > 0) {
    return rule.requireAll.every((part) => lowerError.includes(String(part).toLowerCase()));
  }
  return true;
}

/**
 * Resolve a matched ERROR_RULES entry into fallback/cooldown result.
 * @param {object} rule
 * @param {number} backoffLevel
 */
function resolveRuleResult(rule, backoffLevel = 0) {
  // Client/request faults (context overflow, bad payload): fail closed to the
  // client once — rotating accounts would only re-send the same oversized body.
  if (rule.shouldFallback === false) {
    return { shouldFallback: false, cooldownMs: 0, requestScoped: true };
  }
  if (rule.backoff) {
    const newLevel = Math.min(backoffLevel + 1, BACKOFF_CONFIG.maxLevel);
    return { shouldFallback: true, cooldownMs: getQuotaCooldown(newLevel), newBackoffLevel: newLevel };
  }
  return {
    shouldFallback: true,
    cooldownMs: rule.cooldownMs ?? TRANSIENT_COOLDOWN_MS,
    ...(rule.modelScoped && { modelScoped: true }),
  };
}

/**
 * Check if error should trigger account fallback (switch to next account)
 * Config-driven: matches ERROR_RULES top-to-bottom (text rules first, then status)
 * @param {number} status - HTTP status code
 * @param {string} errorText - Error message text
 * @param {number} backoffLevel - Current backoff level for exponential backoff
 * @returns {{ shouldFallback: boolean, cooldownMs: number, newBackoffLevel?: number, requestScoped?: boolean, modelScoped?: boolean }}
 *
 * `shouldFallback` answers "is the CREDENTIAL at fault?" (account rotation).
 * `requestScoped` answers "is the REQUEST itself what this member rejected?"
 * (combo rotation). They are different questions: a context overflow or a
 * validation 400 means the credential is healthy but this member cannot serve
 * this request, so combo rotation must still try the next member.
 */
export function checkFallbackError(status, errorText, backoffLevel = 0, provider = null) {
  const lowerError = errorText
    ? (typeof errorText === "string" ? errorText : JSON.stringify(errorText)).toLowerCase()
    : "";

  for (const rule of ERROR_RULES) {
    if (rule.provider && rule.provider !== provider) continue;
    // Text-based rule: match substring in error message
    if (rule.text && textRuleMatches(rule, lowerError)) {
      return resolveRuleResult(rule, backoffLevel);
    }

    // Status-based rule: match HTTP status code
    if (rule.status && rule.status === status) {
      return resolveRuleResult(rule, backoffLevel);
    }
  }

  // Request-scoped client errors that matched no rule above: a 400 caused by the
  // request itself (context overflow, malformed body, unsupported parameter) says
  // nothing about the credential, so cooling the account down only removes a
  // healthy connection from rotation. With a single connection it is worse: every
  // later request in the window fails with a copy of this very error
  // ("all 1 accounts locked for <model> | lastError=[400]: ..."), which hides the
  // real cause from the caller and makes unrelated sessions look like they hit the
  // same limit. Hand the upstream error back for this request instead.
  // Account-scoped statuses keep their rules above (401/402/403/404/429), and the
  // text rules still win for rate-limit / quota / capacity wording.
  if (status >= 400 && status < 500 && status !== 401 && status !== 402 && status !== 403 && status !== 429) {
    return { shouldFallback: false, cooldownMs: 0, requestScoped: true };
  }

  // Default: transient cooldown for any unmatched error
  return { shouldFallback: true, cooldownMs: TRANSIENT_COOLDOWN_MS };
}

/**
 * True when upstream rejected the request for prompt/context size (not an account fault).
 * Used by handlers that want an explicit log without re-parsing ERROR_RULES.
 */
export function isContextLengthError(status, errorText) {
  const code = Number(status);
  if (code && code !== 400 && code !== 413) return false;
  const lower = errorText
    ? (typeof errorText === "string" ? errorText : JSON.stringify(errorText)).toLowerCase()
    : "";
  if (!lower) return false;
  return (
    lower.includes("maximum prompt length") ||
    lower.includes("prompt length is") ||
    lower.includes("context_length_exceeded") ||
    lower.includes("context length exceeded") ||
    lower.includes("maximum context length") ||
    lower.includes("prompt is too long") ||
    (lower.includes("request contains") && lower.includes("tokens") && lower.includes("maximum"))
  );
}

/**
 * Check if account is currently unavailable (cooldown not expired)
 */
export function isAccountUnavailable(unavailableUntil) {
  if (!unavailableUntil) return false;
  return new Date(unavailableUntil).getTime() > Date.now();
}

/**
 * Calculate unavailable until timestamp
 */
export function getUnavailableUntil(cooldownMs) {
  return new Date(Date.now() + cooldownMs).toISOString();
}

/**
 * Get the earliest rateLimitedUntil from a list of accounts
 * @param {Array} accounts - Array of account objects with rateLimitedUntil
 * @returns {string|null} Earliest rateLimitedUntil ISO string, or null
 */
export function getEarliestRateLimitedUntil(accounts) {
  let earliest = null;
  const now = Date.now();
  for (const acc of accounts) {
    if (!acc.rateLimitedUntil) continue;
    const until = new Date(acc.rateLimitedUntil).getTime();
    if (until <= now) continue;
    if (!earliest || until < earliest) earliest = until;
  }
  if (!earliest) return null;
  return new Date(earliest).toISOString();
}

/**
 * Format rateLimitedUntil to human-readable "reset after Xm Ys"
 * @param {string} rateLimitedUntil - ISO timestamp
 * @returns {string} e.g. "reset after 2m 30s"
 */
export function formatRetryAfter(rateLimitedUntil) {
  if (!rateLimitedUntil) return "";
  const diffMs = new Date(rateLimitedUntil).getTime() - Date.now();
  if (diffMs <= 0) return "reset after 0s";
  const totalSec = Math.ceil(diffMs / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const parts = [];
  if (h > 0) parts.push(`${h}h`);
  if (m > 0) parts.push(`${m}m`);
  if (s > 0 || parts.length === 0) parts.push(`${s}s`);
  return `reset after ${parts.join(" ")}`;
}

/** Prefix for model lock flat fields on connection record */
export const MODEL_LOCK_PREFIX = "modelLock_";

/** Special key used when no model is known (account-level lock) */
export const MODEL_LOCK_ALL = `${MODEL_LOCK_PREFIX}__all`;

/** Build the flat field key for a model lock */
export function getModelLockKey(model) {
  return model ? `${MODEL_LOCK_PREFIX}${model}` : MODEL_LOCK_ALL;
}

/**
 * Check if a model lock on a connection is still active.
 * Reads flat field `modelLock_${model}` (or `modelLock___all` when model=null).
 */
export function isModelLockActive(connection, model) {
  const key = getModelLockKey(model);
  const expiry = connection[key] || connection[MODEL_LOCK_ALL];
  if (!expiry) return false;
  return new Date(expiry).getTime() > Date.now();
}

/**
 * Is `model` permitted on this connection?
 *
 * This is the user's standing preference — "account A is for DeepSeek only" —
 * and is distinct from a model lock, which the router sets itself as a
 * temporary cooldown after an upstream error. Both must be satisfied to pick an
 * account.
 *
 * Allowlist semantics, and absent means unrestricted:
 *   - no `enabledModels` field at all  → every model allowed (default for a
 *     connection that has never been configured)
 *   - `enabledModels: []`              → also unrestricted, so that turning
 *     every toggle off cannot silently strand an account with no models
 *   - `enabledModels: [...]`           → only those ids
 *
 * Storing the ALLOWED set (rather than the blocked one) means a model added
 * upstream later is usable everywhere by default, instead of being silently
 * enabled on accounts the user never intended to grant it to.
 *
 * Callers that pass no model (a bare connectivity probe) are never filtered —
 * the restriction is about which model may run, not whether the account works.
 */
export function isModelAllowedOnConnection(connection, model) {
  if (!model) return true;
  const enabled = connection?.providerSpecificData?.enabledModels;
  if (!Array.isArray(enabled) || enabled.length === 0) return true;
  return enabled.includes(model);
}

/**
 * Get earliest active model lock expiry across all modelLock_* fields.
 * Used for UI cooldown display.
 */
export function getEarliestModelLockUntil(connection) {
  let earliest = null;
  const now = Date.now();
  for (const [key, val] of Object.entries(connection)) {
    if (!key.startsWith(MODEL_LOCK_PREFIX) || !val) continue;
    const t = new Date(val).getTime();
    if (t <= now) continue;
    if (!earliest || t < earliest) earliest = t;
  }
  return earliest ? new Date(earliest).toISOString() : null;
}

/**
 * Build update object to set a model lock on a connection.
 */
export function buildModelLockUpdate(model, cooldownMs) {
  const key = getModelLockKey(model);
  return { [key]: new Date(Date.now() + cooldownMs).toISOString() };
}

/**
 * Build update object to clear all model locks on a connection.
 */
export function buildClearModelLocksUpdate(connection) {
  const cleared = {};
  for (const key of Object.keys(connection)) {
    if (key.startsWith(MODEL_LOCK_PREFIX)) cleared[key] = null;
  }
  return cleared;
}

/**
 * Filter available accounts (not in cooldown)
 */
export function filterAvailableAccounts(accounts, excludeId = null) {
  const now = Date.now();
  return accounts.filter(acc => {
    if (excludeId && acc.id === excludeId) return false;
    if (acc.rateLimitedUntil) {
      const until = new Date(acc.rateLimitedUntil).getTime();
      if (until > now) return false;
    }
    return true;
  });
}

/**
 * Reset account state when request succeeds
 * Clears cooldown and resets backoff level to 0
 * @param {object} account - Account object
 * @returns {object} Updated account with reset state
 */
export function resetAccountState(account) {
  if (!account) return account;
  return {
    ...account,
    rateLimitedUntil: null,
    backoffLevel: 0,
    lastError: null,
    status: "active"
  };
}

/**
 * Apply error state to account
 * @param {object} account - Account object
 * @param {number} status - HTTP status code
 * @param {string} errorText - Error message
 * @returns {object} Updated account with error state
 */
export function applyErrorState(account, status, errorText) {
  if (!account) return account;

  const backoffLevel = account.backoffLevel || 0;
  const { cooldownMs, newBackoffLevel } = checkFallbackError(status, errorText, backoffLevel);

  return {
    ...account,
    rateLimitedUntil: cooldownMs > 0 ? getUnavailableUntil(cooldownMs) : null,
    backoffLevel: newBackoffLevel ?? backoffLevel,
    lastError: { status, message: errorText, timestamp: new Date().toISOString() },
    status: "error"
  };
}
