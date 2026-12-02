import type { RuntimeInfo } from '../../../shared/types/api'
import { AgentRpcManager, type UnattendedStartExtras } from '../../../electron/main/agent-rpc/manager'
import type { CodingCliLaunchLedger } from './launch-ledger'

type LaunchLedger = Pick<CodingCliLaunchLedger, 'record'>

/** Tauri-only manager that persists every successfully admitted OMP process. */
export class TrackedAgentRpcManager extends AgentRpcManager {
  constructor(
    private readonly ledger: LaunchLedger,
    ...args: ConstructorParameters<typeof AgentRpcManager>
  ) {
    super(...args)
  }

  override async start(raw: unknown): Promise<RuntimeInfo> {
    return this.startAndRecord(() => super.start(raw))
  }

  override async startUnattended(
    raw: unknown,
    approvalModeOverride?: 'write' | 'yolo',
    extras?: UnattendedStartExtras,
  ): Promise<RuntimeInfo> {
    return this.startAndRecord(() => super.startUnattended(raw, approvalModeOverride, extras))
  }

  private async startAndRecord(start: () => Promise<RuntimeInfo>): Promise<RuntimeInfo> {
    const runtime = await start()
    try {
      await this.ledger.record({ agent: 'omp', cwd: runtime.cwd })
      return runtime
    } catch (error) {
      await super.stop(runtime.runtimeId).catch(() => false)
      throw error
    }
  }
}
