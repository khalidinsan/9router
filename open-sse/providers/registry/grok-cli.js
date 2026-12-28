/**
 * Grok CLI / Grok Build (cli-chat-proxy.grok.com)
 *
 * Source of truth: wire capture of official @xai-official/grok 1.0.44
 * talking to https://cli-chat-proxy.grok.com (OpenAI Responses API).
 *
 * Distinct from:
 *  - `xai`      → api.x.ai (API key / xAI API OAuth PKCE)
 *  - `grok-web` → grok.com web SSO cookie
 *
 * Official TUI menu (grok 1.0.44): grok-4.6 (default) and grok-4.5 as distinct
 * models. Session metadata uses a -build suffix (grok-4.6-build / grok-4.5-build).
 * Do not rewrite 4.6 → 4.5. grok-build is a separate product id (fork secondary).
 */
import {
  GROK_CLI_BASE_URL,
  GROK_CLI_CLIENT_IDENTIFIER,
  GROK_CLI_COMPACTION_AT,
  GROK_CLI_MODEL,
  GROK_CLI_VERSION,
  grokCliChatHeaders,
} from "../../config/grokCli.js";

export default {
  id: "grok-cli",
  priority: 275,
  alias: "gcli",
  aliases: ["grok-build", "gb"],
  uiAlias: "gcli",
  display: {
    name: "Grok CLI (Grok Build)",
    icon: "auto_awesome",
    color: "#1DA1F2",
    textIcon: "GC",
    website: "https://x.ai",
    notice: {
      text: "Sign in with your xAI / Grok account via device code. Uses Grok Build subscription credits (cli-chat-proxy.grok.com).",
      signupUrl: "https://grok.com/supergrok",
    },
  },
  category: "oauth",
  authModes: ["oauth"],
  hasOAuth: true,
  thinkingConfig: {
    options: ["low", "medium", "high", "xhigh"],
    defaultMode: "high",
  },
  transport: {
    thinkingReplay: { protocol: "grok" },
    baseUrl: `${GROK_CLI_BASE_URL}/responses`,
    format: "openai-responses",
    forceStream: true,
    modelsUrl: `${GROK_CLI_BASE_URL}/models`,
    userUrl: `${GROK_CLI_BASE_URL}/user`,
    billingUrl: `${GROK_CLI_BASE_URL}/billing`,
    clientVersion: GROK_CLI_VERSION,
    clientIdentifier: GROK_CLI_CLIENT_IDENTIFIER,
    tokenAuth: "xai-grok-cli",
    headers: grokCliChatHeaders(),
    compactionAt: GROK_CLI_COMPACTION_AT,
    // Quota tracker: official CLI polls billing?format=credits + user?include=subscription
    usage: {
      url: `${GROK_CLI_BASE_URL}/billing?format=credits`,
      userUrl: `${GROK_CLI_BASE_URL}/user?include=subscription`,
    },
    retry: {
      429: { attempts: 2, delayMs: 2000 },
      502: { attempts: 2, delayMs: 1500 },
      503: { attempts: 2, delayMs: 1500 },
    },
  },
  // Model catalog notes (probed against cli-chat-proxy + local Grok CLI):
  // Official /v1/models menu varies by account; keep full fork list so nothing is lost.
  models: [
    // Official TUI default / fork-secondary product id — not rewritten to 4.5
    {
      id: GROK_CLI_MODEL,
      name: "Grok Build",
      contextLength: 500000,
      maxOutputTokens: 64000,
      thinking: false,
    },

    // ── Official TUI menu (distinct models; do not collapse 4.6 → 4.5) ──
    { id: "grok-4.7", name: "Grok 4.7" },
    { id: "grok-4.6", name: "Grok 4.6" },
    { id: "grok-4.6-build", name: "Grok 4.6 Build", upstreamModelId: "grok-4.6" },
    { id: "grok-4.6-high", name: "Grok 4.6 (High)", upstreamModelId: "grok-4.6" },
    { id: "grok-4.6-medium", name: "Grok 4.6 (Medium)", upstreamModelId: "grok-4.6" },
    { id: "grok-4.6-low", name: "Grok 4.6 (Low)", upstreamModelId: "grok-4.6" },
    { id: "grok-4.6-xhigh", name: "Grok 4.6 (xHigh)", upstreamModelId: "grok-4.6" },
    { id: "grok-4.5", name: "Grok 4.5" },
    { id: "grok-4.5-build", name: "Grok 4.5 Build", upstreamModelId: "grok-4.5" },
    { id: "grok-4.5-high", name: "Grok 4.5 (High)", upstreamModelId: "grok-4.5" },
    { id: "grok-4.5-medium", name: "Grok 4.5 (Medium)", upstreamModelId: "grok-4.5" },
    { id: "grok-4.5-low", name: "Grok 4.5 (Low)", upstreamModelId: "grok-4.5" },
    { id: "grok-4.5-xhigh", name: "Grok 4.5 (xHigh)", upstreamModelId: "grok-4.5" },
    // Official Composer id from /v1/models (name: "Composer 2.5"); rejects reasoningEffort
    { id: "grok-composer-2.5-fast", name: "Composer 2.5 Fast", thinking: false },
    // Short alias accepted by API (maps to same family; also rejects reasoningEffort)
    { id: "composer-2.5", name: "Composer 2.5", thinking: false, upstreamModelId: "grok-composer-2.5-fast" },

    // ── Extra IDs accepted by cli-chat-proxy (not in official menu for all accounts) ──
    { id: "grok-4", name: "Grok 4" },
    { id: "grok-4-fast-reasoning", name: "Grok 4 Fast Reasoning" },
    { id: "grok-4.20", name: "Grok 4.20" },
    { id: "grok-4.20-multi-agent", name: "Grok 4.20 Multi-Agent" },
    { id: "grok-3", name: "Grok 3" },
    { id: "grok-code-fast-1", name: "Grok Code Fast" },

    // ── Free image via Responses + tools.image_generation (NOT api.x.ai/images) ──
    // Official POST api.x.ai/v1/images/generations returns 403 with CLI free tokens.
    {
      id: "grok-4.5-image",
      name: "Grok 4.5 Image (CLI free)",
      kind: "image",
      upstreamModelId: "grok-4.5",
      params: ["n", "size", "quality", "response_format"],
    },
    {
      id: "grok-image",
      name: "Grok Image (CLI free)",
      kind: "image",
      upstreamModelId: "grok-4.5",
      params: ["n", "size", "quality", "response_format"],
    },
  ],
  // llm + image (image uses cli-chat-proxy Responses tool, not api.x.ai images API)
  serviceKinds: ["llm", "image"],
  imageConfig: {
    // Adapter overrides URL; documented for media dashboard / docs
    baseUrl: `${GROK_CLI_BASE_URL}/responses`,
    bodyFields: ["model", "prompt", "n", "size", "quality", "response_format"],
    note: "Free path: tools.image_generation on /v1/responses (CLI OAuth). api.x.ai/images → 403 on free tokens.",
  },
  features: {
    usage: true,
  },
  oauth: {
    // Same public client_id as Grok CLI / existing xai OAuth
    clientId: "b1a00492-073a-47ea-816f-4c329264a828",
    deviceCodeUrl: "https://auth.x.ai/oauth2/device/code",
    tokenUrl: "https://auth.x.ai/oauth2/token",
    refreshUrl: "https://auth.x.ai/oauth2/token",
    // HAR scope includes conversations read/write beyond the api-only xai scope
    scope:
      "openid profile email offline_access grok-cli:access api:access conversations:read conversations:write",
    referrer: "grok-build",
    refreshLeadMs: 5 * 60 * 1000,
  },
};
