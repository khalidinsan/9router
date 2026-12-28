// OpenAI-compatible error types mapping (client-facing)
export const ERROR_TYPES = {
  400: { type: "invalid_request_error", code: "bad_request" },
  401: { type: "authentication_error", code: "invalid_api_key" },
  402: { type: "billing_error", code: "payment_required" },
  403: { type: "permission_error", code: "insufficient_quota" },
  404: { type: "invalid_request_error", code: "model_not_found" },
  406: { type: "invalid_request_error", code: "model_not_supported" },
  429: { type: "rate_limit_error", code: "rate_limit_exceeded" },
  500: { type: "server_error", code: "internal_server_error" },
  502: { type: "server_error", code: "bad_gateway" },
  503: { type: "server_error", code: "service_unavailable" },
  504: { type: "server_error", code: "gateway_timeout" }
};

// Default error messages per status code (client-facing)
export const DEFAULT_ERROR_MESSAGES = {
  400: "Bad request",
  401: "Invalid API key provided",
  402: "Payment required",
  403: "You exceeded your current quota",
  404: "Model not found",
  406: "Model not supported",
  429: "Rate limit exceeded",
  500: "Internal server error",
  502: "Bad gateway - upstream provider error",
  503: "Service temporarily unavailable",
  504: "Gateway timeout"
};

// Exponential backoff config for rate limits
export const BACKOFF_CONFIG = {
  base: 2000,
  max: 5 * 60 * 1000,
  maxLevel: 15
};

// Default cooldown for transient/unknown errors
export const TRANSIENT_COOLDOWN_MS = 30 * 1000;

// Hard cap for provider-reported rate limit cooldown (e.g. codex resets_at can be 5-6h)
export const MAX_RATE_LIMIT_COOLDOWN_MS = 30 * 60 * 1000;

// Cooldown durations (ms)
const COOLDOWN = {
  long: 2 * 60 * 1000,
  short: 5 * 1000,
};

/**
 * Unified error classification rules.
 * Checked top-to-bottom: text rules first (by order), then status rules.
 * Each rule: { text?, status?, cooldownMs?, backoff?, shouldFallback? }
 *   - text: substring match (case-insensitive) on error message
 *   - status: HTTP status code match
 *   - cooldownMs: fixed cooldown duration (ignored when shouldFallback is false)
 *   - backoff: true = use exponential backoff (rate limit)
 *   - shouldFallback: false = client/request error — do NOT rotate accounts or model-lock
 *     (default true when omitted)
 */
export const ERROR_RULES = [
  // --- Client/request errors: never rotate accounts (payload is identical on every account) ---
  // Grok CLI / cli-chat-proxy: "This model's maximum prompt length is 500000 but the request contains N tokens."
  { text: "maximum prompt length",    shouldFallback: false, cooldownMs: 0 },
  { text: "prompt length is",         shouldFallback: false, cooldownMs: 0 },
  { text: "context_length_exceeded",  shouldFallback: false, cooldownMs: 0 },
  { text: "context length exceeded",  shouldFallback: false, cooldownMs: 0 },
  { text: "maximum context length",   shouldFallback: false, cooldownMs: 0 },
  { text: "prompt is too long",       shouldFallback: false, cooldownMs: 0 },
  { text: "request contains", shouldFallback: false, cooldownMs: 0, requireAll: ["tokens", "maximum"] },

  // --- Text-based rules (checked first, order = priority) ---
  { provider: "codex", text: "model is not supported when using codex with a chatgpt account", cooldownMs: MAX_RATE_LIMIT_COOLDOWN_MS },
  // Intl gateway blocks affect the account/IP, so let the connection back off.
  { provider: "codebuddy-intl", text: "request illegal", backoff: true },
  { provider: "codebuddy-intl", text: "conversation id missing", backoff: true },
  // NVIDIA NIM returns 400 with "degraded" when specific model cluster is unhealthy.
  // Lock only the degraded model (modelScoped: true) without locking the API key.
  { provider: "nvidia", text: "degraded", cooldownMs: 15 * 60 * 1000, modelScoped: true },
  { text: "no credentials",           cooldownMs: COOLDOWN.long },
  { text: "request not allowed",      cooldownMs: COOLDOWN.short },
  { text: "improperly formed request", cooldownMs: COOLDOWN.long },
  // Grok free promo / spending (also handled specially for grok-cli disable)
  { text: "free-usage-exhausted",     cooldownMs: COOLDOWN.long },
  { text: "free usage exhausted",     cooldownMs: COOLDOWN.long },
  { text: "spending-limit",           cooldownMs: COOLDOWN.long },
  { text: "spending limit",           cooldownMs: COOLDOWN.long },
  { text: "rate limit",               backoff: true },
  { text: "too many requests",        backoff: true },
  // Groq reports a per-minute token quota (TPM) as HTTP 413 with its own
  // `rate_limit_exceeded` code in the body (#5981). Without these rules the 413
  // fell through to the request-scoped branch: no model lock, no backoff, so the
  // fallback strategy retried the same groq member first on every new request
  // for the whole quota window. The provider's own classification is authoritative.
  { text: "rate_limit_exceeded",      backoff: true },
  { text: "tokens per minute",        backoff: true },
  { text: "requests per minute",      backoff: true },
  // Canonical Gemini/OpenAI quota wording (#5982) — "quota exceeded" never
  // matches "You exceeded your current quota", so a quota error surfacing
  // through the all-accounts-locked 503 envelope only got the generic
  // transient cooldown instead of rate-limit backoff.
  { text: "exceeded your current quota", backoff: true },
  { text: "quota exceeded",           backoff: true },
  { text: "insufficient credit",      backoff: true },
  { text: "credit balance is too low", backoff: true },
  { text: "capacity",                 backoff: true },
  { text: "overloaded",               backoff: true },

  // --- Status-based rules (fallback when text doesn't match) ---
  { status: 401, cooldownMs: COOLDOWN.long },
  { status: 402, cooldownMs: COOLDOWN.long },
  { status: 403, cooldownMs: COOLDOWN.long },
  { status: 404, cooldownMs: COOLDOWN.long },
  { status: 429, backoff: true },
];

// Backward compat: COOLDOWN_MS object (used by index.js re-export)
export const COOLDOWN_MS = {
  unauthorized: COOLDOWN.long,
  paymentRequired: COOLDOWN.long,
  notFound: COOLDOWN.long,
  transient: TRANSIENT_COOLDOWN_MS,
  requestNotAllowed: COOLDOWN.short,
};
