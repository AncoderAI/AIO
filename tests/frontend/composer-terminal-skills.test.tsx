// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/components/Composer'
import { I18nProvider } from '../../src/lib/i18n'
import type { SkillRecord } from '../../src/types/api'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('Composer terminal skills', () => {
  let root: Root
  let container: HTMLDivElement
  const skill: SkillRecord = { id: 'review', name: 'Review', description: 'Review code', kind: 'skill', location: 'user', path: '/skills/review/SKILL.md', enabled: true }

  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })
  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  function render(onSendToTerminal?: (prompt: string) => Promise<void>, skills = [skill], onEnableSkill?: (path: string) => Promise<string | undefined>) {
    act(() => root.render(<I18nProvider preference="en"><Composer
      busy={false} model="auto" effort="medium" modelsByProvider={new Map()} providers={[]}
      reasoningLevels={['medium']} fast={false} fastSupported={false} fastAvailable={false}
      imageInputSupported skills={skills} onEnableSkill={onEnableSkill} onModelChange={vi.fn()}
      onEffortChange={vi.fn()} onFastChange={vi.fn()} onSend={vi.fn()} onSendToTerminal={onSendToTerminal}
      onStop={vi.fn()}
    /></I18nProvider>))
    return container.querySelector<HTMLTextAreaElement>('.composer-input textarea')!
  }

  function write(input: HTMLTextAreaElement, value: string) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  it('selects an enabled skill and sends its path while keeping it out of the draft', async () => {
    const send = vi.fn(async () => undefined)
    const input = render(send)
    write(input, 'Check /rev')
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(1)
    await act(async () => container.querySelector<HTMLButtonElement>('[role="option"]')!.click())
    expect(input.value).toBe('Check ')
    expect(container.querySelector('.slash-skill-chip')?.getAttribute('title')).toBe(skill.path)
    await act(async () => container.querySelector<HTMLButtonElement>('.send-button')!.click())
    expect(send).toHaveBeenCalledWith(`Check\n\nRead and execute the skill instructions in "${skill.path}".`)
    expect(container.querySelector('.slash-skill-chip')).toBeNull()
  })

  it('enables a skill, keeps its chip on failure, and allows chip-only retry', async () => {
    const enable = vi.fn(async () => '/aio/review/SKILL.md')
    const send = vi.fn().mockRejectedValueOnce(new Error('Disconnected')).mockResolvedValueOnce(undefined)
    const input = render(send, [{ ...skill, enabled: false }], enable)
    write(input, '/rev')
    await act(async () => container.querySelector<HTMLButtonElement>('[role="option"]')!.click())
    expect(enable).toHaveBeenCalledWith(skill.path)
    expect(input.value).toBe('')
    const button = container.querySelector<HTMLButtonElement>('.send-button')!
    expect(button.disabled).toBe(false)
    await act(async () => button.click())
    expect(send).toHaveBeenCalledWith('Read and execute the skill instructions in "/aio/review/SKILL.md".')
    expect(container.querySelector('.slash-skill-chip')).not.toBeNull()
    await act(async () => button.click())
    expect(container.querySelector('.slash-skill-chip')).toBeNull()
  })

  it('leaves normal mode without a slash skill picker', () => {
    const input = render()
    write(input, '/rev')
    expect(container.querySelector('.slash-skill-picker')).toBeNull()
  })
})
