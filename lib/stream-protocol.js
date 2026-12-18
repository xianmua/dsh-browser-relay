// 统一标准流协议（0.11.25）：所有流式来源（relay 原生 DSH assistant-stream、openai 等适配器）
// 都归一成 DSH 同构 assistant/message 信封 + 可选 stream 元数据，面板只按事件自身 stream 渲染。
//
// 标准流事件：
// {
//   type: "assistant/message",
//   time: 1797583237000,
//   data: { message: { role: "assistant", content: [{ type: "reasoning", text: "累计文本" }] } },
//   stream: { id: "<attempt>:<turn>:<step>:<index>", blockType: "reasoning", phase: "delta" }
// }
// phase:
//   delta —— 同一 stream.id 的内容为累计文本，面板按 id 原位覆盖同一思考块/回答块
//   final —— 权威终态：同一 stream.id 用最终文本收尾（journal assistant/message 可附带
//            blocks: [{ index, blockType, id }] 一次性列出本次消息各块的流 id）
//   abort —— 放弃预览：面板按 stream.id 移除未收尾的流式元素
// 未携带 stream 的旧式 assistant/message 事件继续按原完整消息语义渲染（向后兼容）。

export const STREAM_PHASES = Object.freeze({ DELTA: "delta", FINAL: "final", ABORT: "abort" });

/** 内容块类型归一：reasoning/think → reasoning，text → text，tool-call → tool-call */
export function normalizeBlockType(type) {
  const t = String(type ?? "").toLowerCase();
  if (/reason|think/.test(t)) return "reasoning";
  if (t === "text") return "text";
  if (/tool/.test(t)) return "tool-call";
  return t || "text";
}

/** 拼接稳定 stream id（同一内容块的所有增量共用，面板据此原位覆盖） */
export function makeStreamId(...parts) {
  return parts
    .filter((p) => p !== undefined && p !== null && p !== "")
    .map((p) => String(p))
    .join(":");
}

/** 构造单块标准流事件（relay 侧经 pushEnvelope 补 seq；适配器 emit 直接用） */
export function makeStreamEvent({ id, blockType, phase = STREAM_PHASES.DELTA, text = "", time } = {}) {
  const bt = normalizeBlockType(blockType);
  const block =
    bt === "reasoning"
      ? { type: "reasoning", text: String(text ?? "") }
      : { type: "text", text: String(text ?? "") };
  return {
    type: "assistant/message",
    time: time ?? Date.now(),
    data: { message: { role: "assistant", content: [block] } },
    stream: { id: String(id ?? ""), blockType: bt, phase },
  };
}

/** 构造终态 journal assistant/message 的 stream 元数据：列出本次消息各内容块的预览流 id */
export function makeFinalStreamMeta(blocks = []) {
  return {
    phase: STREAM_PHASES.FINAL,
    blocks: (Array.isArray(blocks) ? blocks : []).map((b) => ({
      index: Number(b?.index ?? 0),
      blockType: normalizeBlockType(b?.blockType),
      id: String(b?.id ?? ""),
    })),
  };
}

export function isStreamEvent(ev) {
  return (
    ev?.type === "assistant/message" &&
    ev?.stream &&
    typeof ev.stream === "object" &&
    typeof ev.stream.id === "string" &&
    ev.stream.id.length > 0
  );
}

/** 从事件的 stream 元数据解析某个内容块的稳定流 id（delta/final 单块/多块 blocks 均适用） */
export function streamBlockId(stream, index, blockType) {
  if (!stream || typeof stream !== "object") return "";
  const bt = normalizeBlockType(blockType);
  if (Array.isArray(stream.blocks)) {
    const exact = stream.blocks.find((b) => Number(b?.index) === Number(index));
    if (exact?.id) return String(exact.id);
    const byType = stream.blocks.find((b) => normalizeBlockType(b?.blockType) === bt);
    return byType?.id ? String(byType.id) : "";
  }
  if (stream.id) {
    if (!stream.blockType || normalizeBlockType(stream.blockType) === bt) return String(stream.id);
  }
  return "";
}
