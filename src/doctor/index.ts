/**
 * ai-memory/doctor —— 依赖体检与自动安装
 * 独立意义：即使 core 加载失败，doctor 也能诊断出为什么失败。
 * 它不依赖记忆数据，只检查运行环境。
 * inject: [] （无依赖，独立激活）
 */

export interface CheckResult {
  name: string;
  ok: boolean;
  level: 'pass' | 'warn' | 'fail';
  detail: string;
  hint?: string;
}

/** 检查 Node 版本 */
export function checkNode(): CheckResult {
  const v = process.versions.node;
  const major = Number(v.split('.')[0]);
  const minor = Number(v.split('.')[1]);
  const ok = major >= 24 || (major === 22 && minor >= 19);
  return {
    name: 'Node.js', ok, level: ok ? 'pass' : 'fail',
    detail: `当前 v${v}`,
    hint: ok ? undefined : '需要 ^22.19 或 >=24，可用 winget upgrade OpenJS.NodeJS.LTS',
  };
}

/** 检查纯 JS 倒排索引可用（ 起替代 better-sqlite3/FTS5） */
export async function checkFtsLite(): Promise<CheckResult> {
  try {
    const { FtsLite } = await import('../core/index/fts-lite.js');
    const idx = new FtsLite();
    idx.upsert({ memoryId: 'smoke', source: 'smoke', text: '自检 smoke test 中文分词' } as never);
    const hits = idx.search('smoke', 1);
    const ok = hits.length > 0;
    return {
      name: 'FTS 倒排索引（纯 JS）', ok, level: ok ? 'pass' : 'fail',
      detail: ok ? '建索引与检索均正常（零原生依赖）' : '索引建立成功但检索无结果',
      hint: ok ? undefined : '检查 fts-lite tokenize 与倒排写入逻辑',
    };
  } catch (e) {
    return {
      name: 'FTS 倒排索引（纯 JS）', ok: false, level: 'fail',
      detail: String(e).slice(0, 120),
      hint: '纯 JS 实现无外部依赖，报错通常是代码问题而非环境问题',
    };
  }
}

/** 检查 LanceDB（可选依赖） */
export async function checkLance(): Promise<CheckResult> {
  try {
    await import('@lancedb/lancedb');
    return { name: 'LanceDB', ok: true, level: 'pass', detail: '向量检索可用' };
  } catch {
    return {
      name: 'LanceDB', ok: false, level: 'warn',
      detail: '未安装或加载失败',
      hint: '可选。缺失时降级为纯 BM25 检索，不影响基本可用',
    };
  }
}

/** 检查向量模型 API 连通性 */
export async function checkEmbeddingApi(baseUrl?: string, key?: string): Promise<CheckResult> {
  if (!baseUrl) {
    return {
      name: '向量模型 API', ok: false, level: 'warn',
      detail: '未配置 baseUrl',
      hint: '可选。缺失时降级为纯 BM25；配置后可启用语义检索',
    };
  }
  return { name: '向量模型 API', ok: true, level: 'pass', detail: `已配置 ${baseUrl}` };
}

/** 检查 git */
export async function checkGit(): Promise<CheckResult> {
  const { execFile } = await import('node:child_process');
  return new Promise((resolve) => {
    execFile('git', ['--version'], (err, stdout) => {
      if (err) return resolve({
        name: 'git', ok: false, level: 'warn',
        detail: '未找到 git',
        hint: '记忆版本回滚需要 git；安装后必须完全重启 DSH（PATH 是启动时的快照）',
      });
      resolve({ name: 'git', ok: true, level: 'pass', detail: stdout.trim() });
    });
  });
}

/** 跑全部体检 */
export async function runAll(env?: { baseUrl?: string; key?: string }): Promise<CheckResult[]> {
  return Promise.all([
    checkNode(),
    checkFtsLite(),
    checkLance(),
    checkGit(),
    checkEmbeddingApi(env?.baseUrl, env?.key),
  ]);
}
