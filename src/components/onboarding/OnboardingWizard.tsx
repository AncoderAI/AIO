import { AlertTriangle, Check, Download, FolderOpen, ShieldCheck, Sparkles, Terminal as TerminalIcon } from 'lucide-react'
import { useState } from 'react'
import { createPortal } from 'react-dom'
import type { AppMeta, AppSettings, InstalledOmp, OmpApprovalMode, OmpInstallPhase, ProjectRecord } from '@/types/api'
import { useFocusTrap } from '../ui'

type WizardStep = 'welcome' | 'omp' | 'workspace' | 'approval' | 'login'
const STEP_ORDER: WizardStep[] = ['welcome', 'omp', 'workspace', 'approval', 'login']

const APPROVAL_MODE_CHOICES: Array<{ value: Exclude<OmpApprovalMode, 'inherit'>; label: string; description: string }> = [
  { value: 'always-ask', label: 'Always ask', description: 'omp checks with you before every file edit or command. Safest, and the recommended default while you get familiar with it.' },
  { value: 'write', label: 'Ask before running commands', description: 'omp can edit files on its own, but still asks before running a command in your terminal.' },
  { value: 'yolo', label: 'Never ask', description: 'omp edits files and runs commands without asking first. Only choose this for work you are comfortable letting it do unsupervised.' },
]

const INSTALL_PHASE_LABEL: Record<OmpInstallPhase, string> = {
  checking: 'Checking the latest omp release…',
  downloading: 'Downloading omp…',
  verifying: 'Verifying the download…',
  installing: 'Installing…',
}

export interface OnboardingWizardProps {
  meta: AppMeta | null
  settings: AppSettings
  hasProject: boolean
  onUpdateSettings(patch: Partial<AppSettings>): Promise<void> | void
  onRefreshHarnesses(): Promise<void>
  onInstallOmp(): Promise<InstalledOmp>
  onSubscribeInstallProgress(callback: (phase: OmpInstallPhase) => void): () => void
  onAddProject(): Promise<ProjectRecord | null>
  onOpenTerminal(): void
  onOpenHarnessSettings(): void
  onFinish(): void
}

export function OnboardingWizard({ meta, settings, hasProject, onUpdateSettings, onRefreshHarnesses, onInstallOmp, onSubscribeInstallProgress, onAddProject, onOpenTerminal, onOpenHarnessSettings, onFinish }: OnboardingWizardProps) {
  const ompDetected = Boolean(meta?.harnesses.omp.path)
  const [step, setStep] = useState<WizardStep>('welcome')
  const [installState, setInstallState] = useState<'idle' | OmpInstallPhase | 'done' | 'error'>('idle')
  const [installError, setInstallError] = useState('')
  const [projectError, setProjectError] = useState('')
  const [approvalMode, setApprovalMode] = useState<Exclude<OmpApprovalMode, 'inherit'>>(
    settings.ompApprovalMode === 'inherit' ? 'always-ask' : settings.ompApprovalMode,
  )
  const dialogRef = useFocusTrap<HTMLDivElement>(true)
  const installing = installState !== 'idle' && installState !== 'done' && installState !== 'error'

  const advance = () => {
    const index = STEP_ORDER.indexOf(step)
    setStep(STEP_ORDER[Math.min(index + 1, STEP_ORDER.length - 1)])
  }

  const startInstall = async () => {
    setInstallState('checking')
    setInstallError('')
    const unsubscribe = onSubscribeInstallProgress((phase) => setInstallState(phase))
    try {
      await onInstallOmp()
      await onRefreshHarnesses()
      setInstallState('done')
    } catch (error) {
      setInstallState('error')
      setInstallError(error instanceof Error ? error.message : 'Could not install omp.')
    } finally {
      unsubscribe()
    }
  }

  const chooseFolder = async () => {
    setProjectError('')
    try {
      const project = await onAddProject()
      if (project) advance()
    } catch (error) {
      setProjectError(error instanceof Error ? error.message : 'Could not add that folder.')
    }
  }

  const saveApprovalMode = async () => {
    await onUpdateSettings({ ompApprovalMode: approvalMode })
    advance()
  }

  const finishAtTerminal = () => {
    onOpenTerminal()
    onFinish()
  }

  return createPortal(
    <div className="onboarding-backdrop" role="presentation">
      <section ref={dialogRef} className="onboarding" role="dialog" aria-modal="true" aria-label="Get started with AncoderWork">
        <button type="button" className="onboarding__skip" onClick={onFinish}>Skip setup</button>
        <div className="onboarding__steps" aria-hidden="true">
          {STEP_ORDER.map((candidate) => <span key={candidate} className={candidate === step ? 'is-active' : STEP_ORDER.indexOf(candidate) < STEP_ORDER.indexOf(step) ? 'is-done' : ''} />)}
        </div>

        {step === 'welcome' ? (
          <div className="onboarding__step">
            <Sparkles size={30} className="onboarding__icon" />
            <h1>Welcome to AncoderWork</h1>
            <p>A skill-first desktop workspace for omp (oh-my-pi). This will only take a minute: we will make sure omp is installed, point AncoderWork at a folder to work in, and set how much it can do without asking.</p>
            <div className="onboarding__actions"><button type="button" className="button button--primary" autoFocus onClick={advance}>Get started</button></div>
          </div>
        ) : null}

        {step === 'omp' ? (
          <div className="onboarding__step">
            <Download size={30} className="onboarding__icon" />
            <h1>{ompDetected ? 'omp is installed' : 'Install omp'}</h1>
            {ompDetected ? (
              <>
                <p>AncoderWork found omp at <code className="mono">{meta?.harnesses.omp.path}</code>{meta?.harnesses.omp.version ? ` (${meta.harnesses.omp.version})` : ''}.</p>
                <div className="onboarding__actions"><button type="button" className="button button--primary" autoFocus onClick={advance}>Continue</button></div>
              </>
            ) : (
              <>
                <p>AncoderWork does not bundle omp — it downloads the official release for your platform from omp's own GitHub releases and verifies it against the maintainers' published checksums before installing it.</p>
                {installState === 'done' ? (
                  <>
                    <p className="onboarding__success"><Check size={14} /> omp is installed.</p>
                    <div className="onboarding__actions"><button type="button" className="button button--primary" onClick={advance}>Continue</button></div>
                  </>
                ) : installState === 'error' ? (
                  <>
                    <p className="page-inline-error" role="alert"><AlertTriangle size={13} /> {installError}</p>
                    <p className="onboarding__hint">You can also install it yourself — run <code className="mono">curl -fsSL https://omp.sh/install | sh</code> in any terminal, or <code className="mono">brew install can1357/tap/omp</code> — then come back and refresh.</p>
                    <div className="onboarding__actions">
                      <button type="button" className="button" onClick={onOpenHarnessSettings}>Configure manually</button>
                      <button type="button" className="button button--primary" onClick={() => void startInstall()}>Try again</button>
                    </div>
                  </>
                ) : (
                  <div className="onboarding__actions">
                    <button type="button" className="button" onClick={onOpenHarnessSettings} disabled={installing}>I already have omp</button>
                    <button type="button" className="button button--primary" autoFocus disabled={installing} onClick={() => void startInstall()}>
                      {installing ? INSTALL_PHASE_LABEL[installState as OmpInstallPhase] : 'Download and install'}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        ) : null}

        {step === 'workspace' ? (
          <div className="onboarding__step">
            <FolderOpen size={30} className="onboarding__icon" />
            <h1>Choose a folder to work in</h1>
            {hasProject ? (
              <>
                <p>You already have a project set up.</p>
                <div className="onboarding__actions"><button type="button" className="button button--primary" autoFocus onClick={advance}>Continue</button></div>
              </>
            ) : (
              <>
                <p>Pick a local folder — a code repository or any project directory. AncoderWork only ever touches folders you explicitly add.</p>
                {projectError ? <p className="page-inline-error" role="alert"><AlertTriangle size={13} /> {projectError}</p> : null}
                <div className="onboarding__actions"><button type="button" className="button button--primary" autoFocus onClick={() => void chooseFolder()}>Choose a folder</button></div>
              </>
            )}
          </div>
        ) : null}

        {step === 'approval' ? (
          <div className="onboarding__step">
            <ShieldCheck size={30} className="onboarding__icon" />
            <h1>How much should omp do on its own?</h1>
            <p>You can change this later in Settings. This only affects file edits and commands — omp never touches anything outside the folders you add.</p>
            <div className="onboarding__approval-choices" role="radiogroup" aria-label="Approval mode">
              {APPROVAL_MODE_CHOICES.map((choice) => (
                <label key={choice.value} className={choice.value === approvalMode ? 'is-active' : ''}>
                  <input type="radio" name="approval-mode" value={choice.value} checked={choice.value === approvalMode} onChange={() => setApprovalMode(choice.value)} />
                  <span><strong>{choice.label}</strong><small>{choice.description}</small></span>
                </label>
              ))}
            </div>
            <div className="onboarding__actions"><button type="button" className="button button--primary" onClick={() => void saveApprovalMode()}>Continue</button></div>
          </div>
        ) : null}

        {step === 'login' ? (
          <div className="onboarding__step">
            <TerminalIcon size={30} className="onboarding__icon" />
            <h1>Sign in to omp</h1>
            <p>omp owns its own logins — AncoderWork never sees, stores, or forwards your credentials. Open the terminal, type <code className="mono">omp</code>, then type <code className="mono">/login</code> and follow the prompts.</p>
            <div className="onboarding__actions">
              <button type="button" className="button" onClick={onFinish}>I&apos;ll do this later</button>
              <button type="button" className="button button--primary" autoFocus onClick={finishAtTerminal}>Open terminal and finish</button>
            </div>
          </div>
        ) : null}
      </section>
    </div>,
    document.body,
  )
}
