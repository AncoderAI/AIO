interface GatewayAutoStartOptions {
  smoke: boolean
  gateway: {
    start(): Promise<{ phase: string }>
  }
  agents: {
    refresh(): Promise<unknown>
  }
  onError(message: string): void
}

/**
 * Starts the configured gateway when AIO opens. An unconfigured gateway is
 * left off; other failures are reported but never block the workbench.
 */
export async function autoStartGateway({ smoke, gateway, agents, onError }: GatewayAutoStartOptions): Promise<void> {
  if (smoke) return
  try {
    const status = await gateway.start()
    if (status.phase === 'running') await agents.refresh()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!/^Add at least one (provider|routing group)/.test(message)) onError(message)
  }
}
