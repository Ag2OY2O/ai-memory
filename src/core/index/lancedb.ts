/**
 * LanceDB 向量存储
 * 不变量：
 * - 文件是唯一真源，向量索引可随时重建
 * - 检索结果必须能回源（带 source + 行号）
 * - 任何失败都降级并留日志
 */
import { recordFallback } from '../log.js';
import type { Chunk } from '../types/index.js';

export interface VectorRow {
  chunkId: string;
  source: string;
  heading: string;
  startLine: number;
  endLine: number;
  content: string;
  memoryId?: string;
  vector: number[];
}

export interface LanceInitResult {
  ok: boolean;
  note: string;
}

export class LanceVectorStore {
  private db: any = null;
  private table: any = null;
  private readonly dbPath: string;
  private readonly tableName: string;
  private dim = 0;

  constructor(dbPath: string, tableName = 'memory_chunks') {
    this.dbPath = dbPath;
    this.tableName = tableName;
  }

  /** 初始化：连接数据库，表不存在时延后创建（需知道维度） */
  async init(): Promise<LanceInitResult> {
    try {
      const lancedb: any = await import('@lancedb/lancedb');
      this.db = await lancedb.connect(this.dbPath);
      const names: string[] = await this.db.tableNames();
      if (names.includes(this.tableName)) {
        this.table = await this.db.openTable(this.tableName);
        return { ok: true, note: '已加载现有向量表' };
      }
      return { ok: true, note: '向量表尚未创建（首次写入时建）' };
    } catch (e) {
      recordFallback('vector', 'LanceDB', '不可用', e);
      return { ok: false, note: String(e).slice(0, 200) };
    }
  }

  /** 建表（首次写入，需要维度） */
  private async ensureTable(rows: VectorRow[]): Promise<void> {
    if (this.table) return;
    if (!rows.length) throw new Error('无数据无法建表');
    this.dim = rows[0].vector.length;
    this.table = await this.db.createTable(this.tableName, rows);
  }

  /** 批量写入 */
  async upsert(rows: VectorRow[]): Promise<{ written: number; note?: string }> {
    if (!rows.length) return { written: 0 };
    if (!this.db) {
      const r = await this.init();
      if (!r.ok) return { written: 0, note: r.note };
    }
    try {
      await this.ensureTable(rows);
      // 先删同 chunkId 的旧记录，再插新的（幂等）
      const ids = rows.map(r => r.chunkId);
      const quoted = ids.map(i => `'${i.replace(/'/g, "''")}'`).join(',');
      try { await this.table.delete(`chunkId IN (${quoted})`); } catch { /* 表刚建时可能没有 delete 条件 */ }
      await this.table.add(rows);
      return { written: rows.length };
    } catch (e) {
      recordFallback('vector', `写入 ${rows.length} 条`, '未写入', e);
      return { written: 0, note: String(e).slice(0, 200) };
    }
  }

  /** 删除某文件的全部向量 */
  async deleteBySource(source: string): Promise<number> {
    if (!this.table) return 0;
    try {
      const before = await this.table.countRows();
      await this.table.delete(`source = '${source.replace(/'/g, "''")}'`);
      const after = await this.table.countRows();
      return before - after;
    } catch (e) {
      recordFallback('vector', '按来源删除', '跳过', e);
      return 0;
    }
  }

  /** 向量检索 */
  async search(vector: number[], limit = 20): Promise<Array<{ chunk: Chunk; score: number }>> {
    if (!this.table) return [];
    try {
      const res = await this.table.vectorSearch(vector).limit(limit).toArray();
      return (res as any[]).map(r => {
        // LanceDB 返回 _distance，越小越近；转成相似度 0-1
        const dist = typeof r._distance === 'number' ? r._distance : 1;
        const score = 1 / (1 + dist);
        return {
          chunk: {
            id: r.chunkId, source: r.source, heading: r.heading ?? '',
            headingLevel: 0, startLine: r.startLine, endLine: r.endLine,
            content: r.content, contentHash: '', memoryId: r.memoryId ?? undefined,
          },
          score,
        };
      });
    } catch (e) {
      recordFallback('vector', '向量检索', '返回空', e);
      return [];
    }
  }

  /** 统计 */
  async stats(): Promise<{ rows: number; exists: boolean }> {
    if (!this.table) return { rows: 0, exists: false };
    try { return { rows: await this.table.countRows(), exists: true }; }
    catch { return { rows: 0, exists: false }; }
  }

  close(): void { this.db = null; this.table = null; }
}

/** 把 Chunk + 向量组装成 LanceDB 行 */
export function chunkToRow(chunk: Chunk, vector: number[]): VectorRow {
  return {
    chunkId: chunk.id,
    source: chunk.source,
    heading: chunk.heading,
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    content: chunk.content,
    memoryId: chunk.memoryId,
    vector,
  };
}
