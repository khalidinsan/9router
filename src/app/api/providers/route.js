import { readProviderCatalogs } from "@/lib/db/repos/connectionsRepo.js";
import { activeCatalogProviders, catalogModelsByProvider } from "@/shared/utils/selectableModels";
import { NextResponse } from "next/server";
import {
  getProviderConnections,
  createProviderConnection,
  getProviderNodeById,
  getProviderNodes,
  getProxyPoolById,
} from "@/models";
import { AI_PROVIDERS, APIKEY_PROVIDERS, FREE_TIER_PROVIDERS, WEB_COOKIE_PROVIDERS, isOpenAICompatibleProvider, isAnthropicCompatibleProvider, isCustomEmbeddingProvider } from "@/shared/constants/providers";
import { normalizeProviderId, normalizeProviderSpecificData } from "@/lib/providerNormalization";
import { parsePerchCredential, PERCH_APP_URL } from "open-sse/config/perch.js";
import { resolveMistralKeyIdentity } from "open-sse/services/mistralSignIn.js";
import { toProviderConnectionResponse } from "@/lib/providerConnectionResponse";

export const dynamic = "force-dynamic";

function normalizeProxyConfig(body = {}) {
  const enabled = body?.connectionProxyEnabled === true;
  const url = typeof body?.connectionProxyUrl === "string" ? body.connectionProxyUrl.trim() : "";
  const noProxy = typeof body?.connectionNoProxy === "string" ? body.connectionNoProxy.trim() : "";

  if (enabled && !url) {
    return { error: "Connection proxy URL is required when connection proxy is enabled" };
  }

  return {
    connectionProxyEnabled: enabled,
    connectionProxyUrl: url,
    connectionNoProxy: noProxy,
  };
}

async function normalizeProxyPoolId(proxyPoolId) {
  if (proxyPoolId === undefined || proxyPoolId === null || proxyPoolId === "" || proxyPoolId === "__none__") {
    return { proxyPoolId: null };
  }

  const normalizedId = String(proxyPoolId).trim();
  if (!normalizedId) {
    return { proxyPoolId: null };
  }

  const proxyPool = await getProxyPoolById(normalizedId);
  if (!proxyPool) {
    return { error: "Proxy pool not found" };
  }

  return { proxyPoolId: normalizedId };
}

// GET /api/providers - List all connections
export async function GET(request) {
  try {
    const connections = await getProviderConnections();

    // Build nodeNameMap for compatible providers (id → name)
    let nodeNameMap = {};
    try {
      const nodes = await getProviderNodes();
      for (const node of nodes) {
        if (node.id && node.name) nodeNameMap[node.id] = node.name;
      }
    } catch { }

    // Hide sensitive fields, enrich name for compatible providers
    const safeConnections = connections.map(c => {
      const isCompatible = isOpenAICompatibleProvider(c.provider) || isAnthropicCompatibleProvider(c.provider);
      const name = isCompatible
        ? (c.name || nodeNameMap[c.provider] || c.providerSpecificData?.nodeName || c.provider)
        : c.name;
      return {
        ...toProviderConnectionResponse(c),
        name,
      };
    });

    if (request?.url && new URL(request.url).searchParams.get("include") === "models") {
      const catalogs = await readProviderCatalogs(activeCatalogProviders(connections));
      return NextResponse.json({ connections: safeConnections, liveModels: catalogModelsByProvider(catalogs) });
    }
    return NextResponse.json({ connections: safeConnections });
  } catch (error) {
    console.log("Error fetching providers:", error);
    return NextResponse.json({ error: "Failed to fetch providers" }, { status: 500 });
  }
}

// POST /api/providers - Create new connection (API Key only, OAuth via separate flow)
export async function POST(request) {
  try {
    const body = await request.json();
    const provider = normalizeProviderId(body.provider);

    // Perch: the connection carries the Perch CLI session. The credential field
    // holds that session verbatim (the JSON the keychain stores), so split it
    // into accessToken + refreshToken here — a bare access token would die in an
    // hour, and only a stored refresh token keeps the connection alive.
    if (provider === "perch") {
      const parsed = parsePerchCredential(body.apiKey ?? body.accessToken);
      if (!parsed.accessToken) {
        return NextResponse.json({ error: "Perch session is required" }, { status: 400 });
      }
      const expiresAt =
        (typeof body.expiresAt === "string" && body.expiresAt.trim()
          ? body.expiresAt.trim()
          : null) || parsed.expiresAt;
      const connection = await createProviderConnection({
        provider: "perch",
        // Matches the registry's category so the dashboard's API-key section
        // (which stats by authType) actually shows the connection. Token refresh
        // is keyed on the provider id, not this field.
        authType: "apikey",
        name:
          (typeof body.name === "string" && body.name.trim()) ||
          body.email ||
          "Perch Terminal",
        email: body.email || null,
        displayName: body.displayName || body.email || "Perch Terminal",
        apiKey: "",
        accessToken: parsed.accessToken,
        refreshToken: parsed.refreshToken,
        expiresAt,
        isActive: true,
        testStatus: "unknown",
        priority: body.priority || 1,
        providerSpecificData: {
          authMethod: "cli_session",
          userId: parsed.userId,
          workspaceId: parsed.workspaceId,
          appUrl: PERCH_APP_URL,
          ...(body.providerSpecificData || {}),
        },
      });
      return NextResponse.json({ connection }, { status: 201 });
    }

    // Farm import: Grok Build OAuth tokens → grok-cli connection (same as device login).
    // Body: { provider: "grok-cli", accessToken, refreshToken?, idToken?, email?, name?, displayName?, expiresIn?, expiresAt?, scope? }
    if (
      provider === "grok-cli" &&
      typeof body.accessToken === "string" &&
      body.accessToken.trim()
    ) {
      const accessToken = body.accessToken.trim();
      const refreshToken =
        typeof body.refreshToken === "string" ? body.refreshToken.trim() : null;
      const idToken =
        typeof body.idToken === "string" ? body.idToken.trim() : null;

      let email =
        typeof body.email === "string" && body.email.trim() ? body.email.trim() : null;
      let userId =
        typeof body.userId === "string" && body.userId.trim() ? body.userId.trim() : null;
      let displayName =
        typeof body.displayName === "string" && body.displayName.trim()
          ? body.displayName.trim()
          : null;

      try {
        const claimSource = idToken || accessToken;
        const parts = claimSource.split(".");
        if (parts.length >= 2) {
          const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
          const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
          const payload = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
          if (!email) email = payload.email || payload.preferred_username || null;
          if (!userId) userId = payload.sub || payload.principal_id || null;
          if (!displayName) {
            const joined = [payload.given_name, payload.family_name]
              .filter(Boolean)
              .join(" ")
              .trim();
            if (joined) displayName = joined;
          }
        }
      } catch {
        /* ignore */
      }

      let expiresAt = null;
      if (typeof body.expiresAt === "string" && body.expiresAt.trim()) {
        expiresAt = body.expiresAt.trim();
      } else if (typeof body.expiresIn === "number" && body.expiresIn > 0) {
        expiresAt = new Date(Date.now() + body.expiresIn * 1000).toISOString();
      }

      const scope =
        typeof body.scope === "string" && body.scope.trim()
          ? body.scope.trim()
          : "openid profile email offline_access grok-cli:access api:access conversations:read conversations:write";

      const connectionName =
        (typeof body.name === "string" && body.name.trim()) ||
        email ||
        displayName ||
        "Grok CLI";

      // Farm may import 402/403 tokens as isActive=false (off) — keep row for re-probe
      const isActive =
        body.isActive === false || body.isActive === "false" || body.isActive === 0
          ? false
          : true;
      const testStatus =
        typeof body.testStatus === "string" && body.testStatus.trim()
          ? body.testStatus.trim()
          : isActive
            ? "active"
            : "inactive";

      // Farm OFF inject: merge PSD flags so re-probe sees quotaExhausted / permissionDenied
      const bodyPsd =
        body.providerSpecificData && typeof body.providerSpecificData === "object"
          ? body.providerSpecificData
          : {};
      const errorCode =
        typeof body.errorCode === "number"
          ? body.errorCode
          : typeof body.errorCode === "string" && body.errorCode.trim()
            ? Number(body.errorCode)
            : undefined;
      const lastErrorType =
        typeof body.lastErrorType === "string" && body.lastErrorType.trim()
          ? body.lastErrorType.trim()
          : undefined;

      const connection = await createProviderConnection({
        provider: "grok-cli",
        authType: "oauth",
        name: connectionName,
        email: email || null,
        displayName: displayName || connectionName,
        accessToken,
        refreshToken: refreshToken || null,
        expiresAt,
        expiresIn: typeof body.expiresIn === "number" ? body.expiresIn : undefined,
        scope,
        isActive,
        testStatus,
        lastError:
          typeof body.lastError === "string" && body.lastError.trim()
            ? body.lastError.trim().slice(0, 500)
            : undefined,
        ...(errorCode !== undefined && !Number.isNaN(errorCode) ? { errorCode } : {}),
        ...(lastErrorType ? { lastErrorType } : {}),
        ...(!isActive
          ? { lastErrorAt: new Date().toISOString() }
          : {}),
        providerSpecificData: {
          authMethod: "device_code",
          idToken: idToken || null,
          email: email || null,
          userId: userId || null,
          hasGrokCodeAccess: body.hasGrokCodeAccess ?? null,
          subscriptionTier: body.subscriptionTier ?? null,
          // re-probe eligibility flags from farm (402/403)
          ...(bodyPsd.quotaExhausted === true ? { quotaExhausted: true } : {}),
          ...(bodyPsd.permissionDenied === true ? { permissionDenied: true } : {}),
          ...(bodyPsd.farmInjectOff === true ? { farmInjectOff: true } : {}),
          ...(bodyPsd.farmProbeStatus != null
            ? { farmProbeStatus: bodyPsd.farmProbeStatus }
            : {}),
        },
      });

      const result = { ...connection };
      delete result.accessToken;
      delete result.refreshToken;
      delete result.apiKey;
      return NextResponse.json({ connection: result }, { status: 201 });
    }

    const { apiKey, name, displayName, priority, globalPriority, defaultModel, testStatus } = body;
    const proxyConfig = normalizeProxyConfig(body);
    if (proxyConfig.error) {
      return NextResponse.json({ error: proxyConfig.error }, { status: 400 });
    }

    const proxyPoolResult = await normalizeProxyPoolId(body.proxyPoolId);
    if (proxyPoolResult.error) {
      return NextResponse.json({ error: proxyPoolResult.error }, { status: 400 });
    }
    const proxyPoolId = proxyPoolResult.proxyPoolId;

    // Validation
    const isWebCookieProvider = !!WEB_COOKIE_PROVIDERS[provider];
    // Dual-auth providers (e.g. codebuddy-cn, xai) live under category "oauth" but also
    // accept an API key via authModes — they aren't in APIKEY_PROVIDERS, so allow them here.
    const supportsApiKeyMode = !!AI_PROVIDERS[provider]?.authModes?.includes("apikey");
    const isValidProvider = APIKEY_PROVIDERS[provider] ||
      FREE_TIER_PROVIDERS[provider] ||
      supportsApiKeyMode ||
      isWebCookieProvider ||
      isOpenAICompatibleProvider(provider) ||
      isAnthropicCompatibleProvider(provider) ||
      isCustomEmbeddingProvider(provider);

    if (!provider || !isValidProvider) {
      return NextResponse.json({ error: "Invalid provider" }, { status: 400 });
    }
    // A provider may declare a providerSpecificData field that stands in for an API key — e.g.
    // Bedrock's `profile`, where the credential lives in the local AWS config and there is no
    // key to paste. Without this, following such a provider's own setup notice returns 400.
    const apiKeySubstitute = AI_PROVIDERS[provider]?.apiKeyOptionalWith;
    const hasApiKeySubstitute = !!(apiKeySubstitute && body.providerSpecificData?.[apiKeySubstitute]);
    if (!apiKey && provider !== "ollama-local" && !hasApiKeySubstitute) {
      return NextResponse.json({ error: `${isWebCookieProvider ? "Cookie value" : "API Key"} is required` }, { status: 400 });
    }
    const connectionName = name || displayName || AI_PROVIDERS[provider]?.name;
    if (!connectionName) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    let providerSpecificData = normalizeProviderSpecificData(provider, body, body.providerSpecificData);

    // Compatible LLM nodes support multiple API-key connections (key pool); runtime
    // rotates/fails over via getProviderCredentials. Embedding nodes stay single-connection.
    if (isOpenAICompatibleProvider(provider)) {
      const node = await getProviderNodeById(provider);
      if (!node) {
        return NextResponse.json({ error: "OpenAI Compatible node not found" }, { status: 404 });
      }
      providerSpecificData = {
        prefix: node.prefix,
        apiType: node.apiType,
        baseUrl: node.baseUrl,
        nodeName: node.name,
      };
    } else if (isAnthropicCompatibleProvider(provider)) {
      const node = await getProviderNodeById(provider);
      if (!node) {
        return NextResponse.json({ error: "Anthropic Compatible node not found" }, { status: 404 });
      }
      providerSpecificData = {
        prefix: node.prefix,
        baseUrl: node.baseUrl,
        nodeName: node.name,
      };
    } else if (isCustomEmbeddingProvider(provider)) {
      const node = await getProviderNodeById(provider);
      if (!node) {
        return NextResponse.json({ error: "Custom Embedding node not found" }, { status: 404 });
      }
      providerSpecificData = {
        prefix: node.prefix,
        baseUrl: node.baseUrl,
        nodeName: node.name,
      };
    }

    const mergedProviderSpecificData = {
      ...(providerSpecificData || {}),
      connectionProxyEnabled: proxyConfig.connectionProxyEnabled,
      connectionProxyUrl: proxyConfig.connectionProxyUrl,
      connectionNoProxy: proxyConfig.connectionNoProxy,
    };

    if (proxyPoolId !== null) {
      mergedProviderSpecificData.proxyPoolId = proxyPoolId;
    }

    // Mistral issues two key families that bill different budgets: Vibe keys
    // draw on the plan's Vibe allowance, console keys on the Studio API budget.
    // Resolve the family once, here, from the Vibe console; every later request
    // just reads the stored value.
    if (provider === "mistral" && apiKey && !mergedProviderSpecificData.keyType) {
      Object.assign(mergedProviderSpecificData, await resolveMistralKeyIdentity(apiKey));
    }

    const newConnection = await createProviderConnection({
      provider,
      authType: isWebCookieProvider ? "cookie" : "apikey",
      name: connectionName,
      apiKey: apiKey || "",
      priority: priority || 1,
      globalPriority: globalPriority || null,
      defaultModel: defaultModel || null,
      providerSpecificData: mergedProviderSpecificData,
      isActive: true,
      testStatus: testStatus || "unknown",
      // POST with an id is an explicit edit of that connection; without one, a
      // name collision is refused rather than silently overwriting a key. #4311
      allowOverwrite: body.id ? true : (body.allowOverwrite === true || body.overwrite === true),
    });

    return NextResponse.json(
      { connection: toProviderConnectionResponse(newConnection) },
      { status: 201 },
    );
  } catch (error) {
    if (error?.code === "PROVIDER_NAME_CONFLICT") {
      return NextResponse.json(
        { error: error.message, code: error.code, existingId: error.existingId, existingName: error.existingName },
        { status: 409 }
      );
    }
    console.log("Error creating provider:", error);
    return NextResponse.json({ error: "Failed to create provider" }, { status: 500 });
  }
}
