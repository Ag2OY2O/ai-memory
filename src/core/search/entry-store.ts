/**
 * 记忆元数据仓库 —— 给检索提供 importance / updated / trust 等信号
 * 为什么要单独一层：
 * 检索时拿到的只有 chunk（片段），但打分需要整条记忆的元数据
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { recordFallback } from '../log.js';
import { parseMemoryFile } from '../store/markdown.js';
import { scanMemoryFiles } from '../index/manager.js';
import type { MemoryEntry } from '../types/index.js';

export interface CategoryStats {
  /** 该类总召回次数 */
  totalRecall: number;
  /** 该类总成功次数 */
  totalSuccess: number;
}

export class EntryStore {
  /** 文件相对路径 → 记忆元数据 */
  private byPath = new Map<string, Partial<MemoryEntry>>();
  /** 记忆 id → 元数据 */
  private byId = new Map<string, Partial<MemoryEntry>>();
  /** 类别 → 统计 */
  private categoryStats = new Map<string, CategoryStats>();

  /** 从记忆根扫描并加载所有元数据 */
  async load(memoryRoot: string): Promise<{ loaded: number; failed: number }> {
    this.byPath.clear();
    this.byId.clear();
    this.categoryStats.clear();

    const files = await scanMemoryFiles(memoryRoot);
    let loaded = 0;
    let failed = 0;

    for (const f of files) {
      try {
        const raw = await readFile(f.absPath, 'utf8');
        const entry = parseMemoryFile(raw, f.relPath);
        this.byPath.set(f.relPath, entry);
        if (entry.id) this.byId.set(entry.id, entry);

        // 累计类别统计
        const cat = entry.type ?? 'state';
        const s = this.categoryStats.get(cat) ?? { totalRecall: 0, totalSuccess: 0 };
        s.totalRecall += entry.recallCount ?? 0;
        s.totalSuccess += entry.successCount ?? 0;
        this.categoryStats.set(cat, s);

        loaded++;
      } catch (e) {
        failed++;
        recordFallback('store', '加载元数据', '跳过', `${f.relPath}: ${String(e).slice(0, 60)}`, false);
      }
    }

    return { loaded, failed };
  }

  /**
   * 按 chunk 来源取元数据。
   * chunk.source 是切分时传入的相对路径，与 scanMemoryFiles 的 relPath 一致。
   */
  getBySource(source: string | undefined): Partial<MemoryEntry> | undefined {
    if (!source) return undefined;
    return this.byPath.get(source);
  }

  /** 按记忆 id 取元数据 */
  getById(id: string | undefined): Partial<MemoryEntry> | undefined {
    if (!id) return undefined;
    return this.byId.get(id);
  }

  /** 取某个类别的统计（算 UCB 与基线用） */
  statsOf(type: string | undefined): CategoryStats {
    return this.categoryStats.get(type ?? 'state') ?? { totalRecall: 0, totalSuccess: 0 };
  }

  /** 基线成功率（该类全部召回的加权平均） */
  baselineRate(type: string | undefined, fallback = 0.7): number {
    const s = this.statsOf(type);
    if (s.totalRecall <= 0) return fallback;
    return s.totalSuccess / s.totalRecall;
  }

  /** 全部类别统计（诊断用） */
  allStats(): Array<{ type: string; totalRecall: number; totalSuccess: number; baseline: string }> {
    return [...this.categoryStats.entries()].map(([type, s]) => ({
      type,
      totalRecall: s.totalRecall,
      totalSuccess: s.totalSuccess,
      baseline: s.totalRecall > 0 ? (s.totalSuccess / s.totalRecall * 100).toFixed(1) + '%' : '（无数据）',
    }));
  }

  /** 已加载条数 */
  get size(): number {
    return this.byPath.size;
  }
}
