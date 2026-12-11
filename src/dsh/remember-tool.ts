/**
 * DSH 会话适配层 · 「记住」工具 + 七项拦截器
 * 定位：会话模型自己记东西，区别于蒸馏批量流程。
 * - 不喂原文、不做编号分段——原文就在眼前，只给证据指针（坐标）
 */
import type {
  RememberArgs, PointerResolver, SessionToolState, SessionToolResult,
  InterceptorFinding, ClaimBasis,
} from './types.js';
import { fallbackTitle, TITLE_LIMIT } from './types.js';

/** 唯一文案源：拦截器提示（提示词与返回文案同源） */
export const INTERCEPTOR_TEXT: Record<InterceptorFinding['id'], string> = {
  'format-read': '还没读过范本：请先读 <记忆根>/_memory-format.md，知道结构再写。',
  'dedup-done': '还没查重：请先调「词排回忆」或「混检回忆」至少 1 次。',
  'hard-read-done': '还没硬想：检索到的第一条请用「硬想」读全文，索引卡不足以判定是否同一件事。',
  'applicability': '适用条件为空或是占位：写不出「什么情况下用这条」说明这条不该记。',
  'pointer-valid': '证据指针无效：请给 session + msg 序号；序号必须在会话历史里真实存在。',
  'single-conclusion': '一条记忆只能一个结论：若有两个结论，请拆成两次「记住」分别写入。',
  'claimkey-conflict': '同 claimKey 已有不同结论：这属于冲突，应走审判/三级漏斗，不能直写。',
};

/** 占位词：applicability 写成这些等于没写 */
const PLACEHOLDERS = new Set(['无', '无.', 'none', 'n/a', 'todo', 'tbd', '通用', '所有情况', 'any', '']);

/** 写入依赖 */
export interface RememberDeps {
  /** 回查证据指针 → 逐字原文 */
  resolvePointers(pointers: RememberArgs['pointers']): Promise<string[]>;
  /** 同 claimKey 是否已有异结论（true = 拦截） */
  hasClaimKeyConflict?(key: string, conclusion: string): Promise<boolean>;
  /** 写入一条新记忆，返回路径；同证据追加走 append 分支 */
  write(args: NormalizedRemember, resolvedSources: string[]): Promise<{ ok: boolean; path?: string; action?: 'created' | 'appended'; reason?: string }>;
}

/** 规范化后的写入参数（默认值已填） */
export interface NormalizedRemember {
  type: string;
  layer: 'global' | 'project' | 'user';
  title: string;
  conclusion: string;
  applicability: string;
  sources: string[];
  claimKey?: string;
  claimBasis: ClaimBasis;
  sessionId: string;
}

/** 占位检测 */
export function isPlaceholderApplicability(v: string): boolean {
  return PLACEHOLDERS.has(v.trim().toLowerCase());
}

/**
 * 七项拦截（纯函数，不碰 IO；IO 类检查由调用方把结果传进来）。
 * pointerValid / claimKeyConflict 需要异步结果，故拆成 two-stage：
 * checkSync —— 五项本地检查
 * checkAsync —— 两项需 IO 的检查
 */
export function checkSync(args: RememberArgs, state: SessionToolState): InterceptorFinding[] {
  const findings: InterceptorFinding[] = [];
  const add = (id: InterceptorFinding['id'], ok: boolean) =>
    findings.push({ id, ok, hint: ok ? undefined : INTERCEPTOR_TEXT[id] });

  add('format-read', state.formatRead);
  add('dedup-done', state.wordRecallCount + state.mixedRecallCount >= 1);
  add('hard-read-done', state.hardReadIds.size >= 1);
  add('applicability', !!args.applicability?.trim() && !isPlaceholderApplicability(args.applicability));
  // ⑥ 单文件单结论：约定「一条结论一行/一句」，多句视为多结论
  const sentences = args.conclusion.split(/[。！？\n]+/).map(s => s.trim()).filter(Boolean);
  add('single-conclusion', sentences.length <= 1);
  return findings;
}

export async function checkAsync(
  args: RememberArgs,
  pointerResults: string[][],
  conflict: boolean,
): Promise<InterceptorFinding[]> {
  const valid = args.pointers.length > 0 && pointerResults.length === args.pointers.length
    && pointerResults.every(r => r.some(s => s.trim()));
  const conflictFinding: InterceptorFinding = {
    id: 'claimkey-conflict', ok: !conflict,
    hint: conflict ? INTERCEPTOR_TEXT['claimkey-conflict'] : undefined,
  };
  return [
    { id: 'pointer-valid', ok: valid, hint: valid ? undefined : INTERCEPTOR_TEXT['pointer-valid'] },
    conflictFinding,
  ];
}

/** 把 finding 列表渲染成「缺什么、怎么补」文本 */
export function renderFindings(findings: InterceptorFinding[]): string {
  const missing = findings.filter(f => !f.ok);
  if (!missing.length) return '';
  return [
    '这条记忆还差 ' + missing.length + ' 项，补齐后重试：',
    ...missing.map((f, i) => (i + 1) + '. ' + INTERCEPTOR_TEXT[f.id]),
  ].join('\n');
}

/** 规范化：默认值落地（layer=project、claimBasis=inferred、title 截 14 字兜底） */
export function normalize(args: RememberArgs, resolved: string[]): NormalizedRemember {
  const conclusion = args.conclusion.trim();
  const title = (args.title?.trim() || fallbackTitle(conclusion)).slice(0, TITLE_LIMIT);
  return {
    type: args.type,
    layer: args.layer ?? 'project',
    title,
    conclusion,
    applicability: args.applicability.trim(),
    sources: resolved,
    claimKey: args.claimKey?.trim() || undefined,
    claimBasis: args.claimBasis ?? 'inferred',
    sessionId: args.pointers[0]?.session ?? '',
  };
}

/** 创建「记住」工具 */
export function createRememberTool(deps: RememberDeps, state: SessionToolState, sessionId: string) {
  return {
    name: '记住',
    description: '把当前会话里值得长期记住的一条结论写进记忆库。写前必须：读过范本、做过查重、硬想过第一条；给证据指针（session+msg）而不是复制原文。不过审判，直接写库。',
    async run(raw: Record<string, unknown>): Promise<SessionToolResult> {
      // 参数解析（宽松：字段缺失也走拦截器，给出可补的提示）
      const pointers = Array.isArray(raw.pointers) ? raw.pointers as RememberArgs['pointers'] : [];
      const args: RememberArgs = {
        type: String(raw.type ?? ''),
        layer: raw.layer === 'global' || raw.layer === 'user' ? raw.layer : 'project',
        title: raw.title ? String(raw.title) : undefined,
        conclusion: String(raw.conclusion ?? ''),
        applicability: String(raw.applicability ?? ''),
        pointers,
        claimKey: raw.claimKey ? String(raw.claimKey) : undefined,
        claimBasis: (raw.claimBasis === 'stated' || raw.claimBasis === 'verified') ? raw.claimBasis : 'inferred',
      };

      // 一阶段：五项同步检查（先拦，避免无谓 IO）
      const sync = checkSync(args, state);
      const syncMsg = renderFindings(sync);
      if (syncMsg) return { content: syncMsg, isError: true };

      // 二阶段：回查证据指针 + 冲突检测
      let pointerResults: string[][] = [];
      try {
        pointerResults = await Promise.all(args.pointers.map(p => deps.resolvePointers([p])));
      } catch (e) {
        return { content: INTERCEPTOR_TEXT['pointer-valid'] + ' 回查失败：' + String(e).slice(0, 120), isError: true };
      }
      const conflict = args.claimKey && deps.hasClaimKeyConflict
        ? await deps.hasClaimKeyConflict(args.claimKey, args.conclusion)
        : false;
      const asyncFindings = await checkAsync(args, pointerResults, !!conflict);
      const asyncMsg = renderFindings(asyncFindings);
      if (asyncMsg) return { content: asyncMsg, isError: true };

      // 判定为「同一件事又一证据」→ 引导融合追加（不拒绝，走 write 的 append 分支）
      const resolved = pointerResults.flat();
      const norm = normalize(args, resolved);
      norm.sessionId = sessionId;
      try {
        const r = await deps.write(norm, resolved);
        if (!r.ok) return { content: '写入失败：' + (r.reason ?? '未知原因'), isError: true };
        return { content: r.action === 'appended' ? '已追加证据到已有记忆：' + r.path : '已记住：' + r.path };
      } catch (e) {
        return { content: '写入异常：' + String(e).slice(0, 200), isError: true };
      }
    },
  };
}
