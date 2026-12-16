// The opencode model catalogue (`opencode models`), cached, plus AI Hub tier resolution,
// OPENCODE_CONFIG_CONTENT injection tracking, personal balance fail-fast, and exhausted-provider demotion.

import { ValidationError } from './contracts.mjs';
import { worstWindow, formatWindowDetail, summarizeStatus, normalizeFreeModels } from './aihub.mjs';

const TTL_MS = 5 * 60_000;
const MODEL_LINE = /^[\w.-]+\/\S+$/;
const BUDGET_EXHAUSTED_MESSAGE = 'AI Hub balance is empty or expired. Top up at https://ai-hub.my/user/topup/';

export function parseModelList(stdout) {
  return [...new Set(String(stdout).split(/\r?\n/).map((l) => l.trim()).filter((l) => MODEL_LINE.test(l)))];
}

/**
 * getLaunch(): async, returns the opencode launch spec or throws.
 * probeOpenCode(kind, {launch, timeout_ms, provider}) -> {exit_code, stdout, stderr, timed_out?}
 * aihub: optional client from createAiHub()
 */
export function createModels({ getLaunch, probeOpenCode, aihub = null, now = Date.now }) {
  const cache = new Map(); // provider|'' -> {at, models}
  const inflight = new Map();

  async function list({ provider, refresh = false } = {}) {
    const key = provider || '';
    const hit = cache.get(key);
    if (!refresh && hit && now() - hit.at <= TTL_MS) return hit.models;
    if (!inflight.has(key)) {
      // Concurrent `opencode models` invocations can fail; share one read (v1 lesson).
      inflight.set(
        key,
        (async () => {
          const r = await probeOpenCode('models', { launch: await getLaunch(), timeout_ms: 60_000, provider });
          if (r.exit_code !== 0) {
            const tail = `${r.stderr || ''}`.trim().split(/\r?\n/).slice(-2).join(' | ');
            throw new Error(`\`opencode models\` failed (exit ${r.exit_code})${tail ? `: ${tail.slice(0, 300)}` : ''}`);
          }
          const models = parseModelList(r.stdout);
          cache.set(key, { at: now(), models });
          return models;
        })().finally(() => inflight.delete(key)),
      );
    }
    return inflight.get(key);
  }

  /**
   * Resolve High / Medium / Low AI Hub tiers and status summary for `opencode_models({ tiers: true })`.
   */
  async function tiers({ refresh = false } = {}) {
    if (!aihub) {
      throw new ValidationError('AI Hub tier discovery is not configured on this server', 'model_unavailable');
    }
    const [tierRes, statusRes] = await Promise.all([
      aihub.getTiers({ refresh }),
      aihub.getStatus({ refresh }),
    ]);
    const notes = [...(tierRes.notes || [])];
    if (statusRes?.note) notes.push(statusRes.note);

    let high = [...tierRes.high];
    let medium = [...tierRes.medium];
    let low = [...tierRes.low];

    // When offline/static, filter fallback pools against configured `opencode models` if readable.
    if (tierRes.source === 'static') {
      try {
        const catalogue = new Set(await list({ refresh }));
        const filterStatic = (pool) => pool.filter((m) => catalogue.has(m));
        const fh = filterStatic(high);
        const fm = filterStatic(medium);
        const fl = filterStatic(low);
        if (fh.length || fm.length || fl.length) {
          high = fh;
          medium = fm;
          low = fl;
        }
      } catch {
        // leave static pools as-is when `opencode models` cannot be read
      }
    }

    const { account, providers } = summarizeStatus(statusRes?.data);
    return {
      high,
      medium,
      low,
      unclassified: [...(tierRes.unclassified || [])],
      source: tierRes.source,
      fetched_at: tierRes.fetched_at,
      authorized_count: tierRes.authorized_count ?? 0,
      status_source: statusRes?.source || 'unavailable',
      account,
      providers,
      notes,
    };
  }

  /**
   * Resolve [request.model, ...request.fallback_models, ...tier_pool] against opencode models
   * and AI Hub live authorization/status.
   * Returns {model, fallback_models, inject_models, notes}.
   * Throws budget_exhausted on personal 0 balance, or model_unavailable when no candidates remain.
   */
  async function candidates(request) {
    const notes = [];
    const requested = [];
    if (request.model) requested.push(request.model);
    if (request.fallback_models?.length) requested.push(...request.fallback_models);

    if (request.tier) {
      if (!aihub) {
        throw new ValidationError('AI Hub tier discovery is not configured on this server', 'model_unavailable');
      }
      const tierRes = await aihub.getTiers();
      const pool = tierRes[request.tier] || [];
      requested.push(...pool);
      if (tierRes.notes?.length) notes.push(...tierRes.notes);
    }

    const deduped = [...new Set(requested)];
    const hasAiHub = Boolean(request.tier) || deduped.some((m) => m.startsWith('ai-hub/'));

    // Check personal balance fail-fast / free-model fallback and provider quota status for AI Hub candidates.
    let statusRes = null;
    let personalEmpty = false;
    let freeList = [];
    if (aihub && hasAiHub) {
      statusRes = await aihub.getStatus();
      const acc = statusRes?.data?.account;
      if (acc && acc.kind === 'personal' && acc.remaining_tokens === 0) {
        personalEmpty = true;
        freeList = normalizeFreeModels(acc).map((m) => (m.alias.startsWith('ai-hub/') ? m.alias : `ai-hub/${m.alias}`));
      }
    }

    let catalogue = null;
    try {
      catalogue = new Set(await list());
    } catch (err) {
      notes.push(`catalogue unavailable (${err.message}); model ids not validated`);
    }

    async function resolveAvailable(pool) {
      const inject = [];
      if (catalogue) {
        const ok = [];
        const miss = [];
        for (const m of pool) {
          if (catalogue.has(m)) {
            ok.push(m);
          } else if (aihub && m.startsWith('ai-hub/') && (await aihub.ensureAuthorized(m))) {
            ok.push(m);
            inject.push(m);
          } else {
            miss.push(m);
          }
        }
        return { kept: ok, missing: miss, inject };
      }
      if (aihub) {
        for (const m of pool) {
          if (m.startsWith('ai-hub/') && aihub.isAuthorized(m)) inject.push(m);
        }
      }
      return { kept: [...pool], missing: [], inject };
    }

    let kept = [];
    let inject_models = [];
    if (personalEmpty) {
      const freeSet = new Set(freeList);
      const inChainFree = deduped.filter((m) => freeSet.has(m));
      if (inChainFree.length) {
        const res = await resolveAvailable(inChainFree);
        kept = res.kept;
        inject_models = res.inject;
        if (res.missing.length) notes.push(`skipped (not in catalogue): ${res.missing.join(', ')}`);
      }
      if (!kept.length && request.tier && freeList.length) {
        const res = await resolveAvailable(freeList);
        kept = res.kept;
        inject_models = res.inject;
        if (res.missing.length) notes.push(`skipped (not in catalogue): ${res.missing.join(', ')}`);
      }
      if (kept.length) {
        notes.push(`paid balance is empty; using free models only: ${kept.join(', ')}`);
      } else {
        const suffix = freeList.length ? ` Free models available now: ${freeList.join(', ')}.` : '';
        throw new ValidationError(`${BUDGET_EXHAUSTED_MESSAGE}${suffix}`, 'budget_exhausted');
      }
    } else {
      const res = await resolveAvailable(deduped);
      kept = res.kept;
      inject_models = res.inject;
      if (!kept.length) {
        const msg = catalogue
          ? `None of the requested models exist in the opencode catalogue: ${deduped.join(', ')}. See opencode_models.`
          : 'No candidate models resolved for this request. See opencode_models.';
        throw new ValidationError(msg, 'model_unavailable');
      }
      if (res.missing.length) notes.push(`skipped (not in catalogue): ${res.missing.join(', ')}`);
    }

    // Demote candidates whose AI Hub provider is exhausted (never drop them).
    // Respect an explicit single-model choice with no tier.
    const isSingleExplicit = Boolean(request.model && !request.tier && !(request.fallback_models?.length));
    const providers = statusRes?.data?.providers;
    let ordered = kept;
    if (!isSingleExplicit && aihub && providers && typeof providers === 'object' && kept.some((m) => m.startsWith('ai-hub/'))) {
      const anyExhausted = Object.values(providers).some((p) => p && p.status === 'exhausted');
      if (anyExhausted) {
        const providerMap = await aihub.ensureProviderMap();
        const healthy = [];
        const demoted = [];
        for (const m of kept) {
          const providerName = m.startsWith('ai-hub/') ? providerMap.get(m.slice('ai-hub/'.length)) : null;
          const info = providerName ? providers[providerName] : null;
          if (info && info.status === 'exhausted') {
            demoted.push(m);
            const detail = formatWindowDetail(worstWindow(info.windows));
            notes.push(`demoted ${m}: ${providerName} quota exhausted${detail}`);
          } else {
            healthy.push(m);
          }
        }
        ordered = [...healthy, ...demoted];
      }
    }

    return { model: ordered[0], fallback_models: ordered.slice(1), inject_models, notes };
  }

  return { list, tiers, candidates };
}
