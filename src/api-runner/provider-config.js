// provider-config.js — single source of truth for API provider settings

const fs = require('fs');

const DEFAULT_PROVIDER_CONFIGS = {
  claude: {
    // defaultModel / modelAliases feed the raw Messages API paths
    // (providers/claude.js, lib/translate-llm.js), which need a concrete id.
    defaultModel: 'claude-opus-5-5',
    // Agent SDK paths (claude-runner difficulty tiers, BP_AUTO_MODEL routing)
    // send the bare 'opus' alias, so the Opus they run is whatever the installed
    // @anthropic-ai/claude-agent-sdk maps 'opus' to (it moves on SDK upgrades,
    // or override it with the ANTHROPIC_DEFAULT_OPUS_MODEL env var).
    difficultyModel: 'opus',
    secretName: 'anthropic_api_key',
    envName: 'ANTHROPIC_API_KEY',
    modelAliases: {
      opus: 'claude-opus-5-5',
      sonnet: 'claude-sonnet-4-6',
      haiku: 'claude-haiku-4-5-20251001',
      'claude-haiku-4-5': 'claude-haiku-4-5-20251001',
    },
    // Effort/thinking-level -> Claude tier (cost routing): low-effort phases to
    // Haiku, validation to Sonnet, generation to Opus. The JSON config overrides
    // this at runtime; kept in sync so a missing config file still routes.
    autoModelByThinking: {
      none: 'claude-haiku-4-5-20251001',
      low: 'claude-haiku-4-5-20251001',
      medium: 'claude-sonnet-4-6',
      high: 'opus',
      xhigh: 'opus',
      max: 'opus',
    },
    models: {
      'claude-opus-5-5': { label: 'Claude Opus 5.5', inputPer1M: 4.0, outputPer1M: 20.0, cacheReadPer1M: 0.2 },
      'claude-opus-5': { label: 'Claude Opus 5', inputPer1M: 5.0, outputPer1M: 25.0 },
      'claude-opus-4-8': { label: 'Claude Opus 4.8', inputPer1M: 5.0, outputPer1M: 25.0 },
      'claude-opus-4-7': { label: 'Claude Opus 4.7', inputPer1M: 5.0, outputPer1M: 25.0 },
      'claude-sonnet-5': { label: 'Claude Sonnet 5', inputPer1M: 3.0, outputPer1M: 15.0 },
      'claude-sonnet-4-6': { label: 'Claude Sonnet 4.6', inputPer1M: 3.0, outputPer1M: 15.0 },
      'claude-haiku-4-5-20251001': { label: 'Claude Haiku 4.5', inputPer1M: 0.8, outputPer1M: 4.0 },
    },
  },
  openai: {
    defaultModel: 'gpt-5.4',
    secretName: 'openai_api_key',
    envName: 'OPENAI_API_KEY',
    modelAliases: {
      opus: 'gpt-5.4',
      sonnet: 'gpt-5.4-mini',
      haiku: 'gpt-5.4-nano',
      'gpt-5.1-mini': 'gpt-5.4-mini',
    },
    models: {
      'gpt-4.1': { label: 'GPT 4.1', inputPer1M: 2.0, outputPer1M: 8.0 },
      'gpt-5.3': { label: 'GPT 5.3', inputPer1M: 4.0, outputPer1M: 16.0 },
      'gpt-5.4': { label: 'GPT 5.4', inputPer1M: 5.0, outputPer1M: 20.0 },
      'gpt-5.4-mini': { label: 'GPT 5.4 mini', inputPer1M: 0.8, outputPer1M: 3.2 },
      'gpt-5.4-nano': { label: 'GPT 5.4 nano', inputPer1M: 0.2, outputPer1M: 0.8 },
      'o3': { label: 'o3', inputPer1M: 2.5, outputPer1M: 10.0 },
      'o4-mini': { label: 'o4 mini', inputPer1M: 0.5, outputPer1M: 2.0 },
      'gpt-5.5': { label: 'GPT 5.5', inputPer1M: 5.0, outputPer1M: 30.0 },
      'gpt-5.6-sol': { label: 'GPT 5.6 Sol', inputPer1M: 5.0, outputPer1M: 30.0 },
      'gpt-5.6-terra': { label: 'GPT 5.6 Terra', inputPer1M: 2.0, outputPer1M: 12.0 },
      'gpt-5.6-luna': { label: 'GPT 5.6 Luna', inputPer1M: 0.2, outputPer1M: 1.2 },
    },
  },
  gemini: {
    defaultModel: 'gemini-3.1-pro-preview',
    secretName: 'google_api_key',
    envName: 'GOOGLE_API_KEY',
    modelAliases: {
      opus: 'gemini-3.1-pro-preview',
      sonnet: 'gemini-2.5-pro',
      haiku: 'gemini-3-flash-preview',
    },
    models: {
      'gemini-3.1-pro-preview': { label: 'Gemini 3.1 Pro (preview)', inputPer1M: 1.25, outputPer1M: 10.0 },
      'gemini-3-pro-preview': { label: 'Gemini 3 Pro (preview)', inputPer1M: 1.25, outputPer1M: 10.0 },
      'gemini-3-flash-preview': { label: 'Gemini 3 Flash (preview)', inputPer1M: 0.15, outputPer1M: 0.6 },
      'gemini-2.5-pro': { label: 'Gemini 2.5 Pro', inputPer1M: 1.25, outputPer1M: 10.0 },
      'gemini-2.5-flash': { label: 'Gemini 2.5 Flash', inputPer1M: 0.15, outputPer1M: 0.6 },
      'gemini-3.6-flash': { label: 'Gemini 3.6 Flash', inputPer1M: 1.5, outputPer1M: 7.5 },
      'gemini-3.7-flash': { label: 'Gemini 3.7 Flash', inputPer1M: 0.75, outputPer1M: 3.75 },
      'gemini-3.8-flash': { label: 'Gemini 3.8 Flash', inputPer1M: 0.75, outputPer1M: 3.75 },
      // Google's pricing page, checked 2026-12-01 (Gemini 4 list prices doubled that day).
      'gemini-4-carbon': { label: 'Gemini 4 Carbon', inputPer1M: 4.0, outputPer1M: 20.0 },
      'gemini-4-argon': { label: 'Gemini 4 Argon', inputPer1M: 4.0, outputPer1M: 20.0 },
      'gemini-4-neon': { label: 'Gemini 4 Neon', inputPer1M: 3.0, outputPer1M: 15.0 },
      'gemini-4-hydrogen': { label: 'Gemini 4 Hydrogen', inputPer1M: 1.5, outputPer1M: 7.5 },
    },
    fallbackModels: {
      'gemini-3.1-pro-preview': ['gemini-3-pro-preview', 'gemini-2.5-pro'],
      'gemini-3-pro-preview': ['gemini-2.5-pro'],
      'gemini-3-flash-preview': ['gemini-2.5-flash'],
    },
  },
  xai: {
    defaultModel: 'grok-4.20-reasoning',
    secretName: 'xai_api_key',
    envName: 'XAI_API_KEY',
    baseUrl: 'https://api.x.ai/v1',
    modelAliases: {
      opus: 'grok-4.20-reasoning',
      sonnet: 'grok-4.20-reasoning',
      haiku: 'grok-4-1-fast-non-reasoning',
    },
    models: {
      'grok-4.20-reasoning': { label: 'Grok 4.20 (reasoning)', inputPer1M: 3.0, outputPer1M: 15.0 },
      'grok-4-0709': { label: 'Grok 4', inputPer1M: 3.0, outputPer1M: 9.0 },
      'grok-4-1-fast-reasoning': { label: 'Grok 4.1 Fast (reasoning)', inputPer1M: 3.0, outputPer1M: 9.0 },
      'grok-4-1-fast-non-reasoning': { label: 'Grok 4.1 Fast (no CoT)', inputPer1M: 3.0, outputPer1M: 9.0 },
      'grok-3': { label: 'Grok 3', inputPer1M: 3.0, outputPer1M: 15.0 },
      'grok-3-mini': { label: 'Grok 3 Mini', inputPer1M: 0.3, outputPer1M: 0.5 },
      'grok-4.5': { label: 'Grok 4.5', inputPer1M: 2.0, outputPer1M: 6.0 },
      'grok-4.3': { label: 'Grok 4.3', inputPer1M: 1.25, outputPer1M: 2.5 },
    },
    autoModelByThinking: {
      low: 'grok-4-1-fast-non-reasoning',
      medium: 'grok-4.20-reasoning',
      high: 'grok-4.20-reasoning',
      max: 'grok-4.20-reasoning',
      none: 'grok-4-1-fast-non-reasoning',
    },
    reasoningEffortModels: ['grok-3-mini'],
    fallbackModels: {
      'grok-4.20-reasoning': ['grok-4-1-fast-reasoning', 'grok-4-0709', 'grok-4-1-fast-non-reasoning', 'grok-3-mini'],
      'grok-4-1-fast-reasoning': ['grok-4-0709', 'grok-4-1-fast-non-reasoning', 'grok-3-mini'],
      'grok-4-0709': ['grok-4-1-fast-non-reasoning', 'grok-3-mini'],
    },
  },
  groq: {
    defaultModel: 'meta-llama/llama-4-scout-17b-16e-instruct',
    secretName: 'openai_api_key',
    envName: 'OPENAI_API_KEY',
    baseUrl: 'https://api.groq.com/openai/v1',
    modelAliases: {
      opus: 'qwen/qwen3-32b',
      sonnet: 'meta-llama/llama-4-scout-17b-16e-instruct',
      haiku: 'meta-llama/llama-4-scout-17b-16e-instruct',
    },
    models: {
      'meta-llama/llama-4-scout-17b-16e-instruct': { label: 'Llama 4 Scout', inputPer1M: 0.2, outputPer1M: 0.2 },
      'qwen/qwen3-32b': { label: 'Qwen3 32B', inputPer1M: 0.29, outputPer1M: 0.39 },
    },
  },
  deepseek: {
    defaultModel: 'deepseek-chat',
    secretName: 'openai_api_key',
    envName: 'OPENAI_API_KEY',
    baseUrl: 'https://api.deepseek.com',
    modelAliases: {
      opus: 'deepseek-reasoner',
      sonnet: 'deepseek-chat',
      haiku: 'deepseek-chat',
    },
    models: {
      'deepseek-chat': { label: 'DeepSeek Chat', inputPer1M: 0.27, outputPer1M: 1.1 },
      'deepseek-reasoner': { label: 'DeepSeek Reasoner', inputPer1M: 0.55, outputPer1M: 2.19 },
    },
  },
  mistral: {
    defaultModel: 'mistral-large-latest',
    secretName: 'openai_api_key',
    envName: 'OPENAI_API_KEY',
    baseUrl: 'https://api.mistral.ai/v1',
    modelAliases: {
      opus: 'mistral-large-latest',
      sonnet: 'mistral-medium-latest',
      haiku: 'mistral-medium-latest',
    },
    models: {
      'mistral-large-latest': { label: 'Mistral Large', inputPer1M: 2.0, outputPer1M: 6.0 },
      'mistral-medium-latest': { label: 'Mistral Medium', inputPer1M: 0.6, outputPer1M: 1.8 },
    },
  },
};

const CONFIG_PATH_CANDIDATES = [
  '/config/model-provider-config.json',
  '/srv/bot/config/model-provider-config.json',
];

const overrideCache = {
  path: null,
  mtimeMs: null,
  merged: DEFAULT_PROVIDER_CONFIGS,
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function getConfigPath() {
  const envPath = process.env.MODEL_PROVIDER_CONFIG_FILE;
  if (envPath && fs.existsSync(envPath)) return envPath;
  for (const candidate of CONFIG_PATH_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function readJsonFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

function normalizeOverrides(parsed) {
  if (!parsed || typeof parsed !== 'object') return {};
  if (parsed.providers && typeof parsed.providers === 'object') return parsed.providers;
  return parsed;
}

function mergeProvider(baseCfg, overrideCfg) {
  const merged = { ...baseCfg, ...overrideCfg };
  if (baseCfg?.models || overrideCfg?.models) {
    merged.models = { ...(baseCfg?.models || {}), ...(overrideCfg?.models || {}) };
  }
  if (baseCfg?.autoModelByThinking || overrideCfg?.autoModelByThinking) {
    merged.autoModelByThinking = {
      ...(baseCfg?.autoModelByThinking || {}),
      ...(overrideCfg?.autoModelByThinking || {}),
    };
  }
  if (baseCfg?.modelAliases || overrideCfg?.modelAliases) {
    merged.modelAliases = {
      ...(baseCfg?.modelAliases || {}),
      ...(overrideCfg?.modelAliases || {}),
    };
  }
  if (baseCfg?.fallbackModels || overrideCfg?.fallbackModels) {
    merged.fallbackModels = {
      ...(baseCfg?.fallbackModels || {}),
      ...(overrideCfg?.fallbackModels || {}),
    };
  }
  if (Array.isArray(overrideCfg?.reasoningEffortModels)) {
    merged.reasoningEffortModels = [...overrideCfg.reasoningEffortModels];
  } else if (Array.isArray(baseCfg?.reasoningEffortModels)) {
    merged.reasoningEffortModels = [...baseCfg.reasoningEffortModels];
  }
  return merged;
}

function mergeProviderConfigs(baseConfigs, overrideConfigs) {
  const merged = clone(baseConfigs);
  for (const [provider, overrideCfg] of Object.entries(overrideConfigs)) {
    const baseCfg = merged[provider] || {};
    merged[provider] = mergeProvider(baseCfg, overrideCfg || {});
  }
  return merged;
}

function getResolvedProviderConfigs() {
  const configPath = getConfigPath();
  if (!configPath) return DEFAULT_PROVIDER_CONFIGS;

  try {
    const stat = fs.statSync(configPath);
    if (
      overrideCache.path === configPath &&
      overrideCache.mtimeMs === stat.mtimeMs &&
      overrideCache.merged
    ) {
      return overrideCache.merged;
    }

    const parsed = readJsonFile(configPath);
    const overrides = normalizeOverrides(parsed);
    const merged = mergeProviderConfigs(DEFAULT_PROVIDER_CONFIGS, overrides);

    overrideCache.path = configPath;
    overrideCache.mtimeMs = stat.mtimeMs;
    overrideCache.merged = merged;
    return merged;
  } catch (error) {
    console.warn(`[provider-config] Failed to load ${configPath}: ${error.message}`);
    return DEFAULT_PROVIDER_CONFIGS;
  }
}

function getProviderConfig(provider) {
  const cfg = getResolvedProviderConfigs()[provider];
  if (!cfg) throw new Error(`Unknown provider: ${provider}`);
  return cfg;
}

function getProviderNames() {
  return Object.keys(getResolvedProviderConfigs());
}

function resolveXaiModel(model, thinking) {
  const cfg = getProviderConfig('xai');
  if (model) return cfg.modelAliases?.[model] || model;
  return cfg.autoModelByThinking[thinking || 'medium'] || cfg.defaultModel;
}

// Provider-agnostic auto-model resolver (Phase 3 cost routing). An explicit
// model always wins (alias-resolved). Otherwise map the effort/thinking level
// via the provider's `autoModelByThinking`, falling back to `defaultModel`.
// Null-safe (unlike resolveXaiModel's hard index) so a provider without the map
// just uses its default.
function resolveAutoModel(provider, model, thinking) {
  const cfg = getProviderConfig(provider);
  if (model) return cfg.modelAliases?.[model] || model;
  const map = cfg.autoModelByThinking;
  if (!map) return cfg.defaultModel;
  return map[thinking || 'medium'] || cfg.defaultModel;
}

function resolveProviderModel(provider, model) {
  const cfg = getProviderConfig(provider);
  const candidate = model || cfg.defaultModel;
  if (typeof candidate !== 'string') return candidate;
  // hasOwnProperty guard: an unguarded cfg.modelAliases[candidate] read lets
  // candidate values like "toString"/"constructor"/"__proto__" resolve to an
  // inherited Object.prototype member instead of undefined, bypassing validation.
  const aliases = cfg.modelAliases;
  if (aliases && Object.prototype.hasOwnProperty.call(aliases, candidate)) return aliases[candidate];
  return candidate;
}

// Difficulty-based selection. Jobs declare a DIFFICULTY tier (low/medium/high),
// never a specific model. Difficulty maps to reasoning EFFORT on the top model
// (Opus): every tier runs Opus, and the tier controls how hard it thinks.
// Rationale: the clean JOS 3 A/B showed Opus is both higher-quality AND fewer
// tokens than Sonnet on the heavy pipeline work, so downgrading the model class
// to save cost was a false economy (and weak models mishandled USFM shape in the
// split/merge orchestration). The cost/latency lever is now thinking effort, not
// model class. Pair resolveDifficultyModel (-> Opus) with resolveDifficultyEffort
// (-> the tier as an EffortLevel).
// Per-run overrides:
//   - BP_FORCE_MODEL  : force EVERY job onto one model/alias (whole-pipeline A/B knob).
//   - BP_MODEL_{LOW,MEDIUM,HIGH} : pin a tier to a specific model for a run.
// Non-tier values (opus/sonnet/haiku/concrete/undefined) pass through UNCHANGED.
const DIFFICULTY_TIERS = { low: 'BP_MODEL_LOW', medium: 'BP_MODEL_MEDIUM', high: 'BP_MODEL_HIGH' };
function isDifficultyTier(x) {
  return typeof x === 'string' && Object.prototype.hasOwnProperty.call(DIFFICULTY_TIERS, x.toLowerCase());
}
function topModel(cfg) {
  return cfg.difficultyModel || cfg.modelAliases?.opus || cfg.defaultModel;
}
function resolveDifficultyModel(provider, requested) {
  let cfg;
  try { cfg = getProviderConfig(provider); } catch { return requested; }
  // 'opus' maps to the top model (the bare SDK alias for claude), not the
  // raw-API concrete id in modelAliases.
  const pin = (v) => (v.toLowerCase() === 'opus' ? topModel(cfg) : cfg.modelAliases?.[v] || v);
  const force = process.env.BP_FORCE_MODEL;
  if (force) return pin(force);
  if (isDifficultyTier(requested)) {
    const tier = requested.toLowerCase();
    const override = process.env[DIFFICULTY_TIERS[tier]];
    if (override) return pin(override);
    return topModel(cfg); // every tier runs the top model; the tier is an EFFORT level
  }
  return requested;
}
// Difficulty tier -> reasoning EffortLevel ('low'|'medium'|'high'). This is the
// cost/latency lever now that all tiers share one model. Returns null for
// non-tier inputs (no effort override) and when a per-run BP_MODEL_* pin is set
// (an explicit model pin opts out of the effort mapping).
function resolveDifficultyEffort(requested) {
  if (process.env.BP_FORCE_MODEL) return null;
  if (!isDifficultyTier(requested)) return null;
  const tier = requested.toLowerCase();
  if (process.env[DIFFICULTY_TIERS[tier]]) return null;
  return tier;
}

function isConfiguredModel(provider, model) {
  if (!model || typeof model !== 'string') return false;
  const cfg = getProviderConfig(provider);
  // hasOwnProperty guard — see resolveProviderModel above for the same reason.
  return !!(cfg.models && Object.prototype.hasOwnProperty.call(cfg.models, model));
}

function assertProviderModel(provider, model) {
  const cfg = getProviderConfig(provider);
  const resolved = resolveProviderModel(provider, model);
  if (typeof resolved !== 'string' || isConfiguredModel(provider, resolved)) {
    return resolved;
  }

  const validAliases = Object.keys(cfg.modelAliases || {});
  const validModels = Object.keys(cfg.models || {});
  throw new Error(
    `Unknown ${provider} model "${model}". Valid aliases: ${validAliases.join(', ') || '(none)'}; valid models: ${validModels.join(', ')}`
  );
}

function getFallbackModel(provider, currentModel, attemptedModels = new Set()) {
  const cfg = getProviderConfig(provider);
  const resolvedCurrent = resolveProviderModel(provider, currentModel || cfg.defaultModel);
  const candidates = cfg.fallbackModels?.[resolvedCurrent] || [];
  for (const candidate of candidates) {
    const resolved = resolveProviderModel(provider, candidate);
    if (!attemptedModels.has(resolved) && isConfiguredModel(provider, resolved)) {
      return resolved;
    }
  }
  return null;
}

module.exports = {
  DEFAULT_PROVIDER_CONFIGS,
  getResolvedProviderConfigs,
  getProviderConfig,
  getProviderNames,
  resolveProviderModel,
  resolveDifficultyModel,
  resolveDifficultyEffort,
  isDifficultyTier,
  resolveXaiModel,
  resolveAutoModel,
  isConfiguredModel,
  assertProviderModel,
  getFallbackModel,
};
