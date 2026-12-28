import {
  getProviderConnections,
  getProviderConnectionById,
  validateApiKey,
  updateProviderConnection,
  deleteProviderConnection,
  getSettings,
  getProxyPools,
} from "@/lib/localDb";
import { resolveConnectionProxyConfig, pickProxyPoolId } from "@/lib/network/connectionProxy";
import {
  formatRetryAfter,
  checkFallbackError,
  isModelLockActive,
  isModelAllowedOnConnection,
  buildModelLockUpdate,
  getEarliestModelLockUntil,
  MODEL_LOCK_PREFIX,
  MODEL_LOCK_ALL,
  isGrokCliChatPermissionDenied,
  isGrokCliAuthoritativeFreeUsageExhausted,
  isGrokCliFreeOrCreditExhausted,
  buildGrokCliPermissionDeniedUpdate,
  isTokenHarborFreeTierExhausted,
  buildTokenHarborFreeTierExhaustedUpdate,
  isTokenHarborAccountFlagged,
} from "open-sse/services/accountFallback.js";
import {
  buildGrokCliAuthoritativeQuotaExhaustedUpdate,
  buildGrokCliSuspectedQuotaUpdate,
  isGrokCliHardBlocked,
  recordGrokCli402,
} from "open-sse/services/grokCliSafety.js";
import { MAX_RATE_LIMIT_COOLDOWN_MS } from "open-sse/config/errorConfig.js";
import { getAzureDeploymentPool } from "open-sse/providers/azureDeployment.js";
import { resolveProviderId, FREE_PROVIDERS } from "@/shared/constants/providers.js";
import { getConnectionPendingRequests } from "@/lib/usageDb.js";
import { resolveAntigravityQuota } from "./antigravityQuota.js";
import { recoverCodexRateLimitLocks } from "./codexQuotaRecovery.js";
import { recoverClaudeRateLimitLocks, isClaudeUsageAvailable } from "./claudeQuotaRecovery.js";
import * as log from "../utils/logger.js";

// Providers whose usage endpoint can prove an upstream rate limit was reset early.
const RATE_LIMIT_RECOVERY = {
  codex: recoverCodexRateLimitLocks,
  claude: recoverClaudeRateLimitLocks,
};

// In-flight reservation tracker: prevents concurrent requests arriving in the
// same window from selecting the same connection before execution starts.
const activeInflightByConnection = new Map();

export function incrementConnectionInflight(connectionId) {
  if (!connectionId) return;
  activeInflightByConnection.set(connectionId, (activeInflightByConnection.get(connectionId) || 0) + 1);
}

export function decrementConnectionInflight(connectionId) {
  if (!connectionId) return;
  const current = activeInflightByConnection.get(connectionId) || 0;
  if (current <= 1) {
    activeInflightByConnection.delete(connectionId);
  } else {
    activeInflightByConnection.set(connectionId, current - 1);
  }
}

export function getConnectionLoad(connectionId) {
  if (!connectionId) return 0;
  const pending = typeof getConnectionPendingRequests === "function" ? getConnectionPendingRequests(connectionId) : 0;
  const reserved = activeInflightByConnection.get(connectionId) || 0;
  return pending + reserved;
}

// Mutex to prevent race conditions during account selection
let selectionMutex = Promise.resolve();

/** Higher score = prefer this grok-cli connection first.
 *  bot_flag / botFlagged is IGNORED — only real request failures matter. */
function scoreGrokCliConnection(conn) {
  const psd = conn?.providerSpecificData || {};
  let score = 0;
  // Do NOT penalize botFlagged — JWT flag is informational; use until chat 403 / quota error
  if (psd.reauthRequired === true) score -= 800;
  if (psd.quotaExhausted === true || conn?.testStatus === "quota_exhausted") score -= 900;
  if (conn?.testStatus === "suspected_quota") score -= 300;
  if (psd.freeProfile === true) score += 50;
  // More free remaining % is better (unknown → neutral)
  const rem = Number(psd.freeRemainingPct);
  if (Number.isFinite(rem)) score += Math.max(0, Math.min(100, rem));
  // Prefer less recently used (spread load)
  if (conn?.lastUsedAt) {
    const ageMin = (Date.now() - new Date(conn.lastUsedAt).getTime()) / 60000;
    if (Number.isFinite(ageMin)) score += Math.min(30, ageMin / 10);
  } else {
    score += 20;
  }
  // Lower priority number is better (fill-first style)
  score -= (conn?.priority || 0) * 0.01;
  return score;
}

const GITHUB_MONTHLY_USAGE_LIMIT = "you've reached your additional usage limit for your plan";

function githubMonthlyResetMs(status, errorText, provider) {
  if (resolveProviderId(provider) !== "github" || Number(status) !== 402) return null;
  if (!String(errorText || "").toLowerCase().includes(GITHUB_MONTHLY_USAGE_LIMIT)) return null;
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
}

/**
 * Get provider credentials from localDb
 * Filters out unavailable accounts and returns the selected account based on strategy
 * @param {string} provider - Provider name
 * @param {Set<string>|string|null} excludeConnectionIds - Connection ID(s) to exclude (for retry with next account)
 * @param {string|null} model - Model name for per-model rate limit filtering
 * @param {object} options - Optional connection selection constraints
 * @param {string} [options.authType] - Require connections of the given authentication type
 */
export async function getProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  const credentials = await selectProviderCredentials(provider, excludeConnectionIds, model, options);
  const providerId = resolveProviderId(provider);
  const recoverRateLimitLocks = RATE_LIMIT_RECOVERY[providerId];
  if (!recoverRateLimitLocks) return credentials;

  // A Codex or Claude usage limit can be reset outside 9router (for example a
  // reset credit/grant consumed in the vendor app). The model lock only stores
  // the old reset deadline, so ask the live usage endpoint whether it still holds.
  // While another account serves the request, probe the locked ones in the
  // background (throttled per connection) so a reset is picked up without delay.
  if (!credentials?.allRateLimited) {
    recoverRateLimitLocks(providerId, model);
    return credentials;
  }

  // Every account is locked: wait for the probe, then select again.
  if (!await recoverRateLimitLocks(providerId, model)) return credentials;
  return selectProviderCredentials(provider, excludeConnectionIds, model, options);
}

async function selectProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  // Normalize to Set for consistent handling
  const excludeSet = excludeConnectionIds instanceof Set
    ? excludeConnectionIds
    : (excludeConnectionIds ? new Set([excludeConnectionIds]) : new Set());
  const preferredConnectionId = options?.preferredConnectionId || null;
  // Internal re-probe of disabled grok-cli accounts (dashboard / maintenance)
  const allowInactivePin = options?.allowInactivePin === true;
  const requestedModel = options?.requestedModel || model;
  const requiredAuthType = options?.authType;
  // Acquire mutex to prevent race conditions
  const currentMutex = selectionMutex;
  let resolveMutex;
  selectionMutex = new Promise(resolve => { resolveMutex = resolve; });

  try {
    await currentMutex;

    // Resolve alias to provider ID (e.g., "kc" -> "kilocode")
    const providerId = resolveProviderId(provider);

    // Inject a virtual connection for no-auth free providers (with optional proxy pool from settings)
    if (FREE_PROVIDERS[providerId]?.noAuth) {
      const settings = await getSettings();
      const override = (settings.providerStrategies || {})[providerId] || {};
      const strategy = override.rotateStrategy || "none";
      let pickedId = override.proxyPoolId || null;
      if (strategy !== "none") {
        const allPools = await getProxyPools({ isActive: true });
        const poolIds = allPools.filter(p => p.proxyUrl).map(p => p.id);
        pickedId = pickProxyPoolId(poolIds, strategy, providerId);
      }
      const resolvedProxy = await resolveConnectionProxyConfig({ proxyPoolId: pickedId || "" });
      return {
        id: "noauth",
        connectionName: "Public",
        isActive: true,
        accessToken: "public",
        providerSpecificData: {
          connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
          connectionProxyUrl: resolvedProxy.connectionProxyUrl,
          connectionNoProxy: resolvedProxy.connectionNoProxy,
          connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
          vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
          strictProxy: resolvedProxy.strictProxy === true,
        },
      };
    }

    let connections = await getProviderConnections({ provider: providerId });
    if (requiredAuthType) connections = connections.filter((c) => c.authType === requiredAuthType);
    log.debug("AUTH", `${provider} | total connections: ${connections.length}, excludeIds: ${excludeSet.size > 0 ? [...excludeSet].join(",") : "none"}, model: ${model || "any"}`);

    if (connections.length === 0) {
      log.warn("AUTH", `No credentials for ${provider}`);
      return null;
    }

    const isGrokCli = providerId === "grok-cli" || providerId === "gcli";
    const useAllForReprobe = allowInactivePin && isGrokCli;
    if (!useAllForReprobe) {
      connections = connections.filter(c => c.isActive !== false);
    }

    // Antigravity quota cache is lazy: only populated after that account returns 409/429.
    const isAntigravity = providerId === "antigravity";
    const isAzureDeployment = providerId === "azure" && model;
    const azurePoolOwnsModel = isAzureDeployment && connections.some((conn) =>
      getAzureDeploymentPool(conn.providerSpecificData).includes(model));

    // Filter out model-locked, excluded, grok-cli hard-blocked, and Antigravity
    // quota-exhausted connections. botFlagged / JWT bot_flag: IGNORE completely —
    // pick like any other active account; only drop after real request errors
    // (403 chat, quota, reauth).
    let skippedHard = 0;
    let skippedByAllowlist = 0;
    const availableConnections = connections.filter((c) => {
      if (excludeSet.has(c.id)) return false;
      if (isModelLockActive(c, model)) return false;
      // Standing per-account restriction ("this account is DeepSeek only").
      // Rotating to another account that also allows the model still works —
      // this only skips accounts the user has excluded for that model.
      if (!isModelAllowedOnConnection(c, requestedModel)) {
        skippedByAllowlist += 1;
        return false;
      }
      const psd = c.providerSpecificData || {};
      if (isGrokCli && !useAllForReprobe && isGrokCliHardBlocked(c)) {
        skippedHard += 1;
        return false;
      }
      if (isAzureDeployment) {
        const data = c.providerSpecificData;
        if (data?.deploymentMode === "pool" && !getAzureDeploymentPool(data).includes(model)) return false;
        if (data?.deploymentMode !== "pool" && azurePoolOwnsModel && data?.deployment !== model) return false;
      }
      // Antigravity: skip only when live quota proves this model exhausted.
      // Group-governed models (Claude/GPT → 3p-weekly) resolve via their group
      // bucket; unknown quota fails open so healthy models keep routing.
      if (isAntigravity && model) {
        const quota = resolveAntigravityQuota(c.id, model);
        if (quota && quota.remainingPercentage === 0 && quota.resetAt && new Date(quota.resetAt).getTime() > Date.now()) {
          const account = c.id?.slice(0, 8) || "unknown";
          log.info("AG_QUOTA", `${account} | CACHE_BLOCK ${model} — skip upstream until ${quota.resetAt}`);
          return false;
        }
      }
      return true;
    });

    log.debug(
      "AUTH",
      `${provider} | available: ${availableConnections.length}/${connections.length}` +
        (isGrokCli ? ` (hard-skip=${skippedHard})` : "")
    );
    connections.forEach((c) => {
      const excluded = excludeSet.has(c.id);
      const locked = isModelLockActive(c, model);
      if (excluded || locked) {
        const lockUntil = getEarliestModelLockUntil(c);
        log.debug(
          "AUTH",
          `  → ${c.id?.slice(0, 8)} | ${excluded ? "excluded" : ""} ${locked ? `modelLocked(${model}) until ${lockUntil}` : ""}`
        );
      }
    });

    if (availableConnections.length === 0) {
      // Find earliest persistent lock or lazy Antigravity quota-cache reset for retry timing.
      const lockedConns = connections.filter((c) => isModelLockActive(c, model));
      const expiries = lockedConns.map((c) => getEarliestModelLockUntil(c)).filter(Boolean);
      if (isAntigravity && model) {
        connections.forEach((c) => {
          const resetAt = resolveAntigravityQuota(c.id, model)?.resetAt;
          if (resetAt && new Date(resetAt).getTime() > Date.now()) expiries.push(resetAt);
        });
      }
      const earliest = expiries.sort()[0] || null;
      if (earliest) {
        const earliestConn = lockedConns[0];
        log.warn(
          "AUTH",
          `${provider} | all ${connections.length} accounts locked for ${model || "all"} (${formatRetryAfter(earliest)}) | lastError=${earliestConn?.lastError?.slice(0, 50)}`
        );
        return {
          allRateLimited: true,
          retryAfter: earliest,
          retryAfterHuman: formatRetryAfter(earliest),
          lastError: earliestConn?.lastError || null,
          lastErrorCode: earliestConn?.errorCode || null,
        };
      }
      // Helpful reason when rows exist but all hard-filtered (quota/reauth/etc.)
      const reasons = [];
      if (skippedHard > 0) reasons.push(`${skippedHard} reauth/quota/denied`);
      if (skippedByAllowlist > 0) reasons.push(`${skippedByAllowlist} model-not-allowed`);
      const lockedN = connections.filter((c) => isModelLockActive(c, model)).length;
      if (lockedN > 0) reasons.push(`${lockedN} model-locked`);
      log.warn(
        "AUTH",
        `${provider} | all ${connections.length} accounts unavailable` +
          (reasons.length ? ` (${reasons.join(", ")})` : "")
      );
      return null;
    }

    // grok-cli: prefer clean accounts with more free remaining, then least recently used
    if (providerId === "grok-cli" || providerId === "gcli") {
      availableConnections.sort((a, b) => scoreGrokCliConnection(b) - scoreGrokCliConnection(a));
    } else if (availableConnections.length > 1) {
      // Distribute load across connections to avoid concurrency collisions (e.g. single-stream
      // limits on Antigravity where Google rejects concurrent streams per consumer account with 429).
      // Stable sort prefers connections with lowest active load first.
      availableConnections.sort((a, b) => getConnectionLoad(a.id) - getConnectionLoad(b.id));
    }

    const settings = await getSettings();
    // Per-provider strategy overrides global setting
    const providerOverride = (settings.providerStrategies || {})[providerId] || {};
    const strategy = providerOverride.fallbackStrategy || settings.fallbackStrategy || "fill-first";

    let connection;
    // Pin to preferred connection if specified — hard-fail when unavailable
    // (used by per-account model test via x-connection-id)
    // IMPORTANT: when pin is set, NEVER return another account (caller must not fallback).
    if (preferredConnectionId) {
      if (excludeSet.has(preferredConnectionId)) {
        return {
          pinFailed: true,
          error: "Pinned connection was excluded",
          preferredConnectionId,
        };
      }

      connection = availableConnections.find((c) => c.id === preferredConnectionId);

      // Re-probe disabled / hard-skipped accounts (quota 402, chat 403, etc.)
      if (!connection && allowInactivePin) {
        const allForPin = await getProviderConnections({ provider: providerId });
        const pinned = allForPin.find((c) => c.id === preferredConnectionId);
        if (
          pinned &&
          (pinned.accessToken || pinned.refreshToken) &&
          pinned.providerSpecificData?.reauthRequired !== true &&
          pinned.testStatus !== "reauth_required"
        ) {
          connection = pinned;
          log.info(
            "AUTH",
            `${provider} | re-probe pin ${connection.id?.slice(0, 8)} ` +
              `(${connection.email || connection.name || "unnamed"}) ` +
              `status=${connection.testStatus || "?"} active=${connection.isActive !== false}`
          );
        }
      }

      if (connection) {
        // Prefer email in logs — name is often a generic given/family from JWT
        const label = connection.email || connection.name || connection.displayName || "unnamed";
        log.info(
          "AUTH",
          `${provider} | pinned ${connection.id?.slice(0, 8)} (${label})`
        );
      } else {
        const allLookup = allowInactivePin
          ? await getProviderConnections({ provider: providerId })
          : connections;
        const exists =
          allLookup.find((c) => c.id === preferredConnectionId) ||
          connections.find((c) => c.id === preferredConnectionId);
        let reason = "Pinned connection unavailable";
        if (!exists) reason = "Pinned connection not found";
        else if (exists.isActive === false && !allowInactivePin)
          reason = "Pinned connection is disabled";
        else if (isModelLockActive(exists, model) && !allowInactivePin)
          reason = "Pinned connection is model-locked";
        else if (exists.providerSpecificData?.reauthRequired || exists.testStatus === "reauth_required")
          reason = "Pinned connection needs reauth";
        else if (!exists.accessToken && !exists.refreshToken)
          reason = "Pinned connection has no tokens";
        log.warn("AUTH", `${provider} | pin failed: ${reason} (${preferredConnectionId.slice(0, 8)})`);
        return {
          pinFailed: true,
          error: reason,
          preferredConnectionId,
        };
      }
    }
    if (connection) {
      // skip strategy
    } else if (strategy === "round-robin" && providerId !== "grok-cli" && providerId !== "gcli") {
      const stickyLimit = providerOverride.stickyRoundRobinLimit || settings.stickyRoundRobinLimit || 3;

      // Sort by lastUsed (most recent first) to find current candidate
      const byRecency = [...availableConnections].sort((a, b) => {
        if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
        if (!a.lastUsedAt) return 1;
        if (!b.lastUsedAt) return -1;
        return new Date(b.lastUsedAt) - new Date(a.lastUsedAt);
      });

      const current = byRecency[0];
      const currentCount = current?.consecutiveUseCount || 0;

      if (current && current.lastUsedAt && currentCount < stickyLimit) {
        // Stay with current account
        connection = current;
        // Update lastUsedAt and increment count (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: (connection.consecutiveUseCount || 0) + 1
        });
      } else {
        // Pick the least recently used (excluding current if possible)
        const sortedByOldest = [...availableConnections].sort((a, b) => {
          if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
          if (!a.lastUsedAt) return -1;
          if (!b.lastUsedAt) return 1;
          return new Date(a.lastUsedAt) - new Date(b.lastUsedAt);
        });

        connection = sortedByOldest[0];

        // Update lastUsedAt and reset count to 1 (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: 1
        });
      }
    } else {
      // Default fill-first — for grok-cli list is already score-sorted (best first)
      connection = availableConnections[0];
      if (providerId === "grok-cli" || providerId === "gcli") {
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: 1,
        });
      }
    }

    const resolvedProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});

    if (connection?.id) {
      incrementConnectionInflight(connection.id);
    }

    return {
      authType: connection.authType,
      apiKey: connection.apiKey,
      accessToken: connection.accessToken,
      refreshToken: connection.refreshToken,
      idToken: connection.idToken,
      expiresAt: connection.expiresAt,
      expiresIn: connection.expiresIn,
      lastRefreshAt: connection.lastRefreshAt,
      projectId: connection.projectId,
      // Prefer email for logs/UI identity (JWT name is often recycled given/family)
      connectionName:
        connection.email ||
        connection.displayName ||
        connection.name ||
        connection.id,
      copilotToken: connection.providerSpecificData?.copilotToken,
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
        connectionProxyUrl: resolvedProxy.connectionProxyUrl,
        connectionNoProxy: resolvedProxy.connectionNoProxy,
        connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
        vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
        strictProxy: resolvedProxy.strictProxy === true,
      },
      connectionId: connection.id,
      // Eligible accounts left for this request. Executors use it to tell whether an
      // in-stream overload can still fail over to another account.
      availableAccountCount: availableConnections.length,
      // Include current status for optimization check
      testStatus: connection.testStatus,
      lastError: connection.lastError,
      // Pass full connection for clearAccountError to read modelLock_* keys
      _connection: connection
    };
  } finally {
    if (resolveMutex) resolveMutex();
  }
}

/**
 * Mark account/model unavailable. Grok CLI auth and permission failures hard-block
 * the account; other transient failures use per-model locks.
 * @param {string} connectionId
 * @param {number} status - HTTP status code from upstream
 * @param {string} errorText
 * @param {string|null} provider
 * @param {string|null} model - The specific model that triggered the error
 * @param {object} [options]
 * @param {boolean} [options.transientUpstreamTimeout] - Record a no-response timeout without locking the account.
 * @returns {{ shouldFallback: boolean, cooldownMs: number }}
 */
export async function markAccountUnavailable(connectionId, status, errorText, provider = null, model = null, resetsAtMs = null, options = {}) {
  if (!connectionId || connectionId === "noauth") return { shouldFallback: false, cooldownMs: 0 };
  const connections = await getProviderConnections({ provider });
  const conn = connections.find(c => c.id === connectionId);
  const backoffLevel = conn?.backoffLevel || 0;
  const connName = conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8);

  // A timeout before upstream headers says the request got no response. Keep
  // the diagnostic trail, but do not lock an account that may simply be slow.
  if (options?.transientUpstreamTimeout) {
    const reason = typeof errorText === "string" ? errorText.slice(0, 200) : "Upstream header timeout";
    try {
      await updateProviderConnection(connectionId, {
        lastError: reason,
        errorCode: status,
        lastErrorAt: new Date().toISOString(),
      });
      log.warn("AUTH", `${connName} transient upstream timeout [${status}]; recorded without locking`);
    } catch (e) {
      log.warn("AUTH", `${connName} timeout update failed: ${e.message}`);
    }
    return { shouldFallback: true, cooldownMs: 0, transientUpstreamTimeout: true };
  }

  // grok-cli: any 403 is a connection-level permission hard block. The known
  // chat-denied wording is retained only for diagnostics, not classification.
  if ((provider === "grok-cli" || provider === "gcli") && Number(status) === 403) {
    const knownChatDenial = isGrokCliChatPermissionDenied(provider, status, errorText);
    const reason =
      typeof errorText === "string" ? errorText.slice(0, 200) : "permission-denied";
    try {
      await updateProviderConnection(connectionId, {
        ...buildGrokCliPermissionDeniedUpdate(),
        lastError: reason,
        providerSpecificData: {
          ...(conn?.providerSpecificData || {}),
          permissionDenied: true,
          lastPermissionDeniedAt: new Date().toISOString(),
        },
      });
      log.warn(
        "AUTH",
        `${connName} DISABLED (grok-cli 403${knownChatDenial ? " chat permission-denied" : " forbidden"})`
      );
      console.error(
        `❌ grok-cli [403]: chat permission-denied — disabled ${connName}`
      );
    } catch (e) {
      log.warn("AUTH", `${connName} disable failed: ${e.message}`);
    }
    return { shouldFallback: true, cooldownMs: 0, disabled: true };
  }

  // grok-cli: 401 means this credential cannot be routed again until reauth.
  if ((provider === "grok-cli" || provider === "gcli") && Number(status) === 401) {
    const nowIso = new Date().toISOString();
    const reason = typeof errorText === "string" ? errorText.slice(0, 200) : "Grok CLI authentication failed";
    await updateProviderConnection(connectionId, {
      isActive: false,
      testStatus: "reauth_required",
      lastErrorType: "auth_error",
      errorCode: 401,
      lastError: reason,
      lastErrorAt: nowIso,
      providerSpecificData: {
        ...(conn?.providerSpecificData || {}),
        reauthRequired: true,
        reauthRequiredAt: nowIso,
      },
    });
    log.warn("AUTH", `${connName} DISABLED (grok-cli 401 reauth required)`);
    return { shouldFallback: true, cooldownMs: 0, disabled: true };
  }

  // Explicit rolling free-pool exhaustion is account-specific and includes
  // authoritative evidence (subscription code and/or actual/limit counters).
  // Remove only this connection from future rotation immediately.
  if (isGrokCliAuthoritativeFreeUsageExhausted(provider, status, errorText)) {
    const update = buildGrokCliAuthoritativeQuotaExhaustedUpdate(conn, status, errorText);
    try {
      await updateProviderConnection(connectionId, update);
      log.warn(
        "AUTH",
        `${connName} DISABLED (grok-cli free usage exhausted [${status}])`
      );
    } catch (e) {
      log.warn("AUTH", `${connName} quota-exhausted update failed: ${e.message}`);
    }
    return {
      shouldFallback: true,
      cooldownMs: 0,
      disabled: true,
      authoritativeQuotaExhausted: true,
    };
  }

  // Token Harbor: rolling 7-day free allowance exhaustion is account-specific
  // and authoritative (error code free_tier_limit_reached). Disable the
  // connection so future account rotation skips it until the allowance resets.
  if (isTokenHarborFreeTierExhausted(provider, status, errorText)) {
    const update = buildTokenHarborFreeTierExhaustedUpdate(conn, status, errorText);
    try {
      await updateProviderConnection(connectionId, update);
      log.warn(
        "AUTH",
        `${connName} DISABLED (tokenharbor free tier exhausted [${status}])`
      );
    } catch (e) {
      log.warn("AUTH", `${connName} quota-exhausted update failed: ${e.message}`);
    }
    return {
      shouldFallback: true,
      cooldownMs: 0,
      disabled: true,
      authoritativeQuotaExhausted: true,
    };
  }

  // Token Harbor: account flagged/banned upstream (402 "can't serve our
  // models on this account"). These accounts never recover — delete them.
  if (isTokenHarborAccountFlagged(provider, status, errorText)) {
    log.warn("AUTH", `${connName} DELETED (tokenharbor account flagged [402] — can't serve)`);
    try {
      await deleteProviderConnection(connectionId);
    } catch (e) {
      log.warn("AUTH", `${connName} delete failed: ${e.message}`);
    }
    return { shouldFallback: true, cooldownMs: 0, deleted: true };
  }

  // Ambiguous spending-limit 402 may be a shared/transient upstream gate.
  // Do not permanently disable from normal traffic; circuit-break repeated
  // cross-account failures and require an isolated confirmation.
  if (isGrokCliFreeOrCreditExhausted(provider, status, errorText)) {
    const reason =
      typeof errorText === "string" ? errorText.slice(0, 200) : "quota suspected";
    const circuit = recordGrokCli402(connectionId, errorText);
    const suspectedUpdate = buildGrokCliSuspectedQuotaUpdate(conn);
    try {
      await updateProviderConnection(connectionId, {
        ...suspectedUpdate,
        lastError: reason,
        providerSpecificData: {
          ...suspectedUpdate.providerSpecificData,
          lastQuotaCheckAt: new Date().toISOString(),
        },
      });
      log.warn(
        "AUTH",
        `${connName} suspected grok-cli quota [${status}]` +
          (circuit.isOpen ? `; provider circuit open until ${circuit.openUntil}` : "")
      );
    } catch (e) {
      log.warn("AUTH", `${connName} suspected-quota update failed: ${e.message}`);
    }
    return {
      shouldFallback: !circuit.isOpen,
      cooldownMs: 0,
      suspectedQuota: true,
      circuitOpen: circuit.isOpen,
      circuitOpenUntil: circuit.openUntil,
    };
  }

  // GitHub premium-request exhaustion is account-wide until the next UTC month.
  const githubResetAtMs = githubMonthlyResetMs(status, errorText, provider);

  // Provider-specific precise cooldown (e.g. codex usage_limit_reached resets_at) overrides backoff
  let shouldFallback, cooldownMs, newBackoffLevel;
  if (githubResetAtMs) {
    shouldFallback = true;
    cooldownMs = githubResetAtMs - Date.now();
    newBackoffLevel = 0;
  } else if (resetsAtMs && resetsAtMs > Date.now()) {
    shouldFallback = true;
    // Antigravity quota API and Anthropic's unified 5h/7d windows provide an
    // exact reset. Do not truncate those to the generic 30-minute cap.
    const providerId = resolveProviderId(provider);
    cooldownMs = providerId === "antigravity" || providerId === "claude"
      ? resetsAtMs - Date.now()
      : Math.min(resetsAtMs - Date.now(), MAX_RATE_LIMIT_COOLDOWN_MS);
    newBackoffLevel = 0;
  } else if (resolveProviderId(provider) === "antigravity" && Number(status) === 429) {
    // Defensive: transient Antigravity 429 without explicit resetsAtMs should never
    // escalate exponential backoff to 300s. Live quota determines actual exhaustion;
    // transient 429 (rate/concurrency) only needs a 3s pause to rotate to next account.
    shouldFallback = true;
    cooldownMs = 3000;
    newBackoffLevel = 0;
  } else {
    ({ shouldFallback, cooldownMs, newBackoffLevel } = checkFallbackError(status, errorText, backoffLevel, resolveProviderId(provider)));
  }
  if (!shouldFallback) return { shouldFallback: false, cooldownMs: 0 };

  const reason = typeof errorText === "string" ? errorText.slice(0, 200) : "Provider error";
  const lockUpdate = buildModelLockUpdate(githubResetAtMs ? null : model, cooldownMs);

  await updateProviderConnection(connectionId, {
    ...lockUpdate,
    testStatus: "unavailable",
    lastError: reason,
    errorCode: status,
    lastErrorAt: new Date().toISOString(),
    backoffLevel: newBackoffLevel ?? backoffLevel
  });

  const lockKey = Object.keys(lockUpdate)[0];
  log.warn("AUTH", `${connName} locked ${lockKey} for ${Math.round(cooldownMs / 1000)}s [${status}]`);

  if (provider && status && reason) {
    console.error(`❌ ${provider} [${status}]: ${reason}`);
  }

  return { shouldFallback: true, cooldownMs };
}

/**
 * Clear account error status on successful request.
 * - Clears modelLock_${model} (the model that just succeeded)
 * - Lazy-cleans any other expired modelLock_* keys
 * - Resets error state only if no active locks remain
 * @param {string} connectionId
 * @param {object} currentConnection - credentials object (has _connection) or raw connection
 * @param {string|null} model - model that succeeded
 */
export async function clearAccountError(connectionId, currentConnection, model = null) {
  if (!connectionId || connectionId === "noauth") return;
  const conn = currentConnection._connection || currentConnection;
  const now = Date.now();
  const allLockKeys = Object.keys(conn).filter(k => k.startsWith("modelLock_"));

  if (!conn.testStatus && !conn.lastError && allLockKeys.length === 0) return;

  // Keys to clear: current model's lock + all expired locks
  const keysToClear = allLockKeys.filter(k => {
    if (model && k === `modelLock_${model}`) return true; // succeeded model
    if (model && k === "modelLock___all") return true;    // account-level lock
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() <= now;   // expired
  });

  if (keysToClear.length === 0 && conn.testStatus !== "unavailable" && !conn.lastError) return;

  // Check if any active locks remain after clearing
  const remainingActiveLocks = allLockKeys.filter(k => {
    if (keysToClear.includes(k)) return false;
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() > now;
  });

  const clearObj = Object.fromEntries(keysToClear.map(k => [k, null]));

  // Only reset error state if no active locks remain
  if (remainingActiveLocks.length === 0) {
    Object.assign(clearObj, {
      testStatus: "active",
      lastError: null,
      lastErrorAt: null,
      lastErrorType: null,
      errorCode: null,
      backoffLevel: 0,
    });
    if (conn.providerSpecificData?.quotaSuspectedAt || conn.lastErrorType === "suspected_quota") {
      clearObj.providerSpecificData = {
        ...(conn.providerSpecificData || {}),
        quotaSuspectedAt: null,
        quotaObservationCount: 0,
      };
    }
  }

  await updateProviderConnection(connectionId, clearObj);
}

const RATE_LIMIT_STATUS = 429;

function getWindowRemainingPercent(window) {
  if (!window || typeof window !== "object" || window.unlimited) return null;
  if (typeof window.remainingPercentage === "number") return window.remainingPercentage;
  const total = Number(window.total);
  const used = Number(window.used);
  if (total > 0 && Number.isFinite(used)) return ((total - used) / total) * 100;
  return null;
}

/** True only when the usage read measured at least one window and none is exhausted. */
function hasQuotaCapacity(quotas) {
  const measured = Object.values(quotas || {}).map(getWindowRemainingPercent).filter((v) => v !== null);
  return measured.length > 0 && measured.every((v) => v > 0);
}

/** Whether a usage read proves the upstream limit behind this lock key is free again. */
function isLockReleasedByUsage(provider, usage, lockKey) {
  if (provider === "codex") return usage.limitReached === false;
  if (provider === "claude") {
    const model = lockKey === MODEL_LOCK_ALL ? null : lockKey.slice(MODEL_LOCK_PREFIX.length);
    return isClaudeUsageAvailable(usage, model);
  }
  return hasQuotaCapacity(usage.quotas);
}

/**
 * Unlock a 429-limited account when a usage read shows its quota is available again
 * (reset or quota bought outside 9router). Other errors (401/403/5xx) are left alone.
 * @param {string} connectionId
 * @param {object} usage - result of getUsageForProvider
 * @param {number} readStartedAt - ms timestamp taken before the usage read
 * @returns {Promise<boolean>} true when the account was unlocked
 */
export async function releaseRateLimitFromUsage(connectionId, usage, readStartedAt) {
  if (!usage?.quotas || usage.message) return false;
  // Re-read: a fresh 429 may have landed while usage was in flight.
  const conn = await getProviderConnectionById(connectionId);
  if (!conn || Number(conn.errorCode) !== RATE_LIMIT_STATUS) return false;
  if (new Date(conn.lastErrorAt).getTime() > readStartedAt) return false;

  const now = Date.now();
  const lockKeys = Object.keys(conn).filter((k) => k.startsWith(MODEL_LOCK_PREFIX) && conn[k]);
  const activeLocks = lockKeys.filter((k) => new Date(conn[k]).getTime() > now);
  let released;
  if (activeLocks.length) {
    released = activeLocks.filter((k) => isLockReleasedByUsage(conn.provider, usage, k));
    if (released.length === 0) return false;
  } else {
    // Locks already expired but the 429 status stayed: clear it only when usage proves capacity.
    if (!isLockReleasedByUsage(conn.provider, usage, MODEL_LOCK_ALL)) return false;
    released = [];
  }

  // Clear the released locks plus any expired ones.
  const update = Object.fromEntries(lockKeys
    .filter((k) => released.includes(k) || !activeLocks.includes(k))
    .map((k) => [k, null]));
  if (released.length === activeLocks.length) {
    Object.assign(update, { testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0 });
  }
  await updateProviderConnection(conn.id, update);
  log.info("AUTH", `${conn.provider} | usage shows quota available, released ${released.length || "stale"} 429 lock(s) for ${conn.id?.slice(0, 8)}`);
  return true;
}

/**
 * Extract API key from request headers
 */
export function extractApiKey(request) {
  // Check Authorization header first
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }

  // Check Anthropic x-api-key header
  const xApiKey = request.headers.get("x-api-key");
  if (xApiKey) {
    return xApiKey;
  }

  return null;
}

/**
 * Validate API key (optional - for local use can skip)
 */
export async function isValidApiKey(apiKey) {
  if (!apiKey) return false;
  return await validateApiKey(apiKey);
}
