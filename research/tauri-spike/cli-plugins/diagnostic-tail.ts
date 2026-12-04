export function appendDiagnosticTail(previous: Buffer, chunk: Buffer, limit: number): Buffer {
  const tail = chunk.subarray(Math.max(0, chunk.length - limit))
  const remaining = limit - tail.length
  return Buffer.concat([previous.subarray(Math.max(0, previous.length - remaining)), tail])
}
