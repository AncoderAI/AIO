import protobuf from 'protobufjs'

// Wire fields from @larksuiteoapi/node-sdk 1.78.0. Keep uint64s as Long for ACKs.
const frame = protobuf
  .parse(`
  syntax = "proto2";
  message Header { required string key = 1; required string value = 2; }
  message Frame {
    required uint64 seq = 1;
    required uint64 log = 2;
    required int32 service = 3;
    required int32 method = 4;
    repeated Header headers = 5;
    optional string payloadEncoding = 6;
    optional string payloadType = 7;
    optional bytes payload = 8;
    optional string logNew = 9;
  }
`)
  .root.lookupType('Frame')

type Frame = {
  seq: number | protobuf.Long
  log: number | protobuf.Long
  service: number
  method: number
  headers: { key: string; value: string }[]
  payload?: Uint8Array
}

export function encodeFrame(data: Frame) {
  return frame.encode(data).finish()
}

export function decodeFrame(data: ArrayBuffer) {
  return frame.decode(new Uint8Array(data)) as unknown as Frame
}

type Parts = {
  expires: number
  chunks: Buffer[]
  size: number
  origin?: AbortSignal
}

export function createAssembler() {
  const pending = new Map<string, Parts>()
  return (headers: Record<string, string>, bytes: Uint8Array, origin?: AbortSignal) => {
    const { message_id: id, trace_id: trace } = headers
    const count = Number(headers.sum)
    const index = Number(headers.seq)
    if (!id || id.length > 256 || /\s/.test(id) || (trace !== undefined && (!trace || trace.length > 256 || /\s/.test(trace)))) return
    if (!/^\d{1,3}$/.test(headers.sum) || !/^\d{1,3}$/.test(headers.seq) || count < 1 || count > 128 || index >= count || !bytes.length || bytes.length > 1024 * 1024) return
    const now = Date.now()
    for (const [key, value] of pending) if (value.expires <= now || value.origin?.aborted) pending.delete(key)
    const key = JSON.stringify([id, trace])
    let parts = pending.get(key)
    if (!parts) {
      if (count === 1) return bytes
      if (pending.size >= 32) return
      parts = {
        expires: now + 30000,
        chunks: Array(count).fill(undefined),
        size: 0,
        origin: trace ? undefined : origin,
      }
      pending.set(key, parts)
    }
    const previous = parts.chunks[index]
    if (parts.chunks.length !== count || (previous && !previous.equals(bytes))) {
      pending.delete(key)
      return
    }
    if (previous) return
    parts.size += bytes.length
    if (parts.size > 1024 * 1024) {
      pending.delete(key)
      return
    }
    parts.chunks[index] = Buffer.from(bytes)
    if (!parts.chunks.every(Boolean)) return
    pending.delete(key)
    return Buffer.concat(parts.chunks)
  }
}
