/**
 * 一键恢复记忆参数与护栏阈值默认值（白名单制）
 * 恢复范围——只有「调整可能性大」的参数：
 * ✅ 护栏阈值组（AI_MEMORY_MAX_* / AI_MEMORY_MELTDOWN_*）
 */
import { readFile, writeFile, copyFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
/** 出厂模板：插件根目录的 .env.example */
export const TEMPLATE_RELATIVE = join(HERE, "../../../.env.example");

/** 判断一行是不是密钥行（恢复时原样保留） */
function isSecretLine(line: string): boolean {
  return /^(\s*)[A-Z_]*(API_KEY|TOKEN)(\s*[:=])/.test(line);
}

/**
 * 恢复范围白名单：
 * 护栏阈值组 MAX_* / MELTDOWN_*
 * 记忆功能参数组 PARAM_*（参数外置后启用）
 */
function inResetScope(key: string): boolean {
  if (/^AI_MEMORY_MAX_/.test(key)) return true;
  if (/^AI_MEMORY_MELTDOWN_/.test(key)) return true;
  if (/^AI_MEMORY_PARAM_/.test(key)) return true;
  return false;
}

/** 解析 .env 为结构化行 */
function parseLines(text: string) {
  return text.split(/\r?\n/).map(line => {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    return m
      ? { key: m[1], value: m[2], isSecret: isSecretLine(line), inScope: inResetScope(m[1]) }
      : { key: "", value: "", isSecret: false, inScope: false };
  });
}

export interface ResetPreview {
  /** 将被恢复默认的参数项（白名单内、与模板不同的） */
  items: Array<{ key: string; current: string; template: string }>;
  /** 密钥行数（不受影响，仅提示） */
  secretLinesKept: number;
  envExists: boolean;
}

export interface ResetResult {
  ok: boolean;
  /** 备份文件路径（可完整还原） */
  backupPath?: string;
  /** 恢复的参数项数 */
  resetCount: number;
  /** 保留的密钥行数 */
  secretKept: number;
  error?: string;
}

function pluginRoot(): string {
  return join(HERE, "../../../");
}

/** 可选的根目录覆盖（测试用；生产走推断的插件根） */
export interface RootOptions {
  /** 覆盖插件根目录（.env 与 .env.example 都在这里找） */
  pluginRootOverride?: string;
}

function pluginRootOf(opts?: RootOptions): string {
  return opts?.pluginRootOverride ?? pluginRoot();
}

/** 恢复前预览：白名单内、与模板不同的项，供二次确认展示 */
export async function previewReset(opts?: RootOptions): Promise<ResetPreview> {
  const envPath = join(pluginRootOf(opts), ".env");
  const out: ResetPreview = { items: [], secretLinesKept: 0, envExists: false };
  let cur: string;
  try {
    cur = await readFile(envPath, "utf8");
    out.envExists = true;
  } catch { return out; }

  const tplPath = join(pluginRootOf(opts), ".env.example");
  const tpl = await readFile(tplPath, "utf8").catch(() => "");
  const tplMap = new Map<string, string>();
  for (const line of tpl.split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) tplMap.set(m[1], m[2]);
  }

  for (const { key, value, isSecret, inScope } of parseLines(cur)) {
    if (!key) continue;
    if (isSecret) { out.secretLinesKept++; continue; }
    if (!inScope) continue;
    const tplVal = tplMap.get(key);
    if (tplVal !== undefined && tplVal !== value) {
      out.items.push({ key, current: value, template: tplVal });
    }
  }
  return out;
}

/**
 * 执行恢复（调用方先 previewReset 展示并拿到用户确认）。
 * 白名单内的项恢复成模板值；白名单外（provider/模型名/密钥）原样保留。
 */
export async function resetConfig(opts?: RootOptions): Promise<ResetResult> {
  const envPath = join(pluginRootOf(opts), ".env");
  try {
    let cur = "";
    let backupPath: string | undefined;
    try {
      cur = await readFile(envPath, "utf8");
      const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
      backupPath = join(pluginRootOf(opts), ".env.bak-" + stamp);
      await copyFile(envPath, backupPath);
    } catch { /* 原 .env 不存在则无备份 */ }

    const tplPath = join(pluginRootOf(opts), ".env.example");
    const tpl = await readFile(tplPath, "utf8");
    const curMap = new Map<string, string>();
    for (const { key, value } of parseLines(cur)) {
      if (key) curMap.set(key, value);
    }

    const outLines: string[] = [];
    let resetCount = 0;
    let secretKept = 0;
    for (const line of tpl.split(/\r?\n/)) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (!m) { outLines.push(line); continue; }
      const key = m[1];
      if (isSecretLine(line) && curMap.has(key)) {
        // 密钥：原样保留
        outLines.push(key + "=" + curMap.get(key));
        secretKept++;
      } else if (!inResetScope(key) && curMap.has(key)) {
        // 白名单外的连接配置：保留当前值
        outLines.push(key + "=" + curMap.get(key));
      } else {
        // 白名单内：恢复模板值
        outLines.push(line);
        resetCount++;
      }
    }

    await writeFile(envPath, outLines.join("\n") + "\n", "utf8");
    return { ok: true, backupPath, resetCount, secretKept };
  } catch (e) {
    return { ok: false, resetCount: 0, secretKept: 0, error: String(e).slice(0, 200) };
  }
}
