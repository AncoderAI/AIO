export type CodingCliActivityAgent = 'omp' | 'claude' | 'codex'

export interface CodingCliActivityEntry {
  agent: CodingCliActivityAgent
  cwd: string
  bytes: number | null
  launchCount: number | null
}

export interface ProjectCodingCliActivity {
  projectId: string
  projectName: string
  projectPath: string
  entries: CodingCliActivityEntry[]
}
