import { describe, it, expect } from 'vitest';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { resolveVectorDbPath, DEFAULT_VECTOR_DB_PATH } from '../src/core/index/vector-path.js';
import { parseDecisionJson } from '../src/core/llm/decide-local.js';
import { decide, type RoleConfig } from '../src/core/llm/client.js';
import { resetGuardForTest } from '../src/core/guard/index.js';

describe('向量库目录统一', () => {
  it('默认路径三入口一致', () => {
    expect(DEFAULT_VECTOR_DB_PATH).toBe('.index/lancedb');
    expect(resolveVectorDbPath('/mem')).toBe(join('/mem', '.index/lancedb'));
  });
  it('配置覆盖优先，空串回落默认', () => {
    expect(resolveVectorDbPath('/mem', 'custom/db')).toBe(join('/mem', 'custom/db'));
    expect(resolveVectorDbPath('/mem', '   ')).toBe(join('/mem', '.index/lancedb'));
  });
});

describe('决策模型本地兜底', () => {
  it('解析纯 JSON / 代码围栏 / 带说明文字', () => {
    const pure = parseDecisionJson('{"answers":{"q1":{"choice":"yes","confidence":0.9}}}');
    expect((pure as any).answers.q1.choice).toBe('yes');
    const fenced = parseDecisionJson('```json\n{"answers":{"q1":{"choice":"no"}}}\n```');
    expect((fenced as any).answers.q1.choice).toBe('no');
    const wrapped = parseDecisionJson('判定如下：{"answers":{"q1":{"type":"score","score":7}}} 完毕');
    expect((wrapped as any).answers.q1.score).toBe(7);
    expect(parseDecisionJson('没有 JSON')).toBeNull();
  });

  it('openai 协议决策：本地无 key，真实 HTTP 请求不携带 Authorization', async () => {
    resetGuardForTest();
    let sawAuth: string | undefined = 'unset';
    const server = createServer((req, res) => {
      sawAuth = req.headers.authorization;
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        expect(req.url).toBe('/v1/chat/completions');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: '{"answers":{"q1":{"type":"choice","choice":"yes","confidence":0.88}}}' } }],
        }));
      });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    try {
      const addr = server.address() as { port: number };
      const cfg: RoleConfig = {
        role: 'decision', provider: 'local', model: 'qwen2.5:7b',
        baseUrl: 'http://127.0.0.1:' + addr.port + '/v1', apiKey: '', api: 'openai',
      };
      const r = await decide(cfg, {
        state: '这段文本包含数字 123。',
        questions: [{ id: 'q1', type: 'choice', criteria: { yes: '包含数字', no: '不包含数字' } }],
      });
      expect(r.ok).toBe(true);
      expect(r.data?.[0]?.choice).toBe('yes');
      expect(r.data?.[0]?.confidence).toBe(0.88);
      expect(sawAuth).toBeUndefined();
    } finally {
      await new Promise<void>(r => server.close(() => r()));
    }
  });
});
describe('决策模型恶意/残缺响应（ocr 审核发现回归）', () => {
  function localServer(content: string): Promise<{ baseUrl: string; close: () => Promise<void> }> {
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ baseUrl: 'http://127.0.0.1:' + addr.port + '/v1', close: () => new Promise<void>(r => server.close(() => r())) });
    }));
  }
  const cfgFor = (baseUrl: string): RoleConfig => ({
    role: 'decision', provider: 'local', model: 'local-llm', baseUrl, apiKey: '', api: 'openai',
  });
  const opts = { state: '状态', questions: [{ id: 'q1', type: 'choice' as const, criteria: { yes: '是', no: '否' } }] };

  it('answers 为 null 时报错，不抛 TypeError', async () => {
    resetGuardForTest();
    const s = await localServer('{"answers":null}');
    try {
      const r = await decide(cfgFor(s.baseUrl), opts);
      expect(r.ok).toBe(false);
      expect(r.error).toContain('未返回合法 JSON answers');
    } finally { await s.close(); }
  });
  it('漏答题号时报错，不静默当低置信度答案', async () => {
    resetGuardForTest();
    const s = await localServer('{"answers":{}}');
    try {
      const r = await decide(cfgFor(s.baseUrl), opts);
      expect(r.ok).toBe(false);
      expect(r.error).toContain('漏答题号');
    } finally { await s.close(); }
  });
});

