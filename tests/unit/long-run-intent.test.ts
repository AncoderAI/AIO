import { describe, expect, it } from 'vitest'
import { findPromptPath, isLongRunStartRequest, looksLikeSkillAudit, parseNightTaskCommand, resolveProjectPath } from '../../src/lib/long-run-intent'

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

describe('parseNightTaskCommand bedtime phrase', () => {
  const brief = '创建一个定时任务，2个小时后运行，任务描述：/goal 审核这个skill：D:\\Gitee\\ISO26262\\Ancoder_swFTA\\sw-fta_Task2Project，有哪些问题，然后继续审核。'

  it('reads the delay and the /goal body from the exact brief', () => {
    const intent = parseNightTaskCommand(brief)
    expect(intent?.mode).toBe('goal')
    expect(intent?.startDelayMs).toBe(2 * 60 * 60_000)
    expect(intent?.prompt.startsWith('审核这个skill：D:\\Gitee')).toBe(true)
  })

  it('accepts Chinese numerals and half units for the delay', () => {
    const delay = (phrase: string) => parseNightTaskCommand(`创建一个定时任务，${phrase}，任务描述：/goal 审核`)?.startDelayMs
    expect(delay('两个小时后运行')).toBe(2 * 60 * 60_000)
    expect(delay('三小时后执行')).toBe(3 * 60 * 60_000)
    expect(delay('十二个小时后开始')).toBe(12 * 60 * 60_000)
    expect(delay('二十分钟后运行')).toBe(20 * 60_000)
    expect(delay('半小时后运行')).toBe(30 * 60_000)
    expect(delay('2小时后运行')).toBe(2 * 60 * 60_000)
    expect(delay('稍后运行')).toBeUndefined()
  })
})

describe('skill audit detection', () => {
  it('recognizes an audit request and the path it names', () => {
    const prompt = '审核这个skill：D:\\Gitee\\ISO26262\\Ancoder_swFTA\\sw-fta_Task2Project，有哪些问题，审核方式包括可以编写测试用例进行测试'
    expect(looksLikeSkillAudit(prompt)).toBe(true)
    expect(findPromptPath(prompt)).toBe('D:\\Gitee\\ISO26262\\Ancoder_swFTA\\sw-fta_Task2Project')
    expect(looksLikeSkillAudit('给首页加一个导出按钮')).toBe(false)
  })

  it('finds POSIX paths without mistaking URLs or slash words for them', () => {
    expect(findPromptPath('review the skill at /Users/me/skills/fta. then fix it')).toBe('/Users/me/skills/fta')
    expect(findPromptPath('see https://example.com/docs and/or the notes')).toBeUndefined()
  })

  it('maps a path inside the project to a project-relative target', () => {
    expect(resolveProjectPath('D:\\Gitee\\ISO26262\\Ancoder_swFTA\\sw-fta_Task2Project', 'd:\\gitee\\iso26262\\ancoder_swfta')).toEqual({ path: 'sw-fta_Task2Project' })
    expect(resolveProjectPath('D:\\Gitee\\ISO26262\\Ancoder_swFTA', 'D:\\Gitee\\ISO26262\\Ancoder_swFTA')).toEqual({})
    expect(resolveProjectPath('D:\\Other\\skill', 'D:\\Gitee\\ISO26262\\Ancoder_swFTA')).toEqual({ error: 'outside-project' })
    expect(resolveProjectPath('../escape', 'D:\\Gitee')).toEqual({ error: 'parent-path' })
    expect(resolveProjectPath('skills/fta')).toEqual({ path: 'skills/fta' })
  })
})
