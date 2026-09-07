/** Detects a composer draft that is asking to *start* a long-run, not ask about it. */

const ZH_HOWTO = /长程任务\s*(怎么|如何|是什么|在哪|原理)/
const EN_HOWTO = /\b(?:how|what|where|why)\b.{0,40}\blong[\s-]?run/i
const ZH_START = /(?:跑|启动|开始|开启|开个|发起).{0,12}长程任务|长程任务.{0,8}(?:跑起来|启动|开始)/
const EN_TASK = /\blong[\s-]?run(?:ning)?\s+tasks?\b/i
const EN_START = /\b(?:run|start|launch|kick off)\b/i

export function isLongRunStartRequest(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (ZH_HOWTO.test(trimmed) || EN_HOWTO.test(trimmed)) return false
  if (ZH_START.test(trimmed)) return true
  return EN_TASK.test(trimmed) && EN_START.test(trimmed)
}
