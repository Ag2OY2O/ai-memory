/**
 * 相似度计算（合并/去重的基础）
 * 三层策略，逐级降级：
 * 1. 有向量 → 余弦相似度（最准）
 */
import { recordFallback } from '../log.js';

/** 余弦相似度 */
export function cosine(a: number[], b: number[]): number {
  if (!a?.length || !b?.length || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** 字符二元组集合（中文友好：不用分词也能比较） */
function bigrams(text: string): Set<string> {
  const s = text.replace(/\s+/g, '').toLowerCase();
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  if (s.length === 1) out.add(s);
  return out;
}

/** Jaccard 相似度（字符二元组） */
export function jaccard(a: string, b: string): number {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

/**
 * 长度惩罚：短文本容易与长文本高相似（因为二元组都被包含），
 * 用长度比修正，避免「一句话」被合进「一大段」。
 */
export function lengthPenalty(a: string, b: string): number {
  const la = a.length, lb = b.length;
  if (la === 0 || lb === 0) return 0;
  return Math.min(la, lb) / Math.max(la, lb);
}

/** 综合文本相似度（不需要向量） */
export function textSimilarity(a: string, b: string): number {
  const j = jaccard(a, b);
  const p = lengthPenalty(a, b);
  // 相似度 = Jaccard × sqrt(长度惩罚)，长度差太多时打折
  return j * Math.sqrt(p);
}

/** 判断两条记忆内容是否足够相似 */
export function isSimilar(
  a: { title: string; conclusion: string },
  b: { title: string; conclusion: string },
  threshold: number,
): { similar: boolean; score: number } {
  // 标题 + 结论一起比，标题权重体现在重复出现上
  const textA = `${a.title} ${a.conclusion}`;
  const textB = `${b.title} ${b.conclusion}`;
  const score = textSimilarity(textA, textB);
  return { similar: score >= threshold, score };
}
