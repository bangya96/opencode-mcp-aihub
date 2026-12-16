// Offline tests for AI Hub discovery, tier resolution, /v1/status quota & balance awareness,
// OPENCODE_CONFIG_CONTENT injection, doctor checks, and secret-leakage prevention.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  stripJsonc,
  parseJsonc,
  openCodeConfigPaths,
  readAiHubKey,
  resolveBaseUrl,
  loadTierRules,
  resolveTiers,
  createAiHub,
} from '../lib/aihub.mjs';
import { CATEGORIES, RETRYABLE_CATEGORIES, loadConfig, normalizeRun, normalizeLegacyAsk } from '../lib/contracts.mjs';
import { createModels } from '../lib/models.mjs';
import { buildInvocation } from '../lib/opencode.mjs';
import { runDoctor, formatDoctor } from '../lib/doctor.mjs';
import { formatTiers } from '../lib/tools.mjs';

const ENTRY = fileURLToPath(new URL('../opencode-mcp.mjs', import.meta.url));
const FAKE = fileURLToPath(new URL('../fixtures/fake-opencode.mjs', import.meta.url));
const tmp = (p) => realpathSync.native(mkdtempSync(join(tmpdir(), p)));

// Fixture mirroring today's live AI Hub /public/models catalogue (Pro key).
export const PRO_PUBLIC_MODELS = [
  { alias: 'cx/gpt-6.2-sol', provider: 'Codex', hitMultiplier: 0.5, missMultiplier: 3, outputMultiplier: 12 },
  { alias: 'cx/gpt-6.3-astra', provider: 'Codex', hitMultiplier: 0.5, missMultiplier: 3, outputMultiplier: 12 },
  { alias: 'cx/gpt-6.1-terra', provider: 'Codex', hitMultiplier: 0.3, missMultiplier: 1.5, outputMultiplier: 6 },
  { alias: 'cx/gpt-6-luna', provider: 'Codex', hitMultiplier: 0.1, missMultiplier: 0.4, outputMultiplier: 1.5 },
  { alias: 'cx/gpt-5.6-codex-review', provider: 'Codex', hitMultiplier: 0.3, missMultiplier: 2, outputMultiplier: 8 },
  { alias: 'tc/kimi-k3.1-pro', provider: 'Tencent', hitMultiplier: 0.4, missMultiplier: 2, outputMultiplier: 8 },
  { alias: 'tc/kimi-k2.7-code', provider: 'Tencent', hitMultiplier: 0.2, missMultiplier: 1, outputMultiplier: 4 },
  { alias: 'tc/glm-5.4', provider: 'Tencent', hitMultiplier: 0.4, missMultiplier: 2, outputMultiplier: 8 },
  { alias: 'tc/glm-5.3', provider: 'Tencent', hitMultiplier: 0.2, missMultiplier: 1, outputMultiplier: 4 },
  { alias: 'tc/glm-5.3-flash', provider: 'Tencent', hitMultiplier: 0.05, missMultiplier: 0.2, outputMultiplier: 0.8 },
  { alias: 'tc/minimax-m4', provider: 'Tencent', hitMultiplier: 0.2, missMultiplier: 1, outputMultiplier: 4 },
  { alias: 'tc/minimax-m3.1-flash', provider: 'Tencent', hitMultiplier: 0.05, missMultiplier: 0.2, outputMultiplier: 0.8 },
  { alias: 'tc/mimo-v2.6-pro', provider: 'Tencent', hitMultiplier: 0.2, missMultiplier: 1, outputMultiplier: 4 },
  { alias: 'tc/mimo-v2.6-flash', provider: 'Tencent', hitMultiplier: 0.05, missMultiplier: 0.2, outputMultiplier: 0.8 },
  { alias: 'tc/hy4', provider: 'Tencent', hitMultiplier: 0.15, missMultiplier: 0.8, outputMultiplier: 3 },
  { alias: 'tc/hy4-flash', provider: 'Tencent', hitMultiplier: 0.05, missMultiplier: 0.15, outputMultiplier: 0.6 },
  { alias: 'tc/auto', provider: 'Tencent', hitMultiplier: 0.3, missMultiplier: 1.5, outputMultiplier: 6 },
  { alias: 'deepseek-v4-pro', provider: 'Deepseek', hitMultiplier: 0.3, missMultiplier: 1.5, outputMultiplier: 6 },
  { alias: 'deepseek-v4-pro[1m]', provider: 'Deepseek', hitMultiplier: 0.6, missMultiplier: 3, outputMultiplier: 12 },
  { alias: 'deepseek-v4.1-flash', provider: 'Deepseek', hitMultiplier: 0.05, missMultiplier: 0.2, outputMultiplier: 0.8 },
  { alias: 'grok-4.7', provider: 'Grok', hitMultiplier: 0.3, missMultiplier: 2, outputMultiplier: 8 },
  { alias: 'cb/gemini-3.1-pro', provider: 'CodeBuddy', hitMultiplier: 0.5, missMultiplier: 3, outputMultiplier: 12 },
  { alias: 'cb/gemini-3-flash', provider: 'CodeBuddy', hitMultiplier: 0.1, missMultiplier: 0.4, outputMultiplier: 1.5 },
  { alias: 'flux-image-gen', provider: 'Media', hitMultiplier: 1, missMultiplier: 5, outputMultiplier: 5 },
  { alias: 'text-embedding-3-large', provider: 'Embed', hitMultiplier: 0.1, missMultiplier: 0.1, outputMultiplier: 0.1 },
  { alias: 'custom/new-model-1', provider: 'Other', hitMultiplier: 0.2, missMultiplier: 1, outputMultiplier: 4 },
];

const LITE_ALIASES = [
  'tc/mimo-v2.6-pro',
  'tc/kimi-k2.7-code',
  'tc/hy4',
  'tc/mimo-v2.6-flash',
  'deepseek-v4.1-flash',
  'tc/minimax-m3.1-flash',
  'tc/glm-5.3-flash',
  'tc/auto',
  'custom/lite-extra',
];

function fakeProbe(env = {}) {
  return async (kind, { provider } = {}) => {
    const args = kind === 'version' ? ['--version'] : ['models', ...(provider ? [provider] : [])];
    const r = spawnSync(process.execPath, [FAKE, ...args], { encoding: 'utf8', env: { ...process.env, ...env }, windowsHide: true });
    return { exit_code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
}

function mockFetch(handlers) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, headers: init.headers });
    const path = new URL(url).pathname;
    const h = handlers[path];
    if (!h) return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
    return await h({ url, init, path });
  };
  return { fetchImpl, calls };
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

// ---------------------------------------------------------------- JSONC & config paths

test('JSONC parser strips comments and trailing commas while preserving URLs', () => {
  const raw = `{
    // line comment with https://ignored.example
    "provider": {
      /* block
         comment */
      "ai-hub": {
        "options": {
          "baseURL": "https://ai-hub.my/v1", // trailing comment
          "apiKey": "sk-hub-abc\\"123",
        },
      },
    },
  }`;
  assert.doesNotThrow(() => stripJsonc(raw));
  const parsed = parseJsonc(raw);
  assert.equal(parsed.provider['ai-hub'].options.baseURL, 'https://ai-hub.my/v1');
  assert.equal(parsed.provider['ai-hub'].options.apiKey, 'sk-hub-abc"123');
});

test('readAiHubKey handles env precedence, {env:VAR} substitution, and cross-platform paths', () => {
  const home = tmp('ocmcp-home-');
  const cfgDir = join(home, '.config', 'opencode');
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(
    join(cfgDir, 'opencode.jsonc'),
    `{
      // user config
      "provider": { "ai-hub": { "options": { "apiKey": "{env:MY_HUB_SECRET}" } } }
    }`,
  );

  // {env:VAR} substitution from POSIX HOME
  assert.equal(readAiHubKey({ env: { HOME: home, MY_HUB_SECRET: 'sk-hub-from-ref' }, platform: 'linux' }), 'sk-hub-from-ref');
  // OPENCODE_MCP_AIHUB_KEY overrides config
  assert.equal(
    readAiHubKey({ env: { HOME: home, MY_HUB_SECRET: 'sk-hub-from-ref', OPENCODE_MCP_AIHUB_KEY: 'sk-hub-direct' }, platform: 'linux' }),
    'sk-hub-direct',
  );
  // Missing referenced env var returns null
  assert.equal(readAiHubKey({ env: { HOME: home }, platform: 'linux' }), null);

  // Windows path lookup (%USERPROFILE%\.config\opencode\opencode.jsonc and %APPDATA%)
  const winPaths = openCodeConfigPaths({
    env: { UserProfile: 'C:\\Users\\Alice', AppData: 'C:\\Users\\Alice\\AppData\\Roaming' },
    platform: 'win32',
  });
  assert.ok(winPaths.some((p) => p.includes('.config') && p.endsWith('opencode.jsonc')));
  assert.ok(winPaths.some((p) => p.includes('Roaming') && p.endsWith('opencode.json')));

  // Base URL strips trailing slashes
  assert.equal(resolveBaseUrl({ env: { OPENCODE_MCP_AIHUB_URL: 'http://127.0.0.1:4000///' } }), 'http://127.0.0.1:4000');
  assert.equal(resolveBaseUrl({ env: {} }), 'https://ai-hub.my');
});

// ---------------------------------------------------------------- tier rules & resolution

test('resolveTiers matches Pro catalogue, excludes special variants, tracks unclassified, and sorts versions numerically', () => {
  const aliases = [...PRO_PUBLIC_MODELS.map((m) => m.alias), 'cx/gpt-6.10-sol', 'cx/gpt-6.3-sol'];
  const r = resolveTiers(aliases);

  assert.deepEqual(r.high, [
    'ai-hub/cx/gpt-6.10-sol',
    'ai-hub/cx/gpt-6.3-astra',
    'ai-hub/tc/kimi-k3.1-pro',
    'ai-hub/tc/glm-5.4',
    'ai-hub/deepseek-v4-pro',
  ]);
  assert.deepEqual(r.medium, [
    'ai-hub/cx/gpt-6.1-terra',
    'ai-hub/tc/glm-5.3',
    'ai-hub/tc/minimax-m4',
    'ai-hub/tc/mimo-v2.6-pro',
    'ai-hub/tc/kimi-k2.7-code',
    'ai-hub/tc/hy4',
  ]);
  assert.deepEqual(r.low, [
    'ai-hub/cx/gpt-6-luna',
    'ai-hub/tc/mimo-v2.6-flash',
    'ai-hub/deepseek-v4.1-flash',
    'ai-hub/tc/minimax-m3.1-flash',
    'ai-hub/tc/glm-5.3-flash',
    'ai-hub/tc/hy4-flash',
  ]);

  // Excluded models never appear in tiers or unclassified
  const all = [...r.high, ...r.medium, ...r.low, ...r.unclassified];
  for (const banned of ['cx/gpt-5.6-codex-review', 'deepseek-v4-pro[1m]', 'tc/auto', 'flux-image-gen', 'text-embedding-3-large']) {
    assert.ok(!all.includes(`ai-hub/${banned}`), `${banned} should be excluded`);
  }

  // Gemini and unknown non-excluded aliases land in unclassified (never auto-used)
  assert.deepEqual(r.unclassified, ['ai-hub/cb/gemini-3-flash', 'ai-hub/cb/gemini-3.1-pro', 'ai-hub/custom/new-model-1']);
  assert.equal(r.notes.length, 0);

  // Grok slots into medium when an earlier medium model is absent
  const withoutHy4 = resolveTiers(PRO_PUBLIC_MODELS.map((m) => m.alias).filter((a) => a !== 'tc/hy4'));
  assert.ok(withoutHy4.medium.includes('ai-hub/grok-4.7'));
});

test('resolveTiers cascades from adjacent tier on Lite keys and never auto-uses unclassified', () => {
  const r = resolveTiers(LITE_ALIASES);
  assert.deepEqual(r.high, ['ai-hub/tc/mimo-v2.6-pro', 'ai-hub/tc/kimi-k2.7-code', 'ai-hub/tc/hy4']);
  assert.deepEqual(r.medium, ['ai-hub/tc/mimo-v2.6-pro', 'ai-hub/tc/kimi-k2.7-code', 'ai-hub/tc/hy4']);
  assert.deepEqual(r.low, [
    'ai-hub/tc/mimo-v2.6-flash',
    'ai-hub/deepseek-v4.1-flash',
    'ai-hub/tc/minimax-m3.1-flash',
    'ai-hub/tc/glm-5.3-flash',
  ]);
  assert.deepEqual(r.unclassified, ['ai-hub/custom/lite-extra']);
  assert.ok(r.notes.some((n) => /high tier.*backfilled from medium/.test(n)));
});

test('tier rules override is loaded ONLY via OPENCODE_MCP_TIERS_FILE (never implicit config dir)', () => {
  const home = tmp('ocmcp-override-');
  const cfgDir = join(home, '.config', 'opencode');
  mkdirSync(cfgDir, { recursive: true });
  // Implicit file in opencode config dir must be ignored
  writeFileSync(join(cfgDir, 'opencode-mcp-tiers.json'), JSON.stringify({ tiers: { high: ['^custom/.*$'] } }));
  const implicit = loadTierRules({ env: { HOME: home }, platform: 'linux' });
  assert.ok(!implicit.rules.tiers.high.includes('^custom/.*$'));

  // Explicit OPENCODE_MCP_TIERS_FILE is applied
  const overrideFile = join(home, 'my-tiers.json');
  writeFileSync(overrideFile, JSON.stringify({ tiers: { high: ['^custom/new-model-(\\d+)$'] } }));
  const explicit = loadTierRules({ env: { HOME: home, OPENCODE_MCP_TIERS_FILE: overrideFile }, platform: 'linux' });
  assert.deepEqual(explicit.rules.tiers.high, ['^custom/new-model-(\\d+)$']);
  assert.equal(explicit.notes.length, 0);
});

// ---------------------------------------------------------------- status caching, dedupe, failures

test('getStatus caches 60s, dedupes in-flight, and degrades gracefully on 404/timeout/bad JSON', async () => {
  let clock = 1_000_000;
  let statusCalls = 0;
  const statusPayload = {
    object: 'status',
    fetched_at: '2026-12-16T05:00:00Z',
    account: { kind: 'personal', remaining_tokens: 50000, expires_at: '2027-01-01T00:00:00Z' },
    providers: {
      Codex: { status: 'ok', windows: [{ name: 'session', utilization: 25, resets_at: '2026-12-16T09:00:00Z' }] },
    },
  };
  const { fetchImpl } = mockFetch({
    '/v1/status': async () => {
      statusCalls++;
      await new Promise((r) => setTimeout(r, 15));
      return jsonResponse(statusPayload);
    },
  });
  const aihub = createAiHub({
    fetchImpl,
    env: { OPENCODE_MCP_AIHUB_KEY: 'sk-hub-test', OPENCODE_MCP_AIHUB_URL: 'http://mock.local' },
    now: () => clock,
  });

  // Concurrent calls dedupe to 1 request
  const [a, b] = await Promise.all([aihub.getStatus(), aihub.getStatus()]);
  assert.equal(statusCalls, 1);
  assert.equal(a.source, 'live');
  assert.equal(b.data.account.remaining_tokens, 50000);

  // Within 60 s -> cache
  clock += 30_000;
  const c = await aihub.getStatus();
  assert.equal(c.source, 'cache');
  assert.equal(statusCalls, 1);

  // Past 60 s -> refetch
  clock += 31_000;
  const d = await aihub.getStatus();
  assert.equal(d.source, 'live');
  assert.equal(statusCalls, 2);

  // 404 / timeout / bad JSON -> never throws, returns null + note
  for (const handler of [
    async () => jsonResponse({ error: 'not found' }, 404),
    async () => {
      const e = new Error('timed out');
      e.name = 'TimeoutError';
      throw e;
    },
    async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } }),
  ]) {
    const failing = createAiHub({
      fetchImpl: mockFetch({ '/v1/status': handler }).fetchImpl,
      env: { OPENCODE_MCP_AIHUB_KEY: 'sk-hub-test' },
    });
    const r = await failing.getStatus();
    assert.equal(r.data, null);
    assert.equal(r.source, 'unavailable');
    assert.match(r.note, /status unavailable/);
  }
});

// ---------------------------------------------------------------- candidates: demotion, budget_exhausted, single explicit, model+tier

test('candidates: exhausted provider demoted to end, single explicit model not demoted, model+tier combined', async () => {
  const { fetchImpl } = mockFetch({
    '/v1/models': async () => jsonResponse({ object: 'list', data: PRO_PUBLIC_MODELS.map((m) => ({ id: m.alias })) }),
    '/public/models': async () => jsonResponse({ models: PRO_PUBLIC_MODELS }),
    '/v1/status': async () =>
      jsonResponse({
        object: 'status',
        fetched_at: '2026-12-16T05:00:00Z',
        account: { kind: 'personal', remaining_tokens: 100000, expires_at: null },
        providers: {
          Codex: { status: 'exhausted', windows: [{ name: 'session', utilization: 100, resets_at: '2026-12-16T09:00:00Z' }] },
          Tencent: { status: 'ok', windows: [{ name: 'session', utilization: 10, resets_at: null }] },
          Deepseek: { status: 'ok', windows: [] },
        },
      }),
  });

  const aihub = createAiHub({ fetchImpl, env: { OPENCODE_MCP_AIHUB_KEY: 'sk-hub-test' } });
  const models = createModels({
    getLaunch: async () => ({}),
    probeOpenCode: fakeProbe({ FAKE_OC_MODELS: 'ai-hub/deepseek-v4.1-flash\n' }),
    aihub,
  });

  // 1. Tier resolution demotes Codex models to end, preserves relative order, tracks inject_models
  const c1 = await models.candidates({ model: null, fallback_models: [], tier: 'high' });
  assert.deepEqual([c1.model, ...c1.fallback_models], [
    'ai-hub/tc/kimi-k3.1-pro',
    'ai-hub/tc/glm-5.4',
    'ai-hub/deepseek-v4-pro',
    'ai-hub/cx/gpt-6.2-sol',
    'ai-hub/cx/gpt-6.3-astra',
  ]);
  assert.ok(c1.notes.some((n) => n === 'demoted ai-hub/cx/gpt-6.2-sol: Codex quota exhausted (session 100%, resets 2026-12-16T09:00:00Z)'));
  assert.ok(c1.inject_models.includes('ai-hub/tc/kimi-k3.1-pro'));

  // 2. Explicit model + fallback_models also demotes exhausted provider
  const c2 = await models.candidates({ model: 'ai-hub/cx/gpt-6.2-sol', fallback_models: ['ai-hub/tc/glm-5.4'] });
  assert.equal(c2.model, 'ai-hub/tc/glm-5.4');
  assert.deepEqual(c2.fallback_models, ['ai-hub/cx/gpt-6.2-sol']);
  assert.ok(c2.notes.some((n) => /demoted ai-hub\/cx\/gpt-6\.2-sol: Codex quota exhausted/.test(n)));

  // 3. Single explicit model with no tier is NOT demoted
  const c3 = await models.candidates({ model: 'ai-hub/cx/gpt-6.2-sol', fallback_models: [] });
  assert.equal(c3.model, 'ai-hub/cx/gpt-6.2-sol');
  assert.deepEqual(c3.fallback_models, []);
  assert.ok(!c3.notes.some((n) => /demoted/.test(n)));

  // 4. Combining model + tier puts model first, then explicit fallbacks, then tier deduped (with healthy-first demotion)
  const c4 = await models.candidates({ model: 'ai-hub/deepseek-v4-pro', fallback_models: ['ai-hub/tc/glm-5.4'], tier: 'high' });
  assert.deepEqual([c4.model, ...c4.fallback_models], [
    'ai-hub/deepseek-v4-pro',
    'ai-hub/tc/glm-5.4',
    'ai-hub/tc/kimi-k3.1-pro',
    'ai-hub/cx/gpt-6.2-sol',
    'ai-hub/cx/gpt-6.3-astra',
  ]);
});

test('candidates: personal 0 balance fails fast with budget_exhausted; org account does NOT', async () => {
  assert.ok(CATEGORIES.includes('budget_exhausted'));
  assert.ok(!RETRYABLE_CATEGORIES.includes('budget_exhausted'));

  const makeModels = (account) => {
    const { fetchImpl } = mockFetch({
      '/v1/models': async () => jsonResponse({ object: 'list', data: [{ id: 'deepseek-v4.1-flash' }] }),
      '/public/models': async () => jsonResponse({ models: PRO_PUBLIC_MODELS }),
      '/v1/status': async () => jsonResponse({ object: 'status', fetched_at: '2026-12-16T05:00:00Z', account, providers: {} }),
    });
    const aihub = createAiHub({ fetchImpl, env: { OPENCODE_MCP_AIHUB_KEY: 'sk-hub-test' } });
    return createModels({ getLaunch: async () => ({}), probeOpenCode: fakeProbe(), aihub });
  };

  // Personal 0 balance -> fails fast even on single explicit model
  const personalEmpty = makeModels({ kind: 'personal', remaining_tokens: 0, expires_at: null });
  await assert.rejects(
    personalEmpty.candidates({ model: 'ai-hub/deepseek-v4.1-flash', fallback_models: [] }),
    (err) => err.code === 'budget_exhausted' && err.message === 'AI Hub balance is empty or expired. Top up at https://ai-hub.my/user/topup/',
  );

  // Organization account -> never fails fast (even without amounts or with 0) and has no free_models
  for (const orgAcc of [{ kind: 'organization' }, { kind: 'organization', remaining_tokens: 0 }]) {
    const orgModels = makeModels(orgAcc);
    const res = await orgModels.candidates({ model: 'ai-hub/deepseek-v4.1-flash', fallback_models: [] });
    assert.equal(res.model, 'ai-hub/deepseek-v4.1-flash');
    const t = await orgModels.tiers();
    assert.equal(t.account.kind, 'organization');
    assert.equal(t.account.free_models, undefined);
  }
});

test('candidates: personal zero balance with free_models (in-chain, tier fallback, explicit non-free, missing field)', async () => {
  const makeModels = (account, ocModels = 'ai-hub/deepseek-v4.1-flash\n') => {
    const { fetchImpl } = mockFetch({
      '/v1/models': async () => jsonResponse({ object: 'list', data: PRO_PUBLIC_MODELS.map((m) => ({ id: m.alias })) }),
      '/public/models': async () => jsonResponse({ models: PRO_PUBLIC_MODELS }),
      '/v1/status': async () => jsonResponse({ object: 'status', fetched_at: '2026-12-16T05:00:00Z', account, providers: {} }),
    });
    const aihub = createAiHub({ fetchImpl, env: { OPENCODE_MCP_AIHUB_KEY: 'sk-hub-test' } });
    return createModels({ getLaunch: async () => ({}), probeOpenCode: fakeProbe({ FAKE_OC_MODELS: ocModels }), aihub });
  };

  const freeModels = [
    { alias: 'tc/hy4-flash', remaining_tokens: null, free_end_at: '2026-12-20T00:00:00Z' },
    { alias: 'deepseek-v4.1-flash', remaining_tokens: 10000, free_end_at: null },
  ];

  // 1. Zero balance + free models present in tier chain (low) -> keeps ONLY free models in tier order
  const m1 = makeModels({ kind: 'personal', remaining_tokens: 0, expires_at: null, free_models: freeModels });
  const r1 = await m1.candidates({ model: null, fallback_models: [], tier: 'low' });
  assert.deepEqual([r1.model, ...r1.fallback_models], ['ai-hub/deepseek-v4.1-flash', 'ai-hub/tc/hy4-flash']);
  assert.ok(r1.inject_models.includes('ai-hub/tc/hy4-flash'));
  assert.ok(r1.notes.some((n) => n === 'paid balance is empty; using free models only: ai-hub/deepseek-v4.1-flash, ai-hub/tc/hy4-flash'));

  // 2. Zero balance + tier (high) with NO free model in chain, but free_models non-empty -> uses free_models in listed order
  const r2 = await m1.candidates({ model: null, fallback_models: [], tier: 'high' });
  assert.deepEqual([r2.model, ...r2.fallback_models], ['ai-hub/tc/hy4-flash', 'ai-hub/deepseek-v4.1-flash']);
  assert.ok(r2.inject_models.includes('ai-hub/tc/hy4-flash'));
  assert.ok(r2.notes.some((n) => n === 'paid balance is empty; using free models only: ai-hub/tc/hy4-flash, ai-hub/deepseek-v4.1-flash'));

  // 3. Zero balance + explicit single non-free model -> budget_exhausted listing available free models
  await assert.rejects(
    m1.candidates({ model: 'ai-hub/cx/gpt-6.2-sol', fallback_models: [] }),
    (err) =>
      err.code === 'budget_exhausted' &&
      err.message ===
        'AI Hub balance is empty or expired. Top up at https://ai-hub.my/user/topup/ Free models available now: ai-hub/tc/hy4-flash, ai-hub/deepseek-v4.1-flash.',
  );

  // 4. Tiers summary exposes free_models (alias, remaining_tokens, free_end_at) in structuredContent & text
  const t1 = await m1.tiers();
  assert.deepEqual(t1.account.free_models, freeModels);
  const text = formatTiers(t1);
  assert.match(text, /free_models: tc\/hy4-flash \(remaining=unlimited, ends 2026-12-20T00:00:00Z\); deepseek-v4\.1-flash \(remaining=10000\)/);

  // 5. Missing free_models field (older server) -> treated as []
  const mOld = makeModels({ kind: 'personal', remaining_tokens: 0, expires_at: null });
  const tOld = await mOld.tiers();
  assert.deepEqual(tOld.account.free_models, []);
  await assert.rejects(
    mOld.candidates({ model: null, fallback_models: [], tier: 'low' }),
    (err) => err.code === 'budget_exhausted' && err.message === 'AI Hub balance is empty or expired. Top up at https://ai-hub.my/user/topup/',
  );
});

test('contracts: tier validation on normalizeRun and normalizeLegacyAsk', () => {
  const dir = tmp('ocmcp-tier-c-');
  const cfg = loadConfig({ OPENCODE_MCP_STATE_DIR: dir });

  const r1 = normalizeRun({ prompt: 'hi', cwd: dir, tier: 'high' }, cfg);
  assert.equal(r1.tier, 'high');
  assert.equal(r1.model, null);

  const r2 = normalizeLegacyAsk({ prompt: 'hi', cwd: dir, tier: 'low', allow_edits: true }, cfg);
  assert.equal(r2.tier, 'low');
  assert.equal(r2.mode, 'edit');

  // Explicit tier takes precedence over OPENCODE_MCP_MODEL
  const cfgWithDefault = loadConfig({ OPENCODE_MCP_STATE_DIR: dir, OPENCODE_MCP_MODEL: 'ai-hub/model-a' });
  const r3 = normalizeRun({ prompt: 'hi', cwd: dir, tier: 'medium' }, cfgWithDefault);
  assert.equal(r3.tier, 'medium');
  assert.equal(r3.model, null);

  assert.throws(() => normalizeRun({ prompt: 'hi', cwd: dir, tier: 'ultra' }, cfg), /tier must be one of/);
});

// ---------------------------------------------------------------- OPENCODE_CONFIG_CONTENT merging

test('buildInvocation merges injected AI Hub models in edit and read-only modes without clobbering user config', () => {
  const existing = JSON.stringify({
    theme: 'dark',
    agent: { custom: { mode: 'primary' } },
    provider: {
      other: { models: { x: { name: 'X' } } },
      'ai-hub': { options: { baseURL: 'https://ai-hub.my/v1' }, models: { existing: { name: 'Existing' } } },
    },
  });

  // Read-only (ask) with injection: merges both readonly agent and injected alias
  const askInv = buildInvocation(
    { prompt: 'hi', mode: 'ask', cwd: '/tmp' },
    'ai-hub/tc/glm-5.4',
    { config: { inject_models: ['ai-hub/tc/glm-5.4'] }, env: { OPENCODE_CONFIG_CONTENT: existing } },
  );
  const askContent = JSON.parse(askInv.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(askContent.theme, 'dark');
  assert.ok(askContent.agent.custom);
  assert.ok(askContent.agent['opencode-mcp-readonly']);
  assert.ok(askContent.provider.other.models.x);
  assert.equal(askContent.provider['ai-hub'].options.baseURL, 'https://ai-hub.my/v1');
  assert.ok(askContent.provider['ai-hub'].models.existing);
  assert.deepEqual(askContent.provider['ai-hub'].models['tc/glm-5.4'], { name: 'tc/glm-5.4 (via AI Hub)' });

  // Edit mode with injection: merges injected alias without readonly agent
  const editInv = buildInvocation(
    { prompt: 'hi', mode: 'edit', cwd: '/tmp' },
    'ai-hub/tc/glm-5.4',
    { config: { inject_models: ['ai-hub/tc/glm-5.4'] }, env: { OPENCODE_CONFIG_CONTENT: existing } },
  );
  const editContent = JSON.parse(editInv.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(editContent.agent['opencode-mcp-readonly'], undefined);
  assert.deepEqual(editContent.provider['ai-hub'].models['tc/glm-5.4'], { name: 'tc/glm-5.4 (via AI Hub)' });

  // Edit mode without injection: leaves OPENCODE_CONFIG_CONTENT untouched
  const plainEdit = buildInvocation(
    { prompt: 'hi', mode: 'edit', cwd: '/tmp' },
    'ai-hub/existing',
    { config: { inject_models: ['ai-hub/tc/glm-5.4'] }, env: {} },
  );
  assert.equal(plainEdit.env.OPENCODE_CONFIG_CONTENT, undefined);
});

// ---------------------------------------------------------------- end-to-end with local mock AI Hub HTTP server + secret-leakage check

async function startMockAiHubServer(state) {
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    if (req.url === '/public/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: state.publicModels }));
      return;
    }
    if (req.url === '/v1/models') {
      if (state.v1ModelsStatus && state.v1ModelsStatus !== 200) {
        res.writeHead(state.v1ModelsStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'failed' }));
        return;
      }
      if (!auth.startsWith('Bearer ')) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: state.v1Models.map((id) => ({ id })) }));
      return;
    }
    if (req.url === '/v1/status') {
      if (state.statusCode && state.statusCode !== 200) {
        res.writeHead(state.statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'status error' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(state.statusBody));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function startMcpServer(extraEnv = {}) {
  const stateDir = tmp('ocmcp-aihub-state-');
  const env = { ...process.env, OPENCODE_MCP_BIN: FAKE, OPENCODE_MCP_STATE_DIR: stateDir, OPENCODE_CONFIG: join(stateDir, 'none.jsonc'), ...extraEnv };
  delete env.OPENCODE_MCP_MODEL;
  Object.assign(env, extraEnv);
  const child = spawn(process.execPath, [ENTRY], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const pending = new Map();
  let buf = '';
  let stderr = '';
  let nextId = 1;
  child.stderr.on('data', (c) => (stderr += c));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const msg = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
    }
  });
  const call = async (name, args) => {
    const id = nextId++;
    const msg = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout for ${name}; stderr: ${stderr}`)), 60_000);
      pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
    });
    assert.ok(msg.result, `no result: ${JSON.stringify(msg)}`);
    return msg.result;
  };
  const close = () => new Promise((resolve) => { child.on('close', resolve); child.stdin.end(); });
  return { call, close, stateDir, getStderr: () => stderr };
}

test('e2e: opencode_models({tiers:true}), tier run with OPENCODE_CONFIG_CONTENT injection, status 404 fallback, and zero secret leakage', async () => {
  const SENTINEL = 'sk-hub-SENTINEL-DO-NOT-LEAK-987654';
  const mockState = {
    publicModels: PRO_PUBLIC_MODELS,
    v1Models: PRO_PUBLIC_MODELS.map((m) => m.alias),
    statusCode: 200,
    statusBody: {
      object: 'status',
      fetched_at: '2026-12-16T05:10:00Z',
      account: { kind: 'personal', remaining_tokens: 250000, expires_at: '2027-01-01T00:00:00Z' },
      providers: {
        Codex: { status: 'exhausted', windows: [{ name: 'session', utilization: 100, resets_at: '2026-12-16T09:00:00Z' }] },
        Tencent: { status: 'ok', windows: [{ name: 'session', utilization: 35, resets_at: '2026-12-16T09:00:00Z' }] },
      },
    },
  };
  const hub = await startMockAiHubServer(mockState);
  const cwd = tmp('ocmcp-aihub-cwd-');
  const argvLog = join(cwd, 'argv.jsonl');
  const s = startMcpServer({
    OPENCODE_MCP_AIHUB_KEY: SENTINEL,
    OPENCODE_MCP_AIHUB_URL: hub.url,
    OPENCODE_MCP_DEBUG: '1',
    FAKE_OC_MODELS: 'ai-hub/deepseek-v4.1-flash\n',
    FAKE_OC_REQUIRE_DECLARED: '1',
    FAKE_OC_ARGV_LOG: argvLog,
  });

  try {
    // 1. Flat opencode_models unchanged (v1 text)
    const flat = await s.call('opencode_models', { provider: 'ai-hub' });
    assert.equal(flat.content[0].text, 'ai-hub/deepseek-v4.1-flash');

    // 2. opencode_models({ tiers: true }) returns pools, unclassified, account, providers
    const tiersRes = await s.call('opencode_models', { tiers: true });
    const sc = tiersRes.structuredContent;
    assert.equal(sc.source, 'live');
    assert.equal(sc.status_source, 'live');
    assert.deepEqual(sc.high, [
      'ai-hub/cx/gpt-6.2-sol',
      'ai-hub/cx/gpt-6.3-astra',
      'ai-hub/tc/kimi-k3.1-pro',
      'ai-hub/tc/glm-5.4',
      'ai-hub/deepseek-v4-pro',
    ]);
    assert.deepEqual(sc.unclassified, ['ai-hub/cb/gemini-3-flash', 'ai-hub/cb/gemini-3.1-pro', 'ai-hub/custom/new-model-1']);
    assert.deepEqual(sc.account, { kind: 'personal', remaining_tokens: 250000, expires_at: '2027-01-01T00:00:00Z', free_models: [] });
    assert.ok(sc.providers.some((p) => p.name === 'Codex' && p.status === 'exhausted' && p.utilization === 100));
    assert.ok(!tiersRes.content[0].text.includes(SENTINEL));

    // 3. opencode_run_sync with tier: "high" demotes Codex -> runs ai-hub/tc/kimi-k3.1-pro AND injects it into OPENCODE_CONFIG_CONTENT!
    const run = await s.call('opencode_run_sync', { prompt: 'hello', mode: 'edit', cwd, tier: 'high', wait_ms: 30_000 });
    assert.equal(run.isError, undefined, run.content[0].text);
    assert.equal(run.structuredContent.state, 'done', run.content[0].text);
    assert.equal(run.structuredContent.result.model_used, 'ai-hub/tc/kimi-k3.1-pro');
    assert.ok(run.content[0].text.includes('demoted ai-hub/cx/gpt-6.2-sol: Codex quota exhausted'));

    const logged = readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(logged[0].config_content.provider['ai-hub'].models['tc/kimi-k3.1-pro'], { name: 'tc/kimi-k3.1-pro (via AI Hub)' });
    assert.ok(!JSON.stringify(logged[0]).includes(SENTINEL));

    // Verify job files on disk never contain the sentinel key
    const jobDir = join(s.stateDir, 'jobs', run.structuredContent.job_id);
    for (const file of ['meta.json', 'status.json', 'result.json', 'events.jsonl', 'stderr.log']) {
      assert.ok(!readFileSync(join(jobDir, file), 'utf8').includes(SENTINEL), `sentinel leaked into ${file}`);
    }

    // 4. Legacy opencode_ask also accepts tier
    const ask = await s.call('opencode_ask', { prompt: 'hi', cwd, tier: 'low' });
    assert.equal(ask.isError, false, ask.content[0].text);
    assert.match(ask.content[0].text, /model_used: ai-hub\/tc\/mimo-v2\.6-flash/);

    // 5. Refresh with /v1/status returning 404 -> status_source unavailable, runs still proceed
    mockState.statusCode = 404;
    const t404 = await s.call('opencode_models', { tiers: true, refresh: true });
    assert.equal(t404.structuredContent.status_source, 'unavailable');
    assert.equal(t404.structuredContent.account, null);
    assert.ok(!t404.content[0].text.includes(SENTINEL));

    // 6. Refresh with personal balance = 0 -> fails fast with budget_exhausted
    mockState.statusCode = 200;
    mockState.statusBody = {
      object: 'status',
      fetched_at: '2026-12-16T05:11:00Z',
      account: { kind: 'personal', remaining_tokens: 0, expires_at: null },
      providers: {},
    };
    await s.call('opencode_models', { tiers: true, refresh: true });
    const empty = await s.call('opencode_run', { prompt: 'hi', cwd, tier: 'low' });
    assert.equal(empty.isError, true);
    assert.match(empty.content[0].text, /budget_exhausted: AI Hub balance is empty or expired\. Top up at https:\/\/ai-hub\.my\/user\/topup\//);
    assert.ok(!empty.content[0].text.includes(SENTINEL));

    // 7. Doctor with live & failing /v1/status never leaks sentinel key and remains non-fatal
    const aihubForDoctor = createAiHub({ env: { OPENCODE_MCP_AIHUB_KEY: SENTINEL, OPENCODE_MCP_AIHUB_URL: hub.url } });
    const launch = async () => ({ file: process.execPath, argsPrefix: [FAKE], source: 'env' });
    const doc = await runDoctor({
      config: loadConfig({ OPENCODE_MCP_STATE_DIR: tmp('ocmcp-doc-') }),
      resolveLaunch: launch,
      probeOpenCode: fakeProbe(),
      aihub: aihubForDoctor,
    });
    const docText = formatDoctor(doc);
    assert.equal(doc.ok, true, docText);
    assert.match(docText, /ai-hub discovery: live/);
    assert.match(docText, /ai-hub status: personal balance=0/);
    assert.ok(!docText.includes(SENTINEL));

    // Even when /v1/models and /v1/status return 401/500, sentinel never leaks
    mockState.v1ModelsStatus = 401;
    mockState.statusCode = 500;
    const docFail = await runDoctor({
      config: loadConfig({ OPENCODE_MCP_STATE_DIR: tmp('ocmcp-doc2-') }),
      resolveLaunch: launch,
      probeOpenCode: fakeProbe(),
      aihub: createAiHub({ env: { OPENCODE_MCP_AIHUB_KEY: SENTINEL, OPENCODE_MCP_AIHUB_URL: hub.url } }),
    });
    const docFailText = formatDoctor(docFail);
    assert.equal(docFail.ok, true, docFailText);
    assert.ok(!docFailText.includes(SENTINEL));
    assert.ok(!s.getStderr().includes(SENTINEL));

    // Sanity check formatTiers includes key lines
    assert.match(formatTiers(tiersRes.structuredContent), /source: live[\s\S]*unclassified:[\s\S]*status_source: live[\s\S]*account: personal/);
  } finally {
    await s.close();
    await hub.close();
  }
});
