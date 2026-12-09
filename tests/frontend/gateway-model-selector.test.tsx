// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayModelSelector } from '../../src/components/GatewayModelSelector'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const routes = [
  { id: 'balanced', preferredProvider: 'primary', preferredProviderLabel: 'Aliyun Bailian', preferredModel: 'model-a' },
  { id: 'backup', preferredProvider: 'secondary', preferredModel: 'model-b' },
]

describe('GatewayModelSelector', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it('shows the route and current preferred model and applies a manual choice', async () => {
    const onChange = vi.fn()
    await act(async () => root.render(
      <GatewayModelSelector kind="agent" agent="omp" value="balanced" routes={routes} onChange={onChange} />,
    ))

    expect(container.querySelector('[data-testid="agent-model-selector"]')?.textContent).toContain('Aliyun Bailian · balanced · model-a')
    await act(async () => container.querySelector<HTMLButtonElement>('.menu-select__trigger')!.click())
    const options = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
    expect(options.map((option) => option.textContent)).toEqual([
      expect.stringContaining('Aliyun Bailian · model-a'),
      expect.stringContaining('secondary · model-b'),
    ])
    await act(async () => options[1].click())
    expect(onChange).toHaveBeenCalledExactlyOnceWith('backup')
  })

  it('distinguishes the route used by a running tab from the gateway route for new tasks', async () => {
    await act(async () => root.render(
      <GatewayModelSelector kind="bot" agent="claude" value="backup" runningValue="balanced" routes={routes} onChange={() => undefined} />,
    ))

    expect(container.querySelector('[data-testid="bot-model-selector"]')?.textContent)
      .toContain('balanced（运行中） · backup · model-b（新任务）')
  })

  it('searches route names and preferred gateway models', async () => {
    await act(async () => root.render(
      <GatewayModelSelector kind="agent" agent="omp" value="balanced" routes={routes} onChange={() => undefined} />,
    ))
    await act(async () => container.querySelector<HTMLButtonElement>('.menu-select__trigger')!.click())
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'model-b')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect([...container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].map((option) => option.textContent))
      .toEqual([expect.stringContaining('backup')])

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'missing')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelector('[role="status"]')?.textContent).toBe('No matching models')
  })

  it('disables selection for agents that the gateway cannot configure', async () => {
    await act(async () => root.render(
      <GatewayModelSelector kind="agent" agent="codex" value="balanced" routes={routes} onChange={() => undefined} />,
    ))
    expect(container.querySelector<HTMLButtonElement>('.menu-select__trigger')?.disabled).toBe(true)
  })
})
