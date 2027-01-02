// Match the maximum size of a Bot dispatch plan and queue phase.
export function grokBuildConcurrency(): number {
  const value = Number(process.env.AIO_GROK_BUILD_CONCURRENCY)
  return Number.isInteger(value) && value >= 1 && value <= 16 ? value : 10
}
