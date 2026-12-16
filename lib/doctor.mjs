// `node opencode-mcp.mjs doctor`: read-only preflight checks. Exit 0 when nothing failed.

import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseModelList } from './models.mjs';
import { summarizeStatus } from './aihub.mjs';
import { resolveGitPath, RELEVANT_ENV, missingEnv } from './contracts.mjs';

function tail(r) {
  return `${r.stderr || ''}\n${r.stdout || ''}`.trim().split(/\r?\n/).slice(-2).join(' | ').slice(0, 300);
}

export async function runDoctor({ config, resolveLaunch, probeOpenCode, aihub = null, nodeVersion = process.versions.node, gitPath = resolveGitPath, platform = process.platform, env = process.env }) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });

  const major = Number(String(nodeVersion).split('.')[0]);
  add('node', major >= 18 ? 'ok' : 'fail', major >= 18 ? `Node ${nodeVersion}` : `Node ${nodeVersion}; Node 18 or newer is required`);

  // doctor sees the environment of the shell that runs it, which can be richer than the one an
  // MCP client gives the server (Hermes Agent passes only a filtered set).
  const missing = missingEnv(env, platform);
  if (missing.length) {
    add('environment', 'warn', `${missing.join(', ')} not set. opencode may fail to start or to find its config; set them, or pass them in your MCP client's env config.`);
  } else {
    add('environment', 'ok', `${RELEVANT_ENV[platform === 'win32' ? 'win32' : 'posix'].join(', ')} set in this shell. An MCP client may pass the server fewer; see the README section for your client.`);
  }

  let launch = null;
  try {
    launch = await resolveLaunch(config);
    add('opencode binary', 'ok', `${[launch.file, ...(launch.argsPrefix || [])].join(' ')} (${launch.source})`);
  } catch (err) {
    const searched = Array.isArray(err?.searched) && err.searched.length ? ` Searched: ${err.searched.join(', ')}.` : '';
    add('opencode binary', 'fail', `${err?.message || err}.${searched} Set OPENCODE_MCP_BIN to the opencode binary.`);
  }

  if (launch) {
    const v = await probeOpenCode('version', { launch, timeout_ms: 20_000 });
    const version = (String(v.stdout).match(/\d+\.\d+\.\d+/) || [])[0];
    add('opencode version', v.exit_code === 0 && version ? 'ok' : 'fail', version || `could not read the version: ${tail(v)}`);

    const m = await probeOpenCode('models', { launch, timeout_ms: 60_000 });
    const models = m.exit_code === 0 ? parseModelList(m.stdout) : [];
    if (!models.length) {
      add('model catalogue', 'fail', `\`opencode models\` returned no models: ${tail(m) || `exit ${m.exit_code}`}. Check your opencode provider config.`);
    } else {
      add('model catalogue', 'ok', `${models.length} models configured`);
      if (!config.default_model) {
        add('default model', 'warn', 'OPENCODE_MCP_MODEL is not set; calls can pass tier (high|medium|low) or model.');
      } else if (!models.includes(config.default_model)) {
        add('default model', 'fail', `OPENCODE_MCP_MODEL=${config.default_model} is not in the catalogue.`);
      } else {
        add('default model', 'ok', config.default_model);
      }
    }
    add('note', 'ok', 'Catalogue membership does not prove the gateway accepts the model; the first run does.');
  }

  if (aihub) {
    try {
      const t = await aihub.getTiers({ refresh: true });
      if (t.source === 'live') {
        add('ai-hub discovery', 'ok', `live (${t.authorized_count} authorized models; high=${t.high[0] || 'none'}, medium=${t.medium[0] || 'none'}, low=${t.low[0] || 'none'})`);
      } else {
        add('ai-hub discovery', 'warn', `${t.source} fallback (${t.notes.join('; ') || 'live discovery unavailable'})`);
      }
    } catch {
      add('ai-hub discovery', 'warn', 'live discovery failed; static fallback will be used');
    }

    try {
      const s = await aihub.getStatus({ refresh: true });
      if (s?.data) {
        const { account, providers } = summarizeStatus(s.data);
        const bal = account?.kind === 'personal'
          ? `personal balance=${account.remaining_tokens ?? 'unknown'}${account.expires_at ? ` (expires ${account.expires_at})` : ''}${account.free_models?.length ? `, free_models=${account.free_models.map((m) => m.alias).join(',')}` : ''}`
          : account?.kind
            ? `${account.kind} account`
            : 'account unknown';
        const exhausted = providers.filter((p) => p.status === 'exhausted');
        const provText = exhausted.length
          ? `exhausted: ${exhausted.map((p) => `${p.name}${p.utilization !== undefined ? ` (${p.window || 'window'} ${Math.round(p.utilization)}%${p.resets_at ? `, resets ${p.resets_at}` : ''})` : ''}`).join(', ')}`
          : 'no exhausted providers';
        const warn = (account?.kind === 'personal' && account.remaining_tokens === 0) || exhausted.length > 0;
        add('ai-hub status', warn ? 'warn' : 'ok', `${bal}; ${provText}`);
      } else {
        add('ai-hub status', 'warn', s?.note || 'status unavailable');
      }
    } catch {
      add('ai-hub status', 'warn', 'status unavailable');
    }
  }

  add('git', gitPath() ? 'ok' : 'warn', gitPath() || 'git not found on PATH; change detection will report "unknown".');

  try {
    mkdirSync(config.state_dir, { recursive: true });
    const probe = join(config.state_dir, `.doctor-${process.pid}`);
    writeFileSync(probe, 'ok');
    rmSync(probe, { force: true });
    add('state dir', 'ok', config.state_dir);
  } catch (err) {
    add('state dir', 'fail', `${config.state_dir}: ${err?.message || err}`);
  }

  return { ok: !checks.some((c) => c.status === 'fail'), checks };
}

export function formatDoctor(report) {
  const tag = { ok: '[ OK ]', warn: '[WARN]', fail: '[FAIL]' };
  const lines = report.checks.map((c) => `${tag[c.status] || '[ ?? ]'} ${c.name}: ${c.detail}`);
  lines.push(report.ok ? 'opencode-mcp doctor: ready' : 'opencode-mcp doctor: problems found');
  return lines.join('\n');
}
