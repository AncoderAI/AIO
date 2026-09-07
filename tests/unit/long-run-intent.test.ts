import { describe, expect, it } from 'vitest'
import { isLongRunStartRequest } from '../../src/lib/long-run-intent'

describe('isLongRunStartRequest', () => {
  it('matches a request to start a long-run in Chinese or English', () => {
    expect(isLongRunStartRequest('我想跑长程任务, 目标是分析当前项目的所有逻辑;')).toBe(true)
    expect(isLongRunStartRequest('开始长程任务')).toBe(true)
    expect(isLongRunStartRequest('Start a long-running task to analyze this repo')).toBe(true)
  })

  it('ignores questions about the feature and unrelated drafts', () => {
    expect(isLongRunStartRequest('长程任务怎么用')).toBe(false)
    expect(isLongRunStartRequest('What is a long-running task?')).toBe(false)
    expect(isLongRunStartRequest('分析当前项目的所有逻辑')).toBe(false)
  })
})
