import fs from "node:fs";
import path from "node:path";
import Link from "next/link";
import { cookies } from "next/headers";
import { getBranding } from "@/lib/branding";
import { getUsageStats, getChartData } from "@/lib/usageDb";
import { verifyDashboardAuthToken } from "@/lib/auth/dashboardSession";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import { getProviderIconSrc } from "@/shared/utils/providerIcon";
import Card from "@/shared/components/Card";
import LiveRefresh from "./LiveRefresh";

// Public index: a read-only usage board on the dashboard's glass design system.
// Content is the same aggregate the dashboard serves; every control is a link.
export const dynamic = "force-dynamic";

export async function generateMetadata() {
  const branding = await getBranding();
  return {
    title: `${branding.name} - Usage`,
    description: `${branding.name} live request, token and model usage.`,
    icons: { icon: branding.faviconUrl || "/favicon.svg" },
  };
}

const PERIODS = [
  { value: "today", label: "Today" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7D" },
  { value: "30d", label: "30D" },
  { value: "60d", label: "60D" },
  { value: "all", label: "All" },
];

// ?refresh=<sec> drives client-side live refresh (router.refresh, no reload).
const REFRESH_OPTIONS = [
  { value: 0, label: "Off", title: "Live refresh off" },
  { value: 15, label: "15s", title: "Refresh every 15 seconds" },
  { value: 30, label: "30s", title: "Refresh every 30 seconds" },
  { value: 60, label: "60s", title: "Refresh every 60 seconds" },
];
const DEFAULT_REFRESH = 15;

// Every nav link must carry period+group+refresh so toggles don't reset state.
function pageHref({ period, group, refresh, keySort, keyOrder }) {
  // refresh=0 must stay in the URL: a missing value means the default interval.
  const q = new URLSearchParams({ period, group, refresh: String(refresh) });
  if (keySort) {
    q.set("keySort", keySort);
    q.set("keyOrder", keyOrder);
  }
  return `/?${q.toString()}`;
}

const GROUPS = [
  { value: "models", label: "Models" },
  { value: "keys", label: "API keys" },
  { value: "providers", label: "Providers" },
];

const TOKEN = (n) => {
  const value = Number(n) || 0;
  if (value >= 1e9) return `${(value / 1e9).toFixed(1)}B`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  return String(value);
};
const MONEY = (n) => `$${(Number(n) || 0).toFixed(4)}`;
const NUM = (n) => (Number(n) || 0).toLocaleString("en-US");
const PCT = (part, whole) => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : "0%");

const tokensOf = (row) => (row?.promptTokens || 0) + (row?.completionTokens || 0);

// Same wording as the dashboard's timeAgo(), but this module is a server
// component and shared/utils/datetime.js is a client module.
const ago = (timestamp) => {
  const t = new Date(timestamp).getTime();
  if (!Number.isFinite(t)) return "Never";
  const diff = Math.floor((Date.now() - t) / 1000);
  if (diff < 60) return `${Math.max(0, diff)}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
};

// Sortable "Token usage by API key" columns. The page has no client JS, so
// sorting is just re-rendering with ?keySort=…&keyOrder=… like the period tabs.
const API_KEY_SORTS = {
  keyName: { defaultOrder: "asc", cmp: (a, b) => a.keyName.localeCompare(b.keyName) },
  requests: { defaultOrder: "desc", cmp: (a, b) => a.requests - b.requests },
  promptTokens: { defaultOrder: "desc", cmp: (a, b) => a.promptTokens - b.promptTokens },
  completionTokens: { defaultOrder: "desc", cmp: (a, b) => a.completionTokens - b.completionTokens },
  cachedTokens: { defaultOrder: "desc", cmp: (a, b) => a.cachedTokens - b.cachedTokens },
  totalTokens: { defaultOrder: "desc", cmp: (a, b) => a.totalTokens - b.totalTokens },
  cost: { defaultOrder: "desc", cmp: (a, b) => a.cost - b.cost },
  lastUsed: {
    defaultOrder: "desc",
    cmp: (a, b) => (a.lastUsed ? new Date(a.lastUsed).getTime() : -1) - (b.lastUsed ? new Date(b.lastUsed).getTime() : -1),
  },
};

function sortApiKeys(rows, sortBy, sortOrder) {
  const spec = API_KEY_SORTS[sortBy] || API_KEY_SORTS.totalTokens;
  const dir = sortOrder === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => spec.cmp(a, b) * dir);
}

function SortTh({ field, label, align = "right", nav }) {
  const active = nav.keySort === field;
  const nextOrder = active ? (nav.keyOrder === "desc" ? "asc" : "desc") : API_KEY_SORTS[field].defaultOrder;
  return (
    <th
      aria-sort={active ? (nav.keyOrder === "asc" ? "ascending" : "descending") : "none"}
      className={`px-3 py-2.5 font-medium ${align === "left" ? "pl-6 text-left" : "text-right"}`}
    >
      <Link
        href={pageHref({ ...nav, keySort: field, keyOrder: nextOrder })}
        prefetch={false}
        scroll={false}
        className={`inline-flex items-center gap-0.5 whitespace-nowrap rounded-md transition-colors hover:text-text-main ${active ? "text-text-main" : ""}`}
      >
        {label}
        {active && (
          <span className="material-symbols-outlined text-[14px] text-primary" aria-hidden="true">
            {nav.keyOrder === "asc" ? "arrow_upward" : "arrow_downward"}
          </span>
        )}
      </Link>
    </th>
  );
}

// Link-based twin of the dashboard's SegmentedControl.
function Segmented({ label, options, value, hrefFor }) {
  return (
    <nav aria-label={label} className="inline-flex max-w-full items-center overflow-x-auto rounded-full p-1 lg-inset">
      {options.map((option) => {
        const active = option.value === value;
        return (
          <Link
            key={option.value}
            href={hrefFor(option.value)}
            prefetch={false}
            scroll={false}
            aria-current={active ? "true" : undefined}
            title={option.title}
            className={`flex h-7 shrink-0 items-center rounded-full px-3 text-xs font-medium transition-colors ${
              active ? "lg-segment-active bg-white/90 text-text-main dark:bg-white/12" : "text-text-muted hover:text-text-main"
            }`}
          >
            {option.label}
          </Link>
        );
      })}
    </nav>
  );
}

// Requests-per-minute over the trailing 10 minutes — the "live" pulse the
// stats pipeline already computes but the board never rendered.
function ActivitySparkline({ buckets = [] }) {
  const max = Math.max(...buckets.map((b) => b.requests || 0), 0);
  if (!max) return null;
  const total = buckets.reduce((sum, b) => sum + (b.requests || 0), 0);
  return (
    <span className="ml-1 flex h-4 items-end gap-px" role="img" aria-label={`${total} requests in the last 10 minutes`} title={`${total} requests in the last 10 minutes`}>
      {buckets.map((b, i) => (
        <span key={i} className="w-1.5 rounded-[1px] bg-primary" style={{ height: `${Math.max(b.requests ? 12 : 0, ((b.requests || 0) / max) * 100)}%` }} />
      ))}
    </span>
  );
}

function rankRows(map, limit = 8) {
  return Object.entries(map || {})
    // The map key is the only identity for provider buckets, so keep it.
    .map(([name, row]) => ({ ...row, name, totalTokens: tokensOf(row) }))
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, limit);
}

// Icons live in /public/providers; check the file so a missing logo falls back
// to the brand initials instead of a broken image.
function providerIconFile(providerId) {
  const known = String(providerId || "").startsWith("openai-compatible-") ? "openai" : providerId;
  const src = getProviderIconSrc(known);
  if (!src) return null;
  try {
    return fs.existsSync(path.join(process.cwd(), "public", src)) ? src : null;
  } catch {
    return null;
  }
}

function ProviderMark({ providerId, size = 5 }) {
  const config = AI_PROVIDERS[providerId] || {};
  const src = providerIconFile(providerId);
  const cls = `shrink-0 rounded object-contain ${size === 5 ? "size-5" : "size-4"}`;
  if (src) return <img src={src} alt="" className={cls} loading="lazy" />;
  const initials = config.textIcon || (providerId || "?").slice(0, 2).toUpperCase();
  return (
    <span
      className={`flex shrink-0 items-center justify-center rounded text-[9px] font-bold ${size === 5 ? "size-5" : "size-4 text-[8px]"}`}
      style={{ backgroundColor: `${config.color || "#6b7280"}22`, color: config.color || "#6b7280" }}
    >
      {initials}
    </span>
  );
}

function Panel({ title, hint, action, children, className = "" }) {
  return (
    <Card padding="none" className={`min-w-0 overflow-hidden ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-6 pb-3 pt-5">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-text-main">{title}</h2>
          {hint ? <p className="mt-0.5 text-xs text-text-muted">{hint}</p> : null}
        </div>
        {action}
      </div>
      {children}
    </Card>
  );
}

function Stat({ label, value, sub, title }) {
  return (
    <div className="min-w-0 rounded-[14px] px-4 py-3 lg-inset">
      <dt className="truncate text-xs text-text-muted">{label}</dt>
      <dd className="mt-0.5 truncate text-lg font-semibold tabular-nums text-text-main" title={title}>{value}</dd>
      {sub ? <dd className="truncate text-xs text-text-muted">{sub}</dd> : null}
    </div>
  );
}

// Plain HTML bars: they keep one size and crisp type at every page width.
function UsageChart({ buckets }) {
  const rows = buckets || [];
  const maxTokens = Math.max(0, ...rows.map((r) => r.tokens || 0));
  if (!maxTokens) {
    return <p className="flex h-56 items-center justify-center text-sm text-text-muted">No traffic in this period yet.</p>;
  }
  const labelEvery = Math.max(1, Math.ceil(rows.length / 7));
  return (
    <div className="flex gap-3">
      <div className="min-w-0 flex-1">
        <div className="relative h-56" role="img" aria-label={`Tokens over time, peak ${TOKEN(maxTokens)}`}>
          {[0, 50, 100].map((top) => (
            <div key={top} className="absolute inset-x-0 border-t border-border-subtle" style={{ top: `${top}%` }} />
          ))}
          <div className="absolute inset-0 flex items-end">
            {rows.map((row, i) => (
              <div
                key={`${row.label}-${i}`}
                className="group flex h-full flex-1 items-end justify-center rounded-t-[6px] hover:bg-surface-2"
                title={`${row.label}: ${TOKEN(row.tokens)} tokens, ${NUM(row.requests)} requests, ${MONEY(row.cost)}`}
              >
                <div
                  className="w-[72%] max-w-7 rounded-t-[5px] bg-primary transition-colors group-hover:bg-primary-hover"
                  style={{ height: row.tokens > 0 ? `max(3px, ${(row.tokens / maxTokens) * 100}%)` : 0 }}
                />
              </div>
            ))}
          </div>
        </div>
        <div className="mt-2 flex text-xs tabular-nums text-text-muted" aria-hidden="true">
          {rows.map((row, i) => (
            <span key={`${row.label}-${i}`} className="flex min-w-0 flex-1 justify-center overflow-visible whitespace-nowrap">
              {i % labelEvery === 0 ? <span className={i % (labelEvery * 2) ? "hidden sm:inline" : ""}>{row.label}</span> : null}
            </span>
          ))}
        </div>
      </div>
      <div className="flex h-56 shrink-0 flex-col justify-between text-right text-xs leading-none tabular-nums text-text-muted" aria-hidden="true">
        <span>{TOKEN(maxTokens)}</span>
        <span>{TOKEN(Math.round(maxTokens / 2))}</span>
        <span>0</span>
      </div>
    </div>
  );
}

function ShareBar({ share, className = "" }) {
  return (
    <div className={`h-1.5 overflow-hidden rounded-full bg-surface-2 ${className}`}>
      <div className="h-full rounded-full bg-primary" style={{ width: `${Math.max(2, share * 100)}%` }} />
    </div>
  );
}

function Leaderboard({ rows, group, total }) {
  if (!rows.length) return <p className="px-6 pb-6 text-sm text-text-muted">Nothing recorded for this period.</p>;
  return (
    <ol className="px-3 pb-3">
      {rows.map((row, i) => {
        const providerId = group === "models" ? row.provider || row.name : row.name;
        const label = group === "keys" ? row.keyName : row.rawModel || row.name;
        return (
          <li key={`${group}-${row.name}`} className="flex items-center gap-3 rounded-[12px] px-3 py-2.5 transition-colors hover:bg-surface-2">
            <span className={`w-5 shrink-0 text-center text-sm font-semibold tabular-nums ${i < 3 ? "text-text-main" : "text-text-muted"}`}>
              {i + 1}
            </span>
            {group === "keys" ? (
              <span className="material-symbols-outlined shrink-0 text-[20px] text-text-muted" aria-hidden="true">vpn_key</span>
            ) : (
              <ProviderMark providerId={providerId} />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-3">
                <span className="truncate text-sm font-medium text-text-main" title={label}>{label}</span>
                <span className="shrink-0 text-sm font-semibold tabular-nums text-text-main">{TOKEN(row.totalTokens)}</span>
              </div>
              <div className="mt-1.5 flex items-center gap-3 text-xs tabular-nums text-text-muted">
                <ShareBar share={total > 0 ? row.totalTokens / total : 0} className="flex-1" />
                <span className="w-11 shrink-0 text-right">{PCT(row.totalTokens, total)}</span>
                <span className="w-16 shrink-0 text-right">{NUM(row.requests)} req</span>
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function ActiveSessions({ keys }) {
  if (!keys.length) {
    return <p className="px-6 pb-6 text-sm text-text-muted">No requests running right now.</p>;
  }
  return (
    <ul className="flex flex-col gap-2 px-4 pb-4">
      {keys.slice(0, 10).map((key, i) => {
        const models = (key.models || []).map((m) => `${m.model}${m.count > 1 ? ` ×${m.count}` : ""}`).join(", ");
        return (
          <li key={`${key.apiKeyMasked || key.keyName}-${i}`} className="rounded-[14px] px-3.5 py-2.5 lg-inset">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="flex items-center gap-2 text-sm font-medium text-text-main">
                  <span className="pulse-dot size-1.5 shrink-0 rounded-full bg-success" />
                  <span className="truncate" title={key.keyName}>{key.keyName}</span>
                </p>
                <p className="truncate pl-3.5 text-xs text-text-muted" title={models}>{models}</p>
              </div>
              <span className="shrink-0 rounded-full bg-primary/15 px-2 py-0.5 text-xs font-semibold tabular-nums text-text-main">
                {key.count}
              </span>
            </div>
            {/* In-flight requests have no duration signal, so the sweep is indeterminate. */}
            <div className="progress-track mt-2 h-0.5 overflow-hidden rounded-full bg-surface-2" />
          </li>
        );
      })}
    </ul>
  );
}

function RecentRequests({ rows }) {
  if (!rows.length) return <p className="px-6 pb-6 text-sm text-text-muted">No requests recorded yet.</p>;
  return (
    <ul className="max-h-[380px] overflow-y-auto px-3 pb-3">
      {rows.map((row, i) => {
        const ok = !row.status || row.status === "ok" || row.status === "success";
        return (
          <li key={`${row.timestamp}-${i}`} className="flex items-center gap-3 rounded-[12px] px-3 py-2 transition-colors hover:bg-surface-2">
            <span className={`size-1.5 shrink-0 rounded-full ${ok ? "bg-success" : "bg-danger"}`} role="img" aria-label={ok ? "Succeeded" : "Failed"} />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm text-text-main" title={row.model}>{row.model}</p>
              {row.apiKeyName ? <p className="truncate text-xs text-text-muted">{row.apiKeyName}</p> : null}
            </div>
            <div className="shrink-0 text-right text-xs tabular-nums text-text-muted">
              <p className="text-text-main">{TOKEN(row.promptTokens)} in, {TOKEN(row.completionTokens)} out</p>
              <p>{row.timestamp ? ago(row.timestamp) : "Unknown time"}</p>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function KeyCells({ row, total, detail = false }) {
  const cell = `px-3 text-right tabular-nums text-text-muted ${detail ? "py-1.5" : "py-3"}`;
  return (
    <>
      <td className={cell}>{NUM(row.requests)}</td>
      <td className={cell}>{TOKEN(row.promptTokens)}</td>
      <td className={cell}>{TOKEN(row.completionTokens)}</td>
      <td className={cell}>{TOKEN(row.cachedTokens)}</td>
      <td className={`${cell} text-text-main! ${detail ? "" : "font-semibold"}`}>{TOKEN(row.totalTokens)}</td>
      <td className={cell}>{MONEY(row.cost)}</td>
      <td className={`${cell} whitespace-nowrap`}>{row.lastUsed ? ago(row.lastUsed) : "Never"}</td>
      <td className={`${cell} pr-6`}>
        <div className="flex items-center justify-end gap-2.5">
          {detail ? null : <ShareBar share={total > 0 ? row.totalTokens / total : 0} className="w-16" />}
          <span className="w-11">{PCT(row.totalTokens, total)}</span>
        </div>
      </td>
    </>
  );
}

function ApiKeyTable({ rows, total, nav }) {
  if (!rows.length) return <p className="px-6 pb-6 text-sm text-text-muted">No API key traffic in this period.</p>;
  return (
    <div className="overflow-x-auto pb-2">
      <table className="w-full min-w-[860px] border-collapse text-sm">
        <thead>
          <tr className="border-y border-border-subtle bg-surface-2/50 text-xs text-text-muted">
            <SortTh field="keyName" label="API key" align="left" nav={nav} />
            <SortTh field="requests" label="Requests" nav={nav} />
            <SortTh field="promptTokens" label="Input" nav={nav} />
            <SortTh field="completionTokens" label="Output" nav={nav} />
            <SortTh field="cachedTokens" label="Cached" nav={nav} />
            <SortTh field="totalTokens" label="Total" nav={nav} />
            <SortTh field="cost" label="Cost" nav={nav} />
            <SortTh field="lastUsed" label="Last used" nav={nav} />
            <th className="px-3 py-2.5 pr-6 text-right font-medium">Share</th>
          </tr>
        </thead>
        {rows.map((row, i) => {
          const expandable = row.models.length > 1;
          const toggleId = `keyrow-${i}`;
          return (
            <tbody key={row.keyName} className="border-b border-border-subtle last:border-0">
              <tr className="key-row relative transition-colors hover:bg-surface-2">
                <td className="max-w-[260px] py-3 pl-6 pr-3 font-medium text-text-main">
                  {/* Hidden checkbox + stretched label toggles the whole row without client JS. */}
                  {expandable ? <input type="checkbox" id={toggleId} className="key-toggle" aria-label={`Show models used by ${row.keyName}`} /> : null}
                  <span className="flex items-center gap-1.5">
                    <span className={`key-chevron material-symbols-outlined text-[18px] text-text-muted ${expandable ? "" : "invisible"}`} aria-hidden="true">
                      chevron_right
                    </span>
                    <span className="truncate" title={row.keyName}>{row.keyName}</span>
                  </span>
                  {expandable ? <label htmlFor={toggleId} className="absolute inset-0 cursor-pointer" aria-hidden="true" /> : null}
                </td>
                <KeyCells row={row} total={total} />
              </tr>
              {expandable
                ? row.models.map((m) => (
                    <tr key={m.model} className="key-detail bg-surface-2/50 text-xs">
                      <td className="max-w-[260px] truncate py-1.5 pl-12 pr-3 text-text-muted" title={m.model}>{m.model}</td>
                      <KeyCells row={m} total={row.totalTokens} detail />
                    </tr>
                  ))
                : null}
            </tbody>
          );
        })}
      </table>
    </div>
  );
}

export default async function IndexPage({ searchParams }) {
  const params = await searchParams;
  const period = PERIODS.some((p) => p.value === params?.period) ? params.period : "today";
  const group = GROUPS.some((g) => g.value === params?.group) ? params.group : "models";
  const keySort = API_KEY_SORTS[params?.keySort] ? params.keySort : "totalTokens";
  const keyOrder = params?.keyOrder === "asc" ? "asc" : "desc";
  const refresh = REFRESH_OPTIONS.some((r) => String(r.value) === params?.refresh) ? Number(params.refresh) : DEFAULT_REFRESH;

  const cookieStore = await cookies();
  const authed = await verifyDashboardAuthToken(cookieStore.get("auth_token")?.value);

  const branding = await getBranding();
  const [stats, chart] = await Promise.all([getUsageStats(period), getChartData(period)]);

  const models = rankRows(stats.byModel);
  const providers = rankRows(stats.byProvider);
  const groupTotal = (map) => Object.values(map || {}).reduce((sum, r) => sum + tokensOf(r), 0);

  // The aggregate map is per (key, model, provider); the board ranks keys alone.
  const keyTotals = new Map();
  for (const row of Object.values(stats.byApiKey || {})) {
    const name = row.keyName || "Unknown key";
    const prev = keyTotals.get(name) || { keyName: name, requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, lastUsed: null, models: new Map() };
    prev.requests += row.requests || 0;
    prev.promptTokens += row.promptTokens || 0;
    prev.completionTokens += row.completionTokens || 0;
    prev.cachedTokens += row.cachedTokens || 0;
    prev.cost += row.cost || 0;
    if (row.lastUsed && (!prev.lastUsed || new Date(row.lastUsed) > new Date(prev.lastUsed))) prev.lastUsed = row.lastUsed;
    // Per-model stats for the expandable detail row: label matches the
    // leaderboard ("model (provider)"), values sorted by tokens below.
    {
      const mKey = row.rawModel ? (row.provider ? `${row.rawModel} (${row.provider})` : row.rawModel) : (row.provider || "Unknown");
      const m = prev.models.get(mKey) || { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, lastUsed: null };
      m.requests += row.requests || 0;
      m.promptTokens += row.promptTokens || 0;
      m.completionTokens += row.completionTokens || 0;
      m.cachedTokens += row.cachedTokens || 0;
      m.cost += row.cost || 0;
      if (row.lastUsed && (!m.lastUsed || new Date(row.lastUsed) > new Date(m.lastUsed))) m.lastUsed = row.lastUsed;
      prev.models.set(mKey, m);
    }
    keyTotals.set(name, prev);
  }
  const apiKeys = sortApiKeys(
    [...keyTotals.values()].map((row) => ({
      ...row,
      name: row.keyName,
      totalTokens: tokensOf(row),
      models: [...row.models.entries()]
        .map(([model, m]) => ({ model, ...m, totalTokens: tokensOf(m) }))
        .sort((a, b) => b.totalTokens - a.totalTokens),
    })),
    keySort,
    keyOrder
  );

  const activeKeys = stats.activeByApiKey || [];
  const activeCount = activeKeys.reduce((sum, k) => sum + (k.count || 0), 0);
  const totalTokens = (stats.totalPromptTokens || 0) + (stats.totalCompletionTokens || 0);
  const recent = stats.recentRequests || [];
  const periodLabel = PERIODS.find((p) => p.value === period)?.label || period;
  const leaderboard = group === "models" ? models : group === "keys" ? apiKeys.slice(0, 8) : providers;
  const leaderboardTotal =
    group === "models" ? groupTotal(stats.byModel) : group === "keys" ? apiKeys.reduce((s, r) => s + r.totalTokens, 0) : groupTotal(stats.byProvider);

  const nav = { period, group, refresh, keySort, keyOrder };

  return (
    <div className="lg-stage lg-app-shell min-h-dvh overflow-clip bg-bg text-text-main">
      {/* Row accordion and live-activity motion; :has() keeps the page free of client state. */}
      <style>{`
        .key-toggle { position: absolute; width: 1px; height: 1px; opacity: 0; }
        .key-detail { display: none; }
        .key-chevron { transition: transform 0.2s ease; }
        tbody:has(.key-toggle:checked) .key-detail { display: table-row; }
        tbody:has(.key-toggle:checked) .key-chevron { transform: rotate(90deg); }
        .key-row:has(.key-toggle:focus-visible) { outline: 2px solid var(--color-primary); outline-offset: -2px; }
        .pulse-dot { animation: pulse-ring 1.6s ease-out infinite; }
        @keyframes pulse-ring {
          0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--color-success) 55%, transparent); }
          70%, 100% { box-shadow: 0 0 0 5px transparent; }
        }
        .progress-track::after {
          content: "";
          display: block;
          height: 100%;
          width: 38%;
          border-radius: 9999px;
          background: var(--color-primary);
          animation: progress-sweep 1.4s ease-in-out infinite;
        }
        @keyframes progress-sweep {
          0% { transform: translateX(-110%); }
          100% { transform: translateX(380%); }
        }
        @media (prefers-reduced-motion: reduce) {
          .pulse-dot, .progress-track::after { animation: none; }
          .progress-track::after { width: 100%; opacity: 0.35; }
        }
      `}</style>
      <div className="mx-auto flex max-w-6xl flex-col gap-5 px-4 py-4 sm:px-6 sm:py-6">
        <header className="lg-glass sticky top-3 z-20 flex items-center justify-between gap-3 rounded-full py-2 pl-3 pr-2">
          <Link href="/" prefetch={false} className="flex min-w-0 items-center gap-2.5 rounded-full">
            {branding.logoUrl ? (
              <img src={branding.logoUrl} alt="" className="h-8 w-auto shrink-0 object-contain" />
            ) : (
              <span className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-gradient-to-br from-brand-500 to-brand-700 text-white">
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">hub</span>
              </span>
            )}
            <span className="truncate text-sm font-semibold">{branding.name}</span>
          </Link>
          <nav aria-label="Main" className="flex shrink-0 items-center gap-1">
            <a
              href="https://github.com/khalidinsan/9router#readme"
              target="_blank"
              rel="noopener noreferrer"
              className="hidden h-9 items-center rounded-full px-3.5 text-sm font-medium text-text-muted transition-colors hover:bg-surface-2 hover:text-text-main sm:flex"
            >
              Docs
            </a>
            <Link
              href={authed ? "/dashboard" : "/login"}
              prefetch={false}
              className="flex h-9 items-center rounded-full bg-primary px-4 text-sm font-semibold text-on-primary transition-colors hover:bg-primary-hover"
            >
              {authed ? "Dashboard" : "Login"}
            </Link>
          </nav>
        </header>

        <div className="flex flex-col gap-4 pt-4 md:flex-row md:items-end md:justify-between">
          <div>
            <h1 className="text-3xl font-semibold">Usage</h1>
            <p className="mt-1.5 flex items-center gap-2 text-sm text-text-muted">
              <span className={`size-2 rounded-full ${activeCount > 0 ? "pulse-dot bg-success" : "bg-text-subtle"}`} />
              {activeCount > 0 ? `${NUM(activeCount)} running now` : "No requests running"}
              <ActivitySparkline buckets={stats.last10Minutes} />
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <Segmented label="Period" options={PERIODS} value={period} hrefFor={(value) => pageHref({ ...nav, period: value })} />
            <div className="flex items-center gap-2 text-xs text-text-muted">
              <LiveRefresh seconds={refresh} />
              <span>Refresh</span>
              <Segmented label="Live refresh" options={REFRESH_OPTIONS} value={refresh} hrefFor={(value) => pageHref({ ...nav, refresh: value })} />
            </div>
          </div>
        </div>

        <Card padding="none" className="p-5 sm:p-6">
          <div className="mb-6">
            <p className="text-sm text-text-muted">Total tokens</p>
            <p className="mt-1 text-4xl font-semibold tabular-nums sm:text-5xl" title={NUM(totalTokens)}>{TOKEN(totalTokens)}</p>
          </div>
          <UsageChart buckets={chart} />
          <dl className="mt-6 grid grid-cols-2 gap-3 lg:grid-cols-5">
            <Stat label="Requests" value={NUM(stats.totalRequests)} sub="All providers" />
            <Stat label="Input tokens" value={TOKEN(stats.totalPromptTokens)} title={NUM(stats.totalPromptTokens)} sub={`${TOKEN(stats.totalCachedTokens)} cached (${PCT(stats.totalCachedTokens, stats.totalPromptTokens)})`} />
            <Stat label="Output tokens" value={TOKEN(stats.totalCompletionTokens)} title={NUM(stats.totalCompletionTokens)} />
            <Stat label="Cost" value={MONEY(stats.totalCost)} sub="Estimated" />
            <Stat label="Active sessions" value={NUM(activeCount)} sub={`${activeKeys.length} ${activeKeys.length === 1 ? "key" : "keys"} live`} />
          </dl>
        </Card>

        <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
          <div className="flex min-w-0 flex-col gap-5">
            <Panel
              title="Leaderboard"
              hint="Ranked by total tokens"
              action={<Segmented label="Leaderboard group" options={GROUPS} value={group} hrefFor={(value) => pageHref({ ...nav, group: value })} />}
            >
              <Leaderboard rows={leaderboard} group={group} total={leaderboardTotal} />
            </Panel>
            <Panel title="Active sessions">
              <ActiveSessions keys={activeKeys} />
            </Panel>
          </div>
          <Panel title="Recent requests">
            <RecentRequests rows={recent} />
          </Panel>
        </div>

        <Panel title="Usage by API key" hint={`${apiKeys.length} ${apiKeys.length === 1 ? "key" : "keys"} in this period (${periodLabel})`}>
          <ApiKeyTable rows={apiKeys} total={totalTokens} nav={nav} />
        </Panel>

        <footer className="flex flex-col gap-1 px-2 py-4 text-xs text-text-muted sm:flex-row sm:items-center sm:justify-between">
          <span>{branding.name}</span>
          <span>
            Built on{" "}
            <a href="https://github.com/decolua/9router" target="_blank" rel="noopener noreferrer" className="text-text-main underline underline-offset-2 hover:text-primary">
              9Router by decolua
            </a>
            , developed by{" "}
            <a href="https://khalid.id" target="_blank" rel="noopener noreferrer" className="text-text-main underline underline-offset-2 hover:text-primary">
              Khalid Insan
            </a>
          </span>
        </footer>
      </div>
    </div>
  );
}
