import { describe, it, expect } from "vitest";
import { segmentConversation, resolveSegments, DEFAULT_SEGMENT_CHARS } from "../src/core/distill/segment.js";

describe("会话编号切分（ 阶段2 /A）", () => {
  it("按角色前缀分段并编号", () => {
    const r = segmentConversation("user: 我全名是王琳\nassistant: 好的\nuser: 我爱吃香蕉");
    expect(r.segments.length).toBe(3);
    expect(r.segments[0]).toMatchObject({ index: 1, speaker: "user", text: "我全名是王琳" });
    expect(r.segments[1].speaker).toBe("assistant");
    expect(r.numberedText).toContain("[1] user: 我全名是王琳");
  });

  it("默认单段 600 字", () => {
    expect(DEFAULT_SEGMENT_CHARS).toBe(600);
  });

  it("超长消息按句末标点切，续段同角色", () => {
    const long = "第一句话结束了。".repeat(120);
    const r = segmentConversation("user: " + long, 100);
    expect(r.segments.length).toBeGreaterThan(1);
    expect(r.segments.every((s) => s.speaker === "user")).toBe(true);
  });

  it("无标点超长消息硬切且记 hardCuts", () => {
    const r = segmentConversation("user: " + "abcdefghij".repeat(30), 100);
    expect(r.segments.length).toBeGreaterThan(1);
    expect(r.hardCuts).toBeGreaterThan(0);
  });

  it("按编号还原原文", () => {
    const r = segmentConversation("user: 王琳\nassistant: 记住了");
    const out = resolveSegments([2, 1], r.segments);
    expect(out.resolved.map((s) => s.text)).toEqual(["记住了", "王琳"]);
    expect(out.invalid).toEqual([]);
  });

  it("非法编号被跳过并记 warning（不静默）", () => {
    const r = segmentConversation("user: 王琳");
    const out = resolveSegments([1, 99], r.segments);
    expect(out.resolved.length).toBe(1);
    expect(out.invalid).toEqual([99]);
  });

  it("代码块原子不切", () => {
    const body = "看这段：\n```js\nconst a = 1;\n```\n结束。";
    const r = segmentConversation("user: " + body);
    expect(r.segments.length).toBe(1);
    expect(r.segments[0].text).toContain("const a = 1;");
  });
});