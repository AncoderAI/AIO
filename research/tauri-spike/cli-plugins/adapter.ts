import type { TerminalAgent } from '../../../src/types/api'
import type { CodingProvider } from '../../../src/types/coding'
import type { CodingCliLaunchObserver, CodingReceipt, CodingTurn } from '../coding/types'

export type CodingCliExecutableIssue = 'not-found' | 'invalid-path' | 'cannot-run' | 'script-only' | 'override-invalid'
export type CodingCliExecutableSource = 'configured' | 'environment' | 'path' | 'windows-path' | 'native' | 'winget' | 'npm'

export interface CodingCliExecutableDetection {
  path?: string
  version?: string
  issue?: CodingCliExecutableIssue
  source?: CodingCliExecutableSource
}

export interface CodingCliExecutableOptions {
  refresh?: boolean
  explicitPath?: string
}

export interface CodingCliExecutableHost {
  detectOmp(options?: CodingCliExecutableOptions): Promise<string | null | undefined | CodingCliExecutableDetection>
  detectClaude(options?: CodingCliExecutableOptions): Promise<string | null | undefined | CodingCliExecutableDetection>
  detectCoding(provider: CodingProvider, options?: CodingCliExecutableOptions): Promise<string | null | undefined | CodingCliExecutableDetection>
}

export type CodingCliExecutablePolicy =
  | {
      configurable: false
      preferCached: boolean
    }
  | {
      configurable: true
      preferCached: boolean
      configuredPathMessage: string
      issueMessage(issue: CodingCliExecutableIssue | undefined): string
    }

export type CodingHeadlessRunner = (turn: CodingTurn) => Promise<CodingReceipt>

export interface CodingHeadlessRunnerPool {
  run: CodingHeadlessRunner
  close(): Promise<void>
  closeProject(roots: readonly string[]): Promise<void>
  taskSummaries(): Map<number, { agent: TerminalAgent; summary: string }>
}

export interface CodingServiceHeadless {
  transport: 'coding-service'
  provider: CodingProvider
  unavailableMessage: string
  executableCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[]
  createRunner(onLaunch?: CodingCliLaunchObserver): Promise<CodingHeadlessRunnerPool>
}

export interface CodingCliSessionIdentity {
  sessionId?: string
}

export interface CodingCliInteraction {
  bracketedPasteExpected: boolean
  readyTexts: readonly string[]
  busyTexts: readonly string[]
  formatSubmission(text: string, bracketedPasteMode: boolean): string
}

export interface CodingCliLaunchOptions {
  session?: CodingCliSessionIdentity
  sessionDirectory?: string
  restoring: boolean
  fresh?: boolean
}

export interface CodingCliLaunch {
  args: string[]
  retryWithoutArgsOnExit?: string
}

export interface CodingCliWorkerOptions {
  model?: string
  systemPrompt?: string
  initialPrompt?: string
}

export interface CodingCliAdapter {
  readonly id: TerminalAgent
  readonly label: string
  readonly headless: CodingServiceHeadless | { transport: 'omp-rpc' }
  readonly executable: CodingCliExecutablePolicy
  readonly sessionDirectoryRequired: boolean
  readonly supportsInitialPrompt: boolean
  readonly interaction: CodingCliInteraction
  createSessionIdentity(): CodingCliSessionIdentity
  restoreSelectionRequired(session: CodingCliSessionIdentity): boolean
  detectExecutable(options: CodingCliExecutableOptions | undefined, host: CodingCliExecutableHost): Promise<string | null | undefined | CodingCliExecutableDetection>
  launch(options: CodingCliLaunchOptions): CodingCliLaunch
  systemPromptArgs(prompt: string): string[]
  workerArgs(options: CodingCliWorkerOptions): string[]
}

export function bracketedSubmission(text: string, bracketedPasteMode: boolean): string {
  return bracketedPasteMode ? `\x1b[200~${text}\x1b[201~\x1b[C\r` : `${text}\r`
}
