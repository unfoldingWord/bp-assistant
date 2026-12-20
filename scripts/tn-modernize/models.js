// models.js — the model calls tn-modernize makes, none with tools:
//   claude(...)  one Agent SDK query (tools: [], one turn) on the logged-in
//                account of CLAUDE_CONFIG_DIR, like the issue rules gate
//   openrouter() one chat completion on another family's writer (D4)
//   jev(...)     TypeSafe's typed-decision endpoint (yes/no questions in,
//                probabilities out), for the claim check
//   parseJson()  the first JSON object in a model reply
//   waitForFunds() pause until OpenRouter has money again (see below)
//
// Budget guard: before each Claude call, read the statusline's per-account
// usage file (~/.claude/rate-limits.<uuid8>.json) and stop at --stop-pct of
// the weekly limit. Keep an interactive Claude session open on that account
// so the file stays fresh.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

let _sdk = null;
async function sdk() {
  if (!_sdk) {
    const entry = path.join(__dirname, '../../node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs');
    _sdk = await import(pathToFileURL(entry).href);
  }
  return _sdk;
}

function makeGuard({ limitsFile, stopPct }) {
  if (!limitsFile) return async () => ({ ok: true, used: null });
  const read = () => {
    const j = JSON.parse(fs.readFileSync(limitsFile, 'utf8'));
    const w = j.rate_limits && j.rate_limits.seven_day;
    if (!w || typeof w.used_percentage !== 'number') throw new Error('no seven_day used_percentage');
    return { used: w.used_percentage, ageS: Math.round(Date.now() / 1000 - j.captured_at_epoch) };
  };
  return async () => {
    let u;
    for (let i = 0; ; i++) {
      // An unattended finish (no Claude session to refresh the file) can raise the
      // allowed age; the last known weekly figure is still enforced below.
      const maxAge = Number(process.env.TN_MODERNIZE_MAX_USAGE_AGE_S) || 1800;
      try { u = read(); if (u.ageS < maxAge) break; } catch (e) { u = { err: e.message }; }
      if (i >= 10) throw new Error(`budget guard: usage file stale or unreadable (${JSON.stringify(u)}); keep a Claude session open on this account`);
      await new Promise((r) => setTimeout(r, 60000));
    }
    if (u.used >= stopPct) throw new Error(`budget guard: weekly usage ${u.used}% >= ${stopPct}%`);
    return { ok: true, used: u.used };
  };
}

/**
 * One tools-free Claude turn. Returns { text, usage, costUsd, ms, subtype }.
 * The SDK's own login (CLAUDE_CONFIG_DIR) is used: API keys are stripped from
 * the child env so a stray key never bills a different account.
 */
async function claude({ model, system, prompt, effort = 'medium', timeoutMs = 10 * 60 * 1000, guard }) {
  if (guard) await guard();
  const { query } = await sdk();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tn-modernize-'));
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const options = {
    cwd, abortController: ac, model, systemPrompt: system, env,
    tools: [], allowedTools: [], mcpServers: {}, strictMcpConfig: true, settingSources: [],
    maxTurns: 1, persistSession: false, thinking: { type: 'adaptive' }, effort,
  };
  const t0 = Date.now();
  let final = null;
  try {
    for await (const m of query({ prompt, options })) if (m.type === 'result') final = m;
  } finally {
    clearTimeout(timer);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
  if (!final) throw new Error('sdk: no result message');
  return { text: final.result || '', usage: final.usage || null, costUsd: final.total_cost_usd ?? null, ms: Date.now() - t0, subtype: final.subtype };
}

/** First JSON object in a reply, ignoring code fences or stray text around it. */
function parseJson(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('no JSON object in reply');
  return JSON.parse(s.slice(start, end + 1));
}

// ---------------------------------------------------------------------------
// openrouter — one chat completion on a non-Claude writer (D4 bake-off), paid
// per token on OPENROUTER_API_KEY. Same return shape as claude().
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// OpenRouter money. Three things can run short: the account's credit balance
// (auto top-up adds $22 when it falls to $3, Benjamin 2026-12-17, and calls can
// fail with 402 until it lands), the key's monthly limit, and the member budget.
// Before each batch, and after any 402 or limit error, a run waits until all
// three have at least TN_MODERNIZE_MIN_USD (default $1), checking once a minute,
// for up to TN_MODERNIZE_FUNDS_WAIT_H hours (default 48). Nothing is lost while
// it waits: the batch simply has not been sent yet, or is sent again.
// ---------------------------------------------------------------------------

const OR_API = 'https://openrouter.ai/api/v1';
const io = { fetch: (...a) => fetch(...a), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), log: (m) => console.error(m) };

/** { usd, parts } where usd is the smallest of credit balance, key limit left and budget left (null parts ignored). */
async function openrouterFunds(key) {
  const h = { headers: { Authorization: `Bearer ${key}` } };
  const [c, k] = await Promise.all([io.fetch(`${OR_API}/credits`, h), io.fetch(`${OR_API}/key`, h)]);
  if (!c.ok || !k.ok) throw new Error(`funds check: HTTP ${c.status}/${k.status}`);
  const cd = (await c.json()).data || {};
  const kd = (await k.json()).data || {};
  const budgets = (kd.budgets || []).map((b) => b.remaining_usd).filter((x) => typeof x === 'number');
  const parts = {
    credit: typeof cd.total_credits === 'number' ? cd.total_credits - (cd.total_usage || 0) : null,
    key: typeof kd.limit_remaining === 'number' ? kd.limit_remaining : null,
    budget: budgets.length ? Math.min(...budgets) : null,
  };
  const known = Object.values(parts).filter((x) => x !== null);
  return { usd: known.length ? Math.min(...known) : Infinity, parts };
}

async function waitForFunds(key, why = 'before batch') {
  const minUsd = Number(process.env.TN_MODERNIZE_MIN_USD || 1);
  const maxMs = Number(process.env.TN_MODERNIZE_FUNDS_WAIT_H || 48) * 3600 * 1000;
  const pollMs = Number(process.env.TN_MODERNIZE_FUNDS_POLL_S || 60) * 1000;
  const t0 = Date.now();
  let said = false;
  for (;;) {
    let f = null;
    try { f = await openrouterFunds(key); } catch (e) { f = { usd: -1, parts: { error: e.message } }; }
    if (f.usd >= minUsd) {
      if (said) io.log(`[funds] OpenRouter funds back ($${f.usd.toFixed(2)}); continuing`);
      return f;
    }
    if (!said) {
      io.log(`[funds] PAUSED ${why}: OpenRouter funds below $${minUsd} (${JSON.stringify(f.parts)}). Waiting for a top-up; checking every ${pollMs / 1000}s for up to ${maxMs / 3600000}h.`);
      said = true;
    }
    if (Date.now() - t0 >= maxMs) throw new Error(`openrouter: funds still below $${minUsd} after ${maxMs / 3600000}h (${JSON.stringify(f.parts)})`);
    await io.sleep(pollMs);
  }
}

// The rewrite run has its own key (Benjamin 2026-12-17), so its looser data
// policy never applies to the code-review key (OPENROUTER_API_KEY).
// Look the rewrite key up on its own first: keyFromEnv checks the environment for
// every name before the file, and sessions export OPENROUTER_API_KEY.
const orKey = () => keyFromEnv('OPENROUTER_RETENTION_KEY') || keyFromEnv('OPENROUTER_API_KEY');
// TN_MODERNIZE_OR_ONLY=baidu,... sends only to those hosts, no fallback (for tracing a host).
const orOnly = () => { const o = String(process.env.TN_MODERNIZE_OR_ONLY || '').split(',').map((x) => x.trim()).filter(Boolean); return o.length ? { only: o, allow_fallbacks: false } : {}; };
// TN_MODERNIZE_OR_ORDER=streamlake,siliconflow tries those hosts first, in order, then
// falls back as usual. OpenRouter's price sort reads list prices and ignores a
// host's discount, so a discounted host has to be named here.
const orOrder = () => String(process.env.TN_MODERNIZE_OR_ORDER || '').split(',').map((x) => x.trim()).filter(Boolean);
const orQuant = () => String(process.env.TN_MODERNIZE_OR_QUANT ?? 'fp8,fp16,bf16').split(',').map((x) => x.trim()).filter(Boolean);

/** A reply that means "out of money" rather than a bad request: 402, or a key/budget limit. */
function isFundsError(status, body) {
  return status === 402 || ((status === 403 || status === 429) && /credit|limit exceeded|key limit|budget|insufficient/i.test(body));
}

async function openrouter({ model, system, prompt, effort = 'medium', timeoutMs = 10 * 60 * 1000, tries = 3 }) {
  const key = orKey();
  if (!key) throw new Error('openrouter: set OPENROUTER_RETENTION_KEY or OPENROUTER_API_KEY in the environment or ~/.config/ai-keys.env');
  const t0 = Date.now();
  for (let i = 0; ; i++) {
    let res;
    try {
      res = await io.fetch(`${OR_API}/chat/completions`, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'X-Title': 'tn-modernize' },
      body: JSON.stringify({
        model, reasoning: { effort }, usage: { include: true },
        // Only full-precision-enough hosts (Benjamin 2026-12-17: the cheapest DeepSeek host runs fp4).
        // TN_MODERNIZE_OR_QUANT="" turns the filter off.
        // Cheapest qualifying host first (DeepInfra answered at 1.5x Baidu/StreamLake's price before this).
        provider: { ...(orOrder().length ? { order: orOrder() } : { sort: 'price' }), ...(orQuant().length ? { quantizations: orQuant() } : {}), ...orOnly() },
        messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
      }),
      });
    } catch (e) {
      // A slow provider (deepseek-v4-pro took over 10 minutes on 20 rows) times out; try again.
      if (e.name === 'TimeoutError' && i < tries - 1) continue;
      throw new Error(`openrouter: ${e.name}: ${e.message}`);
    }
    if (res.ok) {
      const r = await res.json();
      const c = r.choices && r.choices[0];
      return { text: (c && c.message && c.message.content) || '', usage: r.usage || null, costUsd: r.usage && r.usage.cost != null ? r.usage.cost : null,
        ms: Date.now() - t0, subtype: (c && c.finish_reason) || null, provider: r.provider || null, id: r.id || null };
    }
    const body = await res.text();
    if (isFundsError(res.status, body)) {
      // Out of money is not a failed try: wait for the top-up, then send the same request again.
      await waitForFunds(key, `after HTTP ${res.status} (${body.slice(0, 120)})`);
      i--;
      continue;
    }
    if ([429, 500, 502, 503, 504].includes(res.status) && i < tries - 1) {
      await io.sleep(5000 * 2 ** i);
      continue;
    }
    throw new Error(`openrouter: HTTP ${res.status} ${body.slice(0, 300)}`);
  }
}

/** A writer id with a slash ("openai/gpt-6.1-terra") goes to OpenRouter; anything else is a Claude model. */
function writer(opts) {
  return String(opts.model).includes('/') ? openrouter(opts) : claude(opts);
}

// ---------------------------------------------------------------------------
// jev — https://api.typesafe.ai/v1/systemone (wire format verified 2026-10-16
// in ~/repos/JevBP-QA: body {model, state, questions}; a noul answer is a
// probability, either bare or as {noul: p}).
// ---------------------------------------------------------------------------

const JEV_URL = 'https://api.typesafe.ai/v1/systemone';
const JEV_USD_PER_INPUT_TOKEN = 0.042 / 1e6; // typesafe.ai pricing, Oct 2026; output is free

function keyFromEnv(...names) {
  for (const n of names) if (process.env[n]) return process.env[n];
  const file = path.join(os.homedir(), '.config/ai-keys.env');
  if (fs.existsSync(file)) {
    const vals = {};
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = line.replace(/^export\s+/, '').match(/^([A-Z0-9_]+)=(.*)$/);
      if (m) vals[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, '');
    }
    for (const n of names) if (vals[n]) return vals[n];
  }
  return null;
}

async function jev({ state, questions, model = 'jev-latest', tries = 4 }) {
  const key = keyFromEnv('TYPESAFE_API_KEY_TN_MODERNIZE', 'TYPESAFE_API_KEY');
  if (!key) throw new Error('jev: set TYPESAFE_API_KEY_TN_MODERNIZE (or TYPESAFE_API_KEY) in the environment or ~/.config/ai-keys.env');
  const t0 = Date.now();
  for (let i = 0; ; i++) {
    const res = await fetch(JEV_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, state, questions }),
    });
    if (res.ok) {
      const r = await res.json();
      const p = {};
      for (const [name, a] of Object.entries(r.answers || {})) p[name] = typeof a === 'number' ? a : Number(a && a.noul);
      const tokens = r.usage && r.usage.input_tokens;
      return { p, model: r.model, inputTokens: tokens ?? null, costUsd: tokens ? tokens * JEV_USD_PER_INPUT_TOKEN : null, ms: Date.now() - t0 };
    }
    if ([429, 500, 502, 503, 504].includes(res.status) && i < tries - 1) {
      await new Promise((r) => setTimeout(r, 2000 * 2 ** i));
      continue;
    }
    throw new Error(`jev: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  }
}

module.exports = { claude, openrouter, writer, jev, parseJson, makeGuard, keyFromEnv, openrouterFunds, waitForFunds, isFundsError, orKey, _io: io };
