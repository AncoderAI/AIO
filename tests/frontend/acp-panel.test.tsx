// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { AcpPanel } from '../../src/components/AcpPanel'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

it('requires an explicit grant and clears approvals on workspace switch', async () => {
  const host = document.createElement('div')
  const root = createRoot(host)
  const request = vi.fn(async (_action: string, payload: unknown) => ({
    agents: [],
    sessions:
      (payload as { cwd: string }).cwd === 'one'
        ? [
            {
              id: 'abc',
              agentId: 'agent',
              status: 'running',
              output: 'partial',
              activities: [],
              permissions: [
                {
                  requestId: 'req',
                  title: 'Run command',
                  details: 'command details',
                },
              ],
            },
          ]
        : [],
  }))
  try {
    await act(async () => root.render(<AcpPanel cwd="one" request={request} />))
    expect(host.textContent).toContain('partial')
    expect(request.mock.calls.every(([action]) => action === 'list')).toBe(true)
    await act(async () => {
      Array.from(host.querySelectorAll('button'))
        .find((button) => button.textContent === '允许一次')
        ?.click()
    })
    expect(request).toHaveBeenCalledWith('permission', {
      cwd: 'one',
      sessionId: 'abc',
      requestId: 'req',
      allow: true,
    })
    await act(async () => root.render(<AcpPanel cwd="two" request={request} />))
    expect(host.textContent).not.toContain('Run command')
    expect(host.textContent).not.toContain('partial')
  } finally {
    act(() => root.unmount())
  }
})
