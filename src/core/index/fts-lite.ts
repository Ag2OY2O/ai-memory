/**
 * 纯 JS 倒排索引 + BM25 —— 零原生依赖的全文检索
 * 为什么不用 better-sqlite3（ 实测）：
 * better-sqlite3 12.11.1 只提供到 Node 23/24 的预编译（ABI v141），
 */
import { recordFallback } from '../log.js';
import type { Chunk, ChunkField } from '../types/index.js';

/** BM25 参数 */
export const BM25_K1 = 1.2;
export const BM25_B = 0.75;

/**
 * BM25F 字段权重
 * conclusion 1.0 / title 0.86 / applicability 0.68 / claimKey 0.5 / sources 0.36
 */
export const FIELD_WEIGHTS: Record<ChunkField, number> = {
  conclusion: 1.0,
  title: 0.86,
  applicability: 0.68,
  claimKey: 0.5,
  sources: 0.36,
};

/**
 * 字段级长度惩罚系数 b_f
 * 字段级惩罚**取代**块级惩罚：b 在字段内分流——
 * title/conclusion 是短字段，弱惩罚近 0；sources 保留强惩罚（原文长，稀释风险最大）。
 */
export const FIELD_B: Record<ChunkField, number> = {
  conclusion: 0.10,
  title: 0.05,
  applicability: 0.20,
  claimKey: 0.20,
  sources: 0.75,
};

/**
 * 英文词的保守词干归一。索引 upsert 与查询 search 共用 tokenize，
 * 因此这里归一后两侧是同一把尺子：记忆原文（源文件）不用改，
 * 索引是每次重建的派生数据，未词干化的原文照样能被命中。
 * 规则刻意保守——只去最常见的复数/时态后缀，不碰短词、非纯字母、
 * ss/us/is 结尾与例外表，避免把两个不同词撞成一个。
 */
// 以 s 结尾但不是复数的常见词（去 s 会撞到别的词或不成词）。
// 提到模块作用域：tokenize 在 upsert/search 热路径上被反复调用，不能在函数里重建 Set。
const STEM_EXEMPT = new Set([
  'news', 'series', 'species', 'physics', 'mathematics', 'politics', 'ethics',
  'always', 'nowadays', 'gas', 'bias', 'canvas', 'atlas', 'alias',
]);

function stemEnglish(seg: string): string {
  if (seg.length < 4 || !/^[a-z]+$/.test(seg)) return seg;
  if (STEM_EXEMPT.has(seg)) return seg;
  // studies -> study, companies -> company
  if (/ies$/.test(seg)) return seg.slice(0, -3) + 'y';
  // boxes -> box, classes -> class, dishes -> dish, churches -> church
  if (/es$/.test(seg)) {
    const before = seg.slice(0, -2);
    if (/(s|x|z|ch|sh)$/.test(before)) return before;
  }
  // changelogs -> changelog；status/bus/analysis 已在上面被规则排除
  if (/s$/.test(seg) && !/(ss|us|is)$/.test(seg)) return seg.slice(0, -1);
  return seg;
}
/**
 * 切词：中文按二元组，英文按词。
 * 「记忆插件」→ ['记忆', '忆插', '插件', '记忆插件']
 * 加入完整词是为了让精确匹配得高分。
 * 「TypeScript 实现」→ ['typescript', '实现']
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  if (!text) return out;

  // 先按「非字母数字汉字」切段
  const segments = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

  for (const seg of segments) {
    // 含汉字的段：切二元组
    if (/[\u4e00-\u9fff]/.test(seg)) {
      // 整个段也算一个词（精确匹配加分）
      if (seg.length >= 2) out.push(seg);
      for (let i = 0; i < seg.length - 1; i++) {
        out.push(seg.slice(i, i + 2));
      }
      // 单字也加（避免「我」这种查不到）
      if (seg.length === 1) out.push(seg);
    } else {
      // 纯英文/数字：整段作为一个词，并做保守词干归一（含数字原样返回）
      out.push(stemEnglish(seg));
    }
  }
  return out;
}

/** 倒排索引里的一个条目 */
interface Posting {
  /** 片段 id */
  chunkId: string;
  /** 该词在这个片段里的词频 */
  tf: number;
}

/** 存储的片段（含打分需要的长度信息） */
interface StoredChunk {
  chunk: Chunk;
  /** 该片段的词数（用于 BM25 长度归一） */
  length: number;
  /** 各字段的词数（BM25F 字段级长度归一） */
  fieldLengths: Partial<Record<ChunkField, number>>;
}

export interface FtsSearchHit {
  chunk: Chunk;
  score: number;
  /**
   * 命中的查询词集合（去重）。
   * 供记忆级聚合的命中率乘子算 n_hit（该记忆命中了几个不同的查询词）。
   */
  hitWords?: string[];
}

/**
 * 纯 JS 倒排索引（接口与 FtsIndex 一致）
 */
export class FtsLite {
  /** 字段 → （词 → 片段列表）：BM25F 字段级倒排表 */
  private inverted = new Map<ChunkField, Map<string, Posting[]>>();
  /** 片段 id → 完整片段 */
  private chunks = new Map<string, StoredChunk>();
  /** 来源路径 → 片段 id 列表（按文件删除用） */
  private bySource = new Map<string, string[]>();
  /** 总词数（算平均文档长度用） */
  private totalLength = 0;
  /** 各字段的总词数与片段数（算字段级 avgdl） */
  private fieldTotals = new Map<ChunkField, { length: number; count: number }>();
  /**
   * 全局词文档频率：词 → 出现在多少个片段（跨所有字段桶）。
   * 用于查询词的 idf 过滤（C：按 idf 保留 top-N）。
   */
  private docFreq = new Map<string, number>();

  constructor(_dbPath?: string) {
    // 保留参数以兼容 FtsIndex 的签名；纯内存实现不使用
  }

  /**
   * 写入或更新一个片段。
   * BM25F：按字段分别建倒排表。
   * - 片段有 fields → 各字段单独索引（字段级 dl_f/avgdl_f 与 b_f）
   * - 片段无 fields（老数据/非记忆文件）→ 退化：整块当 sources 字段索引
   */
  upsert(chunk: Chunk): void {
    // 先删旧的（同 id 覆盖）
    this.deleteById(chunk.id);

    const fields = this.fieldsOf(chunk);
    const fieldLengths: Partial<Record<ChunkField, number>> = {};
    let totalLen = 0;

    for (const [field, text] of Object.entries(fields) as Array<[ChunkField, string]>) {
      const tokens = tokenize(text);
      if (!tokens.length) continue;
      fieldLengths[field] = tokens.length;
      totalLen += tokens.length;

      const tf = new Map<string, number>();
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);

      // 全局词频（跨字段）：df = 该词出现在多少个片段
      for (const t of tf.keys()) this.docFreq.set(t, (this.docFreq.get(t) ?? 0) + 1);

      let bucket = this.inverted.get(field);
      if (!bucket) { bucket = new Map(); this.inverted.set(field, bucket); }
      for (const [term, count] of tf) {
        const list = bucket.get(term);
        const posting = { chunkId: chunk.id, tf: count };
        if (list) list.push(posting);
        else bucket.set(term, [posting]);
      }

      const ft = this.fieldTotals.get(field) ?? { length: 0, count: 0 };
      ft.length += tokens.length;
      ft.count += 1;
      this.fieldTotals.set(field, ft);
    }

    if (!totalLen) return;

    this.chunks.set(chunk.id, { chunk, length: totalLen, fieldLengths });
    this.totalLength += totalLen;

    const src = chunk.source;
    const ids = this.bySource.get(src);
    if (ids) ids.push(chunk.id);
    else this.bySource.set(src, [chunk.id]);
  }

  /**
   * 取片段的字段级内容。
   * **正文兜底**：chunk.content 始终参与索引。
   * 记忆文件的正文结构是「frontmatter / ## 重要结论 / ## 会话原文」，
   * 但非记忆文件与旧文件可能没有字段标签——若只索引 fields，
   * 这类文件的正文会**完全搜不到**（正文丢失）。
   * 兜底策略：fields 里没有的正文，挂到权重最低的 sources 字段（不喧宾夺主，但绝不丢）。
   */
  private fieldsOf(chunk: Chunk): Partial<Record<ChunkField, string>> {
    const out: Partial<Record<ChunkField, string>> = { ...(chunk.fields ?? {}) };
    const hasTextField = Object.values(out).some((v) => !!v && v.trim());
    if (!hasTextField) {
      // 无任何字段文本 → 整块当 sources
      return { sources: chunk.content };
    }
    // 有字段文本但正文未被任何字段覆盖 → 正文补进 sources
    const covered = Object.values(out).join('\n');
    if (chunk.content && !covered.includes(chunk.content.trim().slice(0, 40))) {
      out.sources = out.sources ? out.sources + '\n' + chunk.content : chunk.content;
    }
    return out;
  }

  upsertMany(chunks: Chunk[]): void {
    for (const c of chunks) this.upsert(c);
  }

  /** 删除单个片段（内部用） */
  private deleteById(id: string): void {
    const stored = this.chunks.get(id);
    if (!stored) return;

    // 按字段清理倒排表：只对「该片段真的出现过的 term」递减全局词频
    // （旧实现遍历 bucket 全部 term，会把别人片段的 df 也减掉，vocabulary() 因此失真）
    for (const [field, len] of Object.entries(stored.fieldLengths) as Array<[ChunkField, number]>) {
      const bucket = this.inverted.get(field);
      if (bucket) {
        for (const [term, list] of bucket) {
          const i = list.findIndex(p => p.chunkId === id);
          if (i < 0) continue; // 该片段没这个词，不动 docFreq
          list.splice(i, 1);
          const df = this.docFreq.get(term);
          if (df !== undefined) {
            if (df <= 1) this.docFreq.delete(term);
            else this.docFreq.set(term, df - 1);
          }
          if (!list.length) bucket.delete(term);
        }
        if (!bucket.size) this.inverted.delete(field);
      }
      const ft = this.fieldTotals.get(field);
      if (ft) {
        ft.length -= len;
        ft.count -= 1;
        if (ft.count <= 0) this.fieldTotals.delete(field);
        else this.fieldTotals.set(field, ft);
      }
    }

    this.totalLength -= stored.length;
    this.chunks.delete(id);

    const src = stored.chunk.source;
    const ids = this.bySource.get(src);
    if (ids) {
      const i = ids.indexOf(id);
      if (i >= 0) ids.splice(i, 1);
      if (!ids.length) this.bySource.delete(src);
    }
  }

  /** 删除某个来源的全部片段 */
  deleteBySource(source: string): number {
    const ids = this.bySource.get(source) ?? [];
    const n = ids.length;
    // 复制一份再删，避免迭代时修改
    for (const id of [...ids]) this.deleteById(id);
    return n;
  }

  /** 清空索引 */
  clear(): void {
    this.inverted.clear();
    this.chunks.clear();
    this.bySource.clear();
    this.totalLength = 0;
    this.fieldTotals.clear();
    this.docFreq.clear();
  }

  /** 列出所有已索引的来源 */
  listSources(): string[] {
    return [...this.bySource.keys()].sort();
  }

  /**
   * 库词汇表：已索引 term 的并集（复用倒排词频表，不另建索引结构）。
   * 每次调用构造一个 Set；闪回每轮只调一次，分配开销可忽略。
   * @returns 所有已索引 term 的 Set
   */
  vocabulary(): Set<string> {
    return new Set(this.docFreq.keys());
  }


  /**
   * 词的全局 idf（跨所有字段桶）。
   * idf(t) = ln(1 + (N - df + 0.5) / (df + 0.5))
   * N = 索引里的片段总数；df = 该词出现在多少片段。
   * 词不在索引里 → idf 取最大值（未登录词最稀有）。
   */
  idf(term: string): number {
    const N = this.chunks.size;
    if (N === 0) return 1;
    const df = this.docFreq.get(term) ?? 0;
    return Math.log(1 + (N - df + 0.5) / (df + 0.5));
  }

  /** 索引里的片段总数（算 idf 用） */
  get docCount(): number {
    return this.chunks.size;
  }

  /**
   * 查询词按 idf 保留 top-N（C）。
   * 为什么：BM25 逐词求和——低 idf 的常见词（虚词）虽然每个贡献少，
   * 累加起来仍是可观的一笔。过滤掉它们是**性能护栏**（砍查询开销），
   * 不是质量机制（虚词本就被 idf 压低，BM25 自己会说话）。
   * 保留规则：按 idf 降序取前 N 个；idf 相同则按词本身排序（保证确定性）。
   * @param terms 查询词（已去重）
   * @param topN 保留上限
   * @returns 保留的词（保持原顺序）
   */
  filterQueryTerms(terms: string[], topN = 14): string[] {
    if (terms.length <= topN) return terms;
    const scored = terms.map((t) => ({ t, idf: this.idf(t) }));
    scored.sort((a, b) => (b.idf - a.idf) || (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
    const keep = new Set(scored.slice(0, topN).map((x) => x.t));
    return terms.filter((t) => keep.has(t));
  }
  /**
   * BM25F 检索（ 真 BM25F）。
   * 公式（字段级）：
   * score(chunk) = Σ_f w_f × BM25_f(q, chunk)
   * BM25_f = Σ_q IDF_f(q) × (tf_f × (k1+1)) / (tf_f + k1 × (1 - b_f + b_f × dl_f/avgdl_f))
   * IDF_f(q) = ln(1 + (N_f - df_f + 0.5) / (df_f + 0.5))
   * 字段级惩罚**取代**块级惩罚：b_f 在字段内分流，
   * title/conclusion 短字段弱惩罚近 0，sources 保留强惩罚（原文稀释风险最大）。
   * 字段权重：conclusion 1.0 / title 0.86 / applicability 0.68 / claimKey 0.5 / sources 0.36
   */
  /**
   * BM25 检索。
   * score = Σ IDF(qi) × (tf × (k1+1)) / (tf + k1 × (1 - b + b × dl/avgdl))
   */
  search(query: string, limit = 20): FtsSearchHit[] {
    const qTokens = [...new Set(tokenize(query))];
    if (!qTokens.length) return [];
    if (this.chunks.size === 0) return [];

    const scores = new Map<string, number>();
    const hitWords = new Map<string, Set<string>>();

    // 逐字段独立打分，再按字段权重加权求和
    for (const [field, bucket] of this.inverted) {
      const weight = FIELD_WEIGHTS[field] ?? 0;
      if (weight <= 0) continue;
      const b = FIELD_B[field] ?? BM25_B;
      const ft = this.fieldTotals.get(field);
      const N = ft?.count ?? 0;
      if (!N) continue;
      const avgdl = (ft?.length ?? 0) / N || 1;

      for (const term of qTokens) {
        const postings = bucket.get(term);
        if (!postings?.length) continue;

        const df = postings.length;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));

        for (const p of postings) {
          const stored = this.chunks.get(p.chunkId);
          if (!stored) continue;
          const dl = stored.fieldLengths[field] ?? 0;
          const denom = p.tf + BM25_K1 * (1 - b + b * (dl / avgdl));
          const s = idf * ((p.tf * (BM25_K1 + 1)) / denom);
          scores.set(p.chunkId, (scores.get(p.chunkId) ?? 0) + weight * s);
          // 记录命中词（任一字段命中即算，B 的 n_hit）
          let ws = hitWords.get(p.chunkId);
          if (!ws) { ws = new Set<string>(); hitWords.set(p.chunkId, ws); }
          ws.add(term);
        }
      }
    }

    return [...scores.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([id, score]) => {
        const stored = this.chunks.get(id)!;
        const words = hitWords.get(id);
        return { chunk: stored.chunk, score, ...(words && words.size ? { hitWords: [...words] } : {}) };
      });
  }

  stats(): { chunks: number; terms: number; sources: number } {
    return {
      chunks: this.chunks.size,
      terms: this.inverted.size,
      sources: this.bySource.size,
    };
  }

  close(): void {
    // 纯内存，无需关闭；保留方法以兼容接口
  }

  /** 导出为可序列化对象（持久化用，未来可加） */
  toJSON(): { chunks: Chunk[] } {
    return { chunks: [...this.chunks.values()].map(s => s.chunk) };
  }

  /** 从序列化对象恢复 */
  static fromJSON(data: { chunks: Chunk[] }): FtsLite {
    const idx = new FtsLite();
    idx.upsertMany(data.chunks ?? []);
    return idx;
  }
}

/** 兼容旧名字：FtsIndex 现在指向纯 JS 实现 */
export { FtsLite as FtsIndex };

/** FTS 查询清洗（保留旧的导出，调用方还在用） */
export function sanitizeFtsQuery(q: string): string {
  return q.replace(/["'*()]/g, ' ').trim();
}
