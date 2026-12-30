import type { HeadlessJob } from '../types/api'

export function interruptedBotTurn(job: HeadlessJob) {
  if (job.status !== 'failed') return false
  const error = job.error ?? ''
  return /\b(?:interrupted|interruption|offline|disconnected|networkerror|failed to fetch|fetch failed|socket hang up|lost connection|error sending request)\b/i.test(error)
    || /\b(?:network|connection|socket|stream|transport)[ _-](?:is |was )?(?:request failed|error|failed|failure|lost|reset|closed|refused|unavailable|unreachable|down|timeout|timed out)\b/i.test(error)
    || /\b(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ERR_INTERNET_DISCONNECTED|ERR_NETWORK)\b/i.test(error)
}
