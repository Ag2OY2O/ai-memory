/**
 * 被动 A/B 回写器
 * ⚠️ 口径警告（ 加，勿删）：本类的 recall 是「检索命中」，
 * **不等于**设计 账本事件里的「卡发出」。账本的「发出」= 实际注入进
 * 模型上下文；检索池 20 条只注入 6 条时，那 14 条从未被模型看见，不得记账。
 * 将来接 A5 的「未硬想 → 惩罚」时，入参必须是**注入层实际写进上下文的 id**，
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseMemoryFile, serializeMemory } from '../store/markdown.js';
import { onRecall, type RecallKind } from '../decay/powerlaw.js';
import { scanMemoryFiles } from '../index/manager.js';
import { recordFallback } from '../log.js';

/** 聚合缓冲里的一条增量 */
interface PendingDelta {
  recall: number;
  success: number;
  /** A5 ln 净账：硬想次数（ 第6条） */
  hardThink: number;
  /** A5 ln 净账：卡发出未硬想次数 */
  unseen: number;
  /** 反馈折减次数（useful/useless/harmful 各自的计数） */
  feedback: Partial<Record<RecallKind, number>>;
}

export class FeedbackRecorder {
  /** id → 增量 */
  private pending = new Map<string, PendingDelta>();
  private memoryRoot: string;

  constructor(memoryRoot: string) {
    this.memoryRoot = memoryRoot;
  }

  private delta(id: string): PendingDelta {
    let d = this.pending.get(id);
    if (!d) {
      d = { recall: 0, success: 0, hardThink: 0, unseen: 0, feedback: {} };
      this.pending.set(id, d);
    }
    return d;
  }

  /**
   * 检索命中：批量记 recall。
   * 【去重 】同一批内每条记忆最多 +1。
   * 原按 chunk 计的实现会让长记忆（chunk 多）recall 天然膨胀，
   * 稀释 success/recall 比率，系统性压低长记忆的需求分。
   * 排序位置的信息已由 rerank/总分捕捉，recallCount 只记「被几次检索召回」。
   */
  recordRecall(ids: string[]): void {
    const seen = new Set<string>();
    for (const id of ids) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      this.delta(id).recall++;
    }
  }

  /** A5 ln 净账：硬想（读全文）计数——同批去重 */
  recordHardThink(ids: string[]): void {
    const seen = new Set<string>();
    for (const id of ids) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      this.delta(id).hardThink++;
    }
  }

  /** A5 ln 净账：卡发出但未被硬想计数——同批去重 */
  recordUnseen(ids: string[]): void {
    const seen = new Set<string>();
    for (const id of ids) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      this.delta(id).unseen++;
    }
  }

  /** 读了全文：记 success（同批去重，语义同 recall） */
  recordSuccess(ids: string[]): void {
    const seen = new Set<string>();
    for (const id of ids) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      this.delta(id).success++;
    }
  }

  /** 主动反馈：触发衰减折减（立即生效，不聚合——反馈是低频动作） */
  async recordFeedback(id: string, kind: RecallKind): Promise<boolean> {
    const file = await this.findFile(id);
    if (!file) return false;
    try {
      const raw = await readFile(file, 'utf8');
      const entry = parseMemoryFile(raw, id);
      // 衰减的 days 折减：useful ×5/6、useless ×6/7、harmful ×7/8
      const createdDays = Math.floor((Date.now() - new Date(entry.created).getTime()) / 86400000);
      const updatedDays = Math.floor((Date.now() - new Date(entry.updated).getTime()) / 86400000);
      const { days } = onRecall(updatedDays, kind);
      const updated = { ...entry, updated: new Date(Date.now() - days * 86400000).toISOString().slice(0, 10) };
      await writeFile(file, serializeMemory(updated), 'utf8');
      return true;
    } catch (e) {
      recordFallback('store', '反馈折减', '失败', e);
      return false;
    }
  }

  /** 按 id 找文件（扫描一次建索引太重；直接扫目录找 <id>.md） */
  private async findFile(id: string): Promise<string | null> {
    const files = await scanMemoryFiles(this.memoryRoot);
    const hit = files.find(f => {
      const base = f.relPath.split(/[/\\]/).pop() ?? '';
      return base === id + '.md';
    });
    return hit?.absPath ?? null;
  }

  /** 当前缓冲大小 */
  get size(): number {
    return this.pending.size;
  }

  /**
   * 批量写回：把缓冲里的增量合并进各文件的 frontmatter。
   * 只改 recallCount / successCount 数字，不动正文——元数据更新不是内容改写。
   */
  async flush(): Promise<{ written: number; failed: number }> {
    let written = 0;
    let failed = 0;

    // 按 id 找文件：一次扫描建 map，避免每条都全量扫
    const files = await scanMemoryFiles(this.memoryRoot);
    const byId = new Map<string, string>();
    for (const f of files) {
      const base = f.relPath.split(/[\/]/).pop() ?? '';
      const id = base.replace(/\.md$/, '');
      byId.set(id, f.absPath);
    }

    for (const [id, d] of this.pending) {
      const file = byId.get(id);
      if (!file) { failed++; continue; }
      try {
        const raw = await readFile(file, 'utf8');
        const entry = parseMemoryFile(raw, id);
        const updated: typeof entry = {
          ...entry,
          recallCount: (entry.recallCount ?? 0) + d.recall,
          successCount: (entry.successCount ?? 0) + d.success,
          hardThinkCount: (entry.hardThinkCount ?? 0) + d.hardThink,
          unseenCount: (entry.unseenCount ?? 0) + d.unseen,
        };
        await writeFile(file, serializeMemory(updated), 'utf8');
        written++;
      } catch (e) {
        recordFallback('store', '统计回写', '失败', e);
        failed++;
      }
    }

    this.pending.clear();
    return { written, failed };
  }
}
