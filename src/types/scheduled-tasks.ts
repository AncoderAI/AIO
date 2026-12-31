export interface ScheduledTaskAction {
  execute: string
  arguments: string
  workingDirectory: string
}

export interface ScheduledTaskTrigger {
  kind: string
  enabled: boolean
  startBoundary: string
  interval: string
  daysInterval: number
  weeksInterval: number
}

/** A registered Windows Task Scheduler entry as shown to the user. */
export interface ScheduledTaskRecord extends ScheduledTaskAction {
  taskName: string
  taskPath: string
  state: string
  /** Task Scheduler's own Hidden setting. */
  hidden: boolean
  lastRunTime: string
  nextRunTime: string
  lastTaskResult: number
  actions: ScheduledTaskAction[]
  triggers: ScheduledTaskTrigger[]
  /** Matches AIO/ATF task ownership rules. */
  managed: boolean
  /** Action is wrapped in AIO's windowless launcher. */
  hiddenLauncher: boolean
  /** A managed task still references a worktree that no longer exists. */
  missingWorktree: boolean
}
