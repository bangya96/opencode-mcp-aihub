// AI Hub live model discovery, tier resolution, and quota/balance status.
// Reads the user's AI Hub key from OPENCODE_MCP_AIHUB_KEY or the opencode config (JSONC).
// Security invariant: the API key is never logged, returned in tool output, written to disk,
// or interpolated into error messages.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { envGet } from './platform.mjs';

export const DEFAULT_AIHUB_URL = 'https://ai-hub.my';
export const MODELS_TTL_MS = 15 * 60_000;
export const STATUS_TTL_MS = 60_000;
export const FETCH_TIMEOUT_MS = 5_000;

const DEFAULT_RULES = JSON.parse(readFileSync(new URL('./tier-rules.json', import.meta.url), 'utf8'));
const ENV_REF_RE = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/;

/**
 * Strip // line comments, /* block comments, and trailing commas from JSONC text
 * while leaving string literals (such as "https://ai-hub.my/v1") intact.
 */
export function stripJsonc(text) {
  const s = String(text);
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && s[i + 1] === '/') {
      i += 2;
      while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i++;
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  // Remove trailing commas before } or ] outside strings.
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k++;
      if (out[k] === '}' || out[k] === ']') continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

export function parseJsonc(text) {
  return JSON.parse(stripJsonc(text));
}

/** Candidate paths for opencode's user config file (cross-platform). */
export function openCodeConfigPaths({ env = process.env, platform = process.platform, home = null } = {}) {
  const explicit = envGet('OPENCODE_CONFIG', env, platform);
  if (explicit) return [explicit];

  const paths = [];
  const xdg = envGet('XDG_CONFIG_HOME', env, platform);
  if (xdg) {
    paths.push(join(xdg, 'opencode', 'opencode.jsonc'), join(xdg, 'opencode', 'opencode.json'));
  }

  const userHome = home || (platform === 'win32' ? envGet('USERPROFILE', env, platform) : envGet('HOME', env, platform)) || homedir();
  if (userHome) {
    paths.push(join(userHome, '.config', 'opencode', 'opencode.jsonc'), join(userHome, '.config', 'opencode', 'opencode.json'));
  }

  if (platform === 'win32') {
    const appdata = envGet('APPDATA', env, platform);
    if (appdata) {
      paths.push(join(appdata, 'opencode', 'opencode.jsonc'), join(appdata, 'opencode', 'opencode.json'));
    }
  }
  return [...new Set(paths)];
}

export function findOpenCodeConfig(opts = {}) {
  for (const p of openCodeConfigPaths(opts)) {
    try {
      if (existsSync(p)) return p;
    } catch {
      // ignore inaccessible paths
    }
  }
  return null;
}

/**
 * Resolve the AI Hub API key from OPENCODE_MCP_AIHUB_KEY or provider["ai-hub"].options.apiKey
 * in opencode's config (supporting {env:VAR} substitution). Returns null when unavailable.
 */
export function readAiHubKey({ env = process.env, platform = process.platform, home = null } = {}) {
  const direct = envGet('OPENCODE_MCP_AIHUB_KEY', env, platform);
  if (direct && direct.trim()) return direct.trim();

  const configPath = findOpenCodeConfig({ env, platform, home });
  if (!configPath) return null;

  try {
    const parsed = parseJsonc(readFileSync(configPath, 'utf8'));
    const raw = parsed?.provider?.['ai-hub']?.options?.apiKey;
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const trimmed = raw.trim();
    const m = ENV_REF_RE.exec(trimmed);
    if (m) {
      const substituted = envGet(m[1], env, platform);
      return substituted && substituted.trim() ? substituted.trim() : null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

export function resolveBaseUrl({ env = process.env, platform = process.platform, baseUrl = null } = {}) {
  const raw = baseUrl || envGet('OPENCODE_MCP_AIHUB_URL', env, platform) || DEFAULT_AIHUB_URL;
  return String(raw).trim().replace(/\/+$/, '') || DEFAULT_AIHUB_URL;
}

/**
 * Load shipped tier rules and merge optional OPENCODE_MCP_TIERS_FILE override.
 * Never reads any implicit file from the opencode config directory.
 */
export function loadTierRules({ env = process.env, platform = process.platform } = {}) {
  const notes = [];
  const rules = {
    provider: DEFAULT_RULES.provider,
    max_per_tier: DEFAULT_RULES.max_per_tier,
    min_per_tier: DEFAULT_RULES.min_per_tier,
    exclude: [...DEFAULT_RULES.exclude],
    tiers: {
      high: [...DEFAULT_RULES.tiers.high],
      medium: [...DEFAULT_RULES.tiers.medium],
      low: [...DEFAULT_RULES.tiers.low],
    },
    static_fallback: {
      high: [...DEFAULT_RULES.static_fallback.high],
      medium: [...DEFAULT_RULES.static_fallback.medium],
      low: [...DEFAULT_RULES.static_fallback.low],
    },
  };

  const overridePath = envGet('OPENCODE_MCP_TIERS_FILE', env, platform);
  if (!overridePath) return { rules, notes };

  try {
    const raw = parseJsonc(readFileSync(overridePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      notes.push(`OPENCODE_MCP_TIERS_FILE must be a JSON object; using built-in rules`);
      return { rules, notes };
    }
    if (typeof raw.provider === 'string' && raw.provider.trim()) rules.provider = raw.provider.trim();
    if (Number.isInteger(raw.max_per_tier) && raw.max_per_tier > 0) rules.max_per_tier = raw.max_per_tier;
    if (Number.isInteger(raw.min_per_tier) && raw.min_per_tier >= 0) rules.min_per_tier = raw.min_per_tier;
    if (Array.isArray(raw.exclude)) rules.exclude = raw.exclude.filter((x) => typeof x === 'string');
    if (raw.tiers && typeof raw.tiers === 'object') {
      for (const t of ['high', 'medium', 'low']) {
        if (Array.isArray(raw.tiers[t])) rules.tiers[t] = raw.tiers[t].filter((x) => typeof x === 'string');
      }
    }
    if (raw.static_fallback && typeof raw.static_fallback === 'object') {
      for (const t of ['high', 'medium', 'low']) {
        if (Array.isArray(raw.static_fallback[t])) rules.static_fallback[t] = raw.static_fallback[t].filter((x) => typeof x === 'string');
      }
    }
  } catch (err) {
    notes.push(`could not load OPENCODE_MCP_TIERS_FILE (${err.code || err.name}); using built-in rules`);
  }
  return { rules, notes };
}

function versionTuple(alias, match) {
  const captured = match?.[1] || (alias.match(/\d+(?:\.\d+)*/) || [])[0] || '';
  if (!captured) return [];
  return captured.split('.').map((n) => Number(n));
}

function compareDesc(a, b) {
  const len = Math.max(a.ver.length, b.ver.length);
  for (let i = 0; i < len; i++) {
    const av = a.ver[i] ?? 0;
    const bv = b.ver[i] ?? 0;
    if (av !== bv) return bv - av;
  }
  return b.alias.localeCompare(a.alias);
}

function compilePatterns(list) {
  const out = [];
  for (const src of list) {
    try {
      out.push(new RegExp(src, 'i'));
    } catch {
      // ignore invalid regex from override
    }
  }
  return out;
}

/**
 * Pure deterministic tier resolver.
 * - Excludes aliases matching rules.exclude.
 * - Matches family patterns per tier (newest version first, 1 per pattern, up to max_per_tier).
 * - Cascades from adjacent tiers when a tier has fewer than min_per_tier models (e.g. Lite keys).
 * - Authorized aliases matching no tier pattern and not excluded go into `unclassified`.
 */
export function resolveTiers(aliases, rules = DEFAULT_RULES) {
  const provider = rules.provider || 'ai-hub';
  const maxPerTier = rules.max_per_tier ?? 6;
  const minPerTier = rules.min_per_tier ?? 3;
  const excludeRes = compilePatterns(rules.exclude || []);
  const tierRes = {
    high: compilePatterns(rules.tiers?.high || []),
    medium: compilePatterns(rules.tiers?.medium || []),
    low: compilePatterns(rules.tiers?.low || []),
  };
  const allTierRes = [...tierRes.high, ...tierRes.medium, ...tierRes.low];

  const unique = [...new Set(aliases.filter((a) => typeof a === 'string' && a.trim()))];
  const eligible = unique.filter((a) => !excludeRes.some((re) => re.test(a)));

  const used = new Set();
  const matched = { high: [], medium: [], low: [] };

  for (const tier of ['high', 'medium', 'low']) {
    for (const re of tierRes[tier]) {
      if (matched[tier].length >= maxPerTier) break;
      const hits = [];
      for (const alias of eligible) {
        if (used.has(alias)) continue;
        const m = re.exec(alias);
        if (m) hits.push({ alias, ver: versionTuple(alias, m) });
      }
      if (!hits.length) continue;
      hits.sort(compareDesc);
      const chosen = hits[0].alias;
      matched[tier].push(chosen);
      used.add(chosen);
    }
  }

  // Authorized, non-excluded aliases that match no pattern in any tier.
  const unclassified = eligible.filter((alias) => !allTierRes.some((re) => re.test(alias))).sort();

  // Cascade from adjacent tiers when a tier ends up with fewer than min_per_tier.
  const notes = [];
  const snap = { high: [...matched.high], medium: [...matched.medium], low: [...matched.low] };
  const cascadeOrder = { high: ['medium', 'low'], medium: ['low', 'high'], low: ['medium', 'high'] };
  const final = { high: [...snap.high], medium: [...snap.medium], low: [...snap.low] };

  for (const tier of ['high', 'medium', 'low']) {
    if (final[tier].length >= minPerTier) continue;
    const sources = [];
    for (const adj of cascadeOrder[tier]) {
      for (const alias of snap[adj]) {
        if (final[tier].length >= minPerTier) break;
        if (!final[tier].includes(alias)) {
          final[tier].push(alias);
          if (!sources.includes(adj)) sources.push(adj);
        }
      }
    }
    if (sources.length) {
      notes.push(`${tier} tier had fewer than ${minPerTier} matching models; backfilled from ${sources.join(', ')}`);
    }
  }

  const prefix = (list) => list.map((a) => (a.startsWith(`${provider}/`) ? a : `${provider}/${a}`));
  return {
    high: prefix(final.high),
    medium: prefix(final.medium),
    low: prefix(final.low),
    unclassified: prefix(unclassified),
    notes,
  };
}

/** Pick the worst window (highest numeric utilization) from a provider status entry. */
export function worstWindow(windows) {
  if (!Array.isArray(windows) || !windows.length) return null;
  let worst = null;
  for (const w of windows) {
    if (!w || typeof w !== 'object') continue;
    const u = Number(w.utilization);
    if (!Number.isFinite(u)) continue;
    if (!worst || u > worst.utilization) {
      worst = {
        name: typeof w.name === 'string' && w.name ? w.name : 'window',
        utilization: u,
        resets_at: typeof w.resets_at === 'string' && w.resets_at ? w.resets_at : null,
      };
    }
  }
  return worst;
}

export function formatWindowDetail(w) {
  if (!w) return '';
  const reset = w.resets_at ? `, resets ${w.resets_at}` : '';
  return ` (${w.name} ${Math.round(w.utilization)}%${reset})`;
}

export function normalizeFreeModels(account) {
  if (!account || account.kind !== 'personal' || !Array.isArray(account.free_models)) return [];
  const out = [];
  const seen = new Set();
  for (const m of account.free_models) {
    if (!m || typeof m.alias !== 'string' || !m.alias.trim()) continue;
    const alias = m.alias.trim();
    if (seen.has(alias)) continue;
    seen.add(alias);
    const rem = m.remaining_tokens === undefined || m.remaining_tokens === null
      ? null
      : Number.isFinite(Number(m.remaining_tokens)) ? Number(m.remaining_tokens) : null;
    out.push({
      alias,
      remaining_tokens: rem,
      free_end_at: typeof m.free_end_at === 'string' && m.free_end_at ? m.free_end_at : null,
    });
  }
  return out;
}

/** Summarize /v1/status payload for tool output and structuredContent. */
export function summarizeStatus(data) {
  if (!data || typeof data !== 'object') return { account: null, providers: [] };
  const a = data.account && typeof data.account === 'object' ? data.account : null;
  const account = a
    ? {
        kind: typeof a.kind === 'string' ? a.kind : 'unknown',
        ...(a.remaining_tokens !== undefined && { remaining_tokens: a.remaining_tokens }),
        ...(a.expires_at !== undefined && { expires_at: a.expires_at }),
        ...(a.kind === 'personal' && { free_models: normalizeFreeModels(a) }),
      }
    : null;
  const providers = [];
  if (data.providers && typeof data.providers === 'object' && !Array.isArray(data.providers)) {
    for (const [name, info] of Object.entries(data.providers)) {
      if (!info || typeof info !== 'object') continue;
      const w = worstWindow(info.windows);
      providers.push({
        name,
        status: typeof info.status === 'string' ? info.status : 'unknown',
        ...(w ? { window: w.name, utilization: w.utilization, resets_at: w.resets_at } : {}),
      });
    }
  }
  return { account, providers };
}

function safeErrorLabel(err) {
  if (!err) return 'request failed';
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'request timed out';
  if (err.code) return String(err.code);
  return 'network error';
}

/**
 * Create an AI Hub client with separate TTL caches for models (15 min) and status (60 s),
 * in-flight deduplication, and offline static fallback.
 */
export function createAiHub({
  fetchImpl = globalThis.fetch,
  env = process.env,
  platform = process.platform,
  home = null,
  baseUrl = null,
  now = Date.now,
  modelsTtlMs = MODELS_TTL_MS,
  statusTtlMs = STATUS_TTL_MS,
  timeoutMs = FETCH_TIMEOUT_MS,
} = {}) {
  let modelsCache = null; // { at, fetched_at, high, medium, low, unclassified, authorizedSet, notes, authorized_count }
  let modelsInflight = null;

  let publicCache = null; // { at, aliasProviders: Map<alias, provider> }
  let publicInflight = null;

  let statusCache = null; // { at, data }
  let statusInflight = null;

  const url = () => resolveBaseUrl({ env, platform, baseUrl });
  const key = () => readAiHubKey({ env, platform, home });

  async function fetchJson(endpoint, { authKey = null } = {}) {
    if (typeof fetchImpl !== 'function') return { ok: false, reason: 'fetch unavailable' };
    const headers = { Accept: 'application/json' };
    if (authKey) headers.Authorization = `Bearer ${authKey}`;
    try {
      const res = await fetchImpl(`${url()}${endpoint}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return { ok: false, status: res.status, reason: `HTTP ${res.status}` };
      const data = await res.json();
      return { ok: true, data };
    } catch (err) {
      return { ok: false, reason: safeErrorLabel(err) };
    }
  }

  async function fetchPublicCatalog({ refresh = false } = {}) {
    if (!refresh && publicCache && now() - publicCache.at <= modelsTtlMs) return publicCache.aliasProviders;
    if (!publicInflight) {
      publicInflight = (async () => {
        const res = await fetchJson('/public/models');
        if (!res.ok || !Array.isArray(res.data?.models)) return null;
        const map = new Map();
        for (const m of res.data.models) {
          if (m && typeof m.alias === 'string' && typeof m.provider === 'string' && m.provider) {
            map.set(m.alias, m.provider);
          }
        }
        publicCache = { at: now(), aliasProviders: map };
        return map;
      })().finally(() => {
        publicInflight = null;
      });
    }
    return publicInflight;
  }

  function staticResult(reason, rules, ruleNotes) {
    const provider = rules.provider || 'ai-hub';
    const prefix = (list) => list.map((a) => (a.startsWith(`${provider}/`) ? a : `${provider}/${a}`));
    const notes = [...ruleNotes, ...(reason ? [reason] : [])];
    return {
      high: prefix(rules.static_fallback.high || []),
      medium: prefix(rules.static_fallback.medium || []),
      low: prefix(rules.static_fallback.low || []),
      unclassified: [],
      source: 'static',
      fetched_at: null,
      authorized_count: 0,
      notes,
    };
  }

  async function getTiers({ refresh = false } = {}) {
    if (!refresh && modelsCache && now() - modelsCache.at <= modelsTtlMs) {
      return {
        high: [...modelsCache.high],
        medium: [...modelsCache.medium],
        low: [...modelsCache.low],
        unclassified: [...modelsCache.unclassified],
        source: 'cache',
        fetched_at: modelsCache.fetched_at,
        authorized_count: modelsCache.authorized_count,
        notes: [...modelsCache.notes],
      };
    }

    if (!modelsInflight) {
      modelsInflight = (async () => {
        const { rules, notes: ruleNotes } = loadTierRules({ env, platform });
        const apiKey = key();
        if (!apiKey) {
          if (modelsCache) {
            return {
              high: [...modelsCache.high],
              medium: [...modelsCache.medium],
              low: [...modelsCache.low],
              unclassified: [...modelsCache.unclassified],
              source: 'cache',
              fetched_at: modelsCache.fetched_at,
              authorized_count: modelsCache.authorized_count,
              notes: [...modelsCache.notes, 'live refresh skipped (no AI Hub API key); using cached tiers'],
            };
          }
          return staticResult('no AI Hub API key found; using static fallback pools', rules, ruleNotes);
        }

        const [v1Res, pubMap] = await Promise.all([
          fetchJson('/v1/models', { authKey: apiKey }),
          fetchPublicCatalog({ refresh }),
        ]);

        const ids = v1Res.ok && Array.isArray(v1Res.data?.data)
          ? v1Res.data.data.map((d) => d?.id).filter((id) => typeof id === 'string' && id.trim())
          : null;

        if (!ids || !ids.length) {
          const reason = !v1Res.ok ? `AI Hub /v1/models failed (${v1Res.reason})` : 'AI Hub /v1/models returned no models';
          if (modelsCache) {
            return {
              high: [...modelsCache.high],
              medium: [...modelsCache.medium],
              low: [...modelsCache.low],
              unclassified: [...modelsCache.unclassified],
              source: 'cache',
              fetched_at: modelsCache.fetched_at,
              authorized_count: modelsCache.authorized_count,
              notes: [...modelsCache.notes, `${reason}; using cached tiers`],
            };
          }
          return staticResult(`${reason}; using static fallback pools`, rules, ruleNotes);
        }

        const resolved = resolveTiers(ids, rules);
        const notes = [...ruleNotes, ...resolved.notes];
        if (!pubMap) notes.push('AI Hub /public/models unavailable; provider mapping incomplete');
        const fetched_at = new Date(now()).toISOString();
        const authorizedSet = new Set(ids);
        modelsCache = {
          at: now(),
          fetched_at,
          high: resolved.high,
          medium: resolved.medium,
          low: resolved.low,
          unclassified: resolved.unclassified,
          authorizedSet,
          authorized_count: authorizedSet.size,
          notes,
        };
        return {
          high: [...resolved.high],
          medium: [...resolved.medium],
          low: [...resolved.low],
          unclassified: [...resolved.unclassified],
          source: 'live',
          fetched_at,
          authorized_count: authorizedSet.size,
          notes: [...notes],
        };
      })().finally(() => {
        modelsInflight = null;
      });
    }
    return modelsInflight;
  }

  /**
   * Fetch GET {base}/v1/status with 60 s cache and in-flight dedupe.
   * Never throws; returns { data: object|null, source: 'live'|'cache'|'unavailable', note: string|null }.
   */
  async function getStatus({ refresh = false } = {}) {
    if (!refresh && statusCache && now() - statusCache.at <= statusTtlMs) {
      return { data: statusCache.data, source: 'cache', note: null };
    }
    if (!statusInflight) {
      statusInflight = (async () => {
        const apiKey = key();
        if (!apiKey) return { data: null, source: 'unavailable', note: 'status unavailable (no AI Hub API key)' };
        const res = await fetchJson('/v1/status', { authKey: apiKey });
        if (!res.ok) return { data: null, source: 'unavailable', note: `status unavailable (${res.reason})` };
        const d = res.data;
        if (!d || typeof d !== 'object' || Array.isArray(d) || (d.object !== 'status' && !d.account && !d.providers)) {
          return { data: null, source: 'unavailable', note: 'status unavailable (unexpected response format)' };
        }
        statusCache = { at: now(), data: d };
        return { data: d, source: 'live', note: null };
      })().finally(() => {
        statusInflight = null;
      });
    }
    return statusInflight;
  }

  function isAuthorized(modelId) {
    if (!modelsCache?.authorizedSet || typeof modelId !== 'string' || !modelId.startsWith('ai-hub/')) return false;
    return modelsCache.authorizedSet.has(modelId.slice('ai-hub/'.length));
  }

  async function ensureAuthorized(modelId) {
    if (typeof modelId !== 'string' || !modelId.startsWith('ai-hub/')) return false;
    if (!modelsCache) await getTiers();
    return isAuthorized(modelId);
  }

  function getProviderForModel(modelId) {
    if (!publicCache?.aliasProviders || typeof modelId !== 'string' || !modelId.startsWith('ai-hub/')) return null;
    return publicCache.aliasProviders.get(modelId.slice('ai-hub/'.length)) || null;
  }

  async function ensureProviderMap() {
    if (publicCache?.aliasProviders) return publicCache.aliasProviders;
    return (await fetchPublicCatalog()) || new Map();
  }

  return {
    getTiers,
    getStatus,
    isAuthorized,
    ensureAuthorized,
    getProviderForModel,
    ensureProviderMap,
  };
}
