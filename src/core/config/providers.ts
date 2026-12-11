/**
 * 模型配置层
 * 设计要点：
 * ① 代码里不硬编码任何 provider（地址/密钥/模型名全在配置里）
 */
import { readFile } from 'node:fs/promises';
import { setGuardDir, setGuardLimits } from '../guard/index.js';
import type { GuardLimits } from '../guard/usage.js';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 协议类型 */
export type ApiProtocol = 'openai' | 'rerank' | 'systemone' | 'dsh';

/** provider 连接信息 */
export interface ProviderConfig {
  name: string;
  baseUrl: string;
  apiKey: string;
  api: ApiProtocol;
}

/** 角色 */
export type RoleName =
  | 'embed'
  | 'rerank'
  | 'llm'
  | 'decision'
  | 'decisionfallback'
  | 'translate'
  | 'distill'
  | 'judge';

export const ALL_ROLES: RoleName[] = [
  'embed', 'rerank', 'llm',
  'decision', 'decisionfallback', 'translate',
  'distill', 'judge',
];

export const REQUIRED_ROLES: RoleName[] = ['embed', 'rerank', 'llm'];

/** 角色配置 */
export interface RoleConfig {
  role: RoleName;
  provider: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  api: ApiProtocol;
}

/** SOURCE 三档 */
export type SourceTier = 'auto' | 'session' | 'configured';

/** 默认免费特征后缀（参考模型选择器 Plus） */
export const DEFAULT_FREE_SUFFIXES = [':free', '-free', '×0.00', '0.00', '免费'];

/** 判断模型名是否带免费特征 */
export function isFreeModel(modelName: string, suffixes?: string[]): boolean {
  const list = suffixes ?? DEFAULT_FREE_SUFFIXES;
  const lower = modelName.toLowerCase();
  return list.some(s => lower.includes(s.toLowerCase()));
}

/**
 * 解析 distill/judge 的实际模型来源。
 * SOURCE 三档：
 * auto 会话模型带免费特征 → 用会话模型；否则 → 用配置模型
 * session 强制用会话模型
 * configured 强制用配置模型
 */
export function resolveSourceModel(opts: {
  source: SourceTier;
  configured: RoleConfig | undefined;
  sessionModel: string | undefined;
  freeSuffixes?: string[];
}): { model: string; fromSession: boolean } | undefined {
  const { source, configured, sessionModel, freeSuffixes } = opts;

  switch (source) {
    case 'session': {
      if (!sessionModel) return undefined;
      return { model: sessionModel, fromSession: true };
    }
    case 'configured': {
      if (!configured) return undefined;
      return { model: configured.model, fromSession: false };
    }
    case 'auto':
    default: {
      if (sessionModel && isFreeModel(sessionModel, freeSuffixes)) {
        return { model: sessionModel, fromSession: true };
      }
      if (configured) return { model: configured.model, fromSession: false };
      return undefined;
    }
  }
}

/** 完整配置 */
export interface ModelConfig {
  providers: Map<string, ProviderConfig>;
  roles: Map<RoleName, RoleConfig>;
  /** 缺失的必需角色 */
  missingRequired: RoleName[];
  /** distill/judge 的 SOURCE 档位 */
  sourceTiers: { distill: SourceTier; judge: SourceTier };
  /** 会话模型名（外部传入，可能为 undefined）*/
  sessionModel: string | undefined;
  /** 免费特征后缀 */
  freeSuffixes: string[];
  /** 成本护栏阈值（§1.2）。与 guard/usage.ts 的 GuardLimits 同构 —— 单一信息源，不重复定义 */
  guard: GuardLimits;
  source: string;
}

/** 解析 .env 格式 */
export function parseEnvFile(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, '');
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key) out.set(key, val);
  }
  return out;
}

/** 从键值对提取 providers */
function extractProviders(env: Map<string, string>): Map<string, ProviderConfig> {
  const providers = new Map<string, ProviderConfig>();
  const names = new Set<string>();
  for (const key of env.keys()) {
    const m = key.match(/^AI_MEMORY_PROVIDER_([A-Z0-9_]+)_(?:API|BASE_URL)$/);
    if (m) names.add(m[1]);
  }

  for (const upper of names) {
    const name = upper.toLowerCase();
    const baseUrl = env.get(`AI_MEMORY_PROVIDER_${upper}_BASE_URL`) ?? '';
    const apiKey = env.get(`AI_MEMORY_PROVIDER_${upper}_API_KEY`) ?? '';
    const rawApi = env.get(`AI_MEMORY_PROVIDER_${upper}_API`);

    if (!rawApi && !baseUrl) continue;

    const api = (rawApi ?? 'openai') as ApiProtocol;

    if (api === 'dsh') {
      providers.set(name, { name, baseUrl: '', apiKey: '', api });
      continue;
    }
    if (!baseUrl) continue;
    providers.set(name, { name, baseUrl, apiKey, api });
  }
  return providers;
}

/** 从键值对提取 roles */
function extractRoles(env: Map<string, string>, providers: Map<string, ProviderConfig>): Map<RoleName, RoleConfig> {
  const roles = new Map<RoleName, RoleConfig>();
  for (const role of ALL_ROLES) {
    const upper = role.toUpperCase();
    const providerName = env.get(`AI_MEMORY_ROLE_${upper}_PROVIDER`)?.trim().toLowerCase();
    const model = env.get(`AI_MEMORY_ROLE_${upper}_MODEL`)?.trim();
    if (!providerName || !model) continue;

    const provider = providers.get(providerName);
    if (!provider) continue;

    const overrideBase = env.get(`AI_MEMORY_ROLE_${upper}_BASE_URL`)?.trim();
    const overrideKey = env.get(`AI_MEMORY_ROLE_${upper}_API_KEY`)?.trim();

    const overrideApi = env.get(`AI_MEMORY_ROLE_${upper}_API`)?.trim() as ApiProtocol | undefined;
    const api: ApiProtocol = provider.api === 'dsh'
      ? 'dsh'
      : (overrideApi || provider.api);

    roles.set(role, {
      role,
      provider: providerName,
      model,
      baseUrl: overrideBase || provider.baseUrl,
      apiKey: overrideKey || provider.apiKey,
      api,
    });
  }
  return roles;
}

/** 共享库 kb.env 兼容映射 */
function mapSharedLibraryKeys(env: Map<string, string>): Map<string, string> {
  const out = new Map(env);
  const kbKey = env.get('KB_EMBED_KEY');
  const kbBase = env.get('KB_EMBED_BASE');
  if (kbKey && !out.get('AI_MEMORY_PROVIDER_SILICONFLOW_API_KEY')) {
    out.set('AI_MEMORY_PROVIDER_SILICONFLOW_API_KEY', kbKey);
  }
  if (kbBase && !out.get('AI_MEMORY_PROVIDER_SILICONFLOW_BASE_URL')) {
    out.set('AI_MEMORY_PROVIDER_SILICONFLOW_BASE_URL', kbBase);
  }
  return out;
}

async function tryRead(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

function pluginRoot(): string {
  return join(HERE, '../../../');
}

const HERE = dirname(fileURLToPath(import.meta.url));

export interface LoadOptions {
  memoryRoot?: string;
  pluginRoot?: string;
  extraEnvFiles?: string[];
  /** 当前会话模型名（DSH 适配层传入） */
  sessionModel?: string;
}

export async function loadModelConfig(opts: LoadOptions = {}): Promise<ModelConfig> {
  const sources: Array<{ label: string; env: Map<string, string> }> = [];

  const root = opts.pluginRoot ?? join(HERE, '../../../');
  const envPath = join(root, '.env');
  const txt = await tryRead(envPath);
  if (txt) sources.push({ label: envPath, env: parseEnvFile(txt) });

  if (opts.memoryRoot) {
    const mrPath = join(opts.memoryRoot, '.env');
    const mrTxt = await tryRead(mrPath);
    if (mrTxt) sources.push({ label: mrPath, env: parseEnvFile(mrTxt) });
  }

  const procEnv = new Map<string, string>();
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('AI_MEMORY_') && v) procEnv.set(k, v);
  }
  if (procEnv.size) sources.push({ label: 'process.env', env: procEnv });

  const kbPath = join(homedir(), '.config', 'kb', 'kb.env');
  const kbTxt = await tryRead(kbPath);
  if (kbTxt) {
    const mapped = mapSharedLibraryKeys(parseEnvFile(kbTxt));
    sources.push({ label: kbPath, env: mapped });
  }

  const merged = new Map<string, string>();
  for (let i = sources.length - 1; i >= 0; i--) {
    for (const [k, v] of sources[i].env) merged.set(k, v);
  }

  const providers = extractProviders(merged);
  const roles = extractRoles(merged, providers);
  const missingRequired = REQUIRED_ROLES.filter(r => !roles.has(r));

  // SOURCE 三档
  const sourceTierOf = (role: 'distill' | 'judge'): SourceTier => {
    const v = merged.get(`AI_MEMORY_ROLE_${role.toUpperCase()}_SOURCE`)?.trim();
    return v === 'session' || v === 'configured' ? v : 'auto';
  };
  const sourceTiers = {
    distill: sourceTierOf('distill'),
    judge: sourceTierOf('judge'),
  };
  const sessionModel = merged.get('AI_MEMORY_SESSION_MODEL')?.trim() || opts.sessionModel;
  const freeSuffixStr = merged.get('AI_MEMORY_SESSION_FREE_SUFFIX');
  const freeSuffixes = freeSuffixStr
    ? freeSuffixStr.split(',').map(s => s.trim())
    : DEFAULT_FREE_SUFFIXES;

  const num = (k: string, d: number) => {
    const v = merged.get(k);
    const n = v ? Number(v) : NaN;
    return Number.isFinite(n) ? n : d;
  };

  const bool = (k: string, d: boolean) => {
    const v = merged.get(k);
    if (v === undefined || v === "") return d;
    return !(v.toLowerCase() === 'false' || v === '0');
  };

  const guard: GuardLimits = {
    maxCallsPerDay: num('AI_MEMORY_MAX_CALLS_PER_DAY', 5068),
    maxTokensPerDay: num('AI_MEMORY_MAX_TOKENS_PER_DAY', 20_680_000),
    maxTokensPerCall: num('AI_MEMORY_MAX_TOKENS_PER_CALL', 32_000),
    meltdownMinutes: num('AI_MEMORY_MELTDOWN_MINUTES', 60),
    meltdownFailures: num('AI_MEMORY_MELTDOWN_FAILURES', 3),
    maxRerankDocs: num('AI_MEMORY_MAX_RERANK_DOCS', 200),
    benchMaxCallsPerDay: num('AI_MEMORY_MAX_BENCH_CALLS_PER_DAY', 2000),
    benchMaxTokensPerDay: num('AI_MEMORY_MAX_BENCH_TOKENS_PER_DAY', 5_000_000),
    confirmModelSwitch: bool('AI_MEMORY_CONFIRM_MODEL_SWITCH', true),
  };

  // 配置一旦加载完，护栏阈值与账本目录立即同步（一次配置、全局生效）。
  // 刻意放在这里：任何拿到 ModelConfig 的地方都说明配置已就绪，护栏不该等第二次初始化。
  setGuardLimits(guard);
  if (opts.memoryRoot) setGuardDir(opts.memoryRoot);

  return {
    providers,
    roles,
    missingRequired,
    sourceTiers,
    sessionModel,
    freeSuffixes,
    guard,
    source: sources.map(s => s.label).join(' → ') || '(无)',
  };
}

/** 取某个角色；没有就返回 undefined（调用方降级） */
export function roleOf(cfg: ModelConfig, role: RoleName): RoleConfig | undefined {
  return cfg.roles.get(role);
}

export { dirname, fileURLToPath };
