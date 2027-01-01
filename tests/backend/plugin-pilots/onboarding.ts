import type { ResourcePackage } from '../../../research/tauri-spike/contracts/plugins/packages'
import type { openPackages } from '../../../research/tauri-spike/platform/plugins/packages'
import { packageDigest } from '../../../research/tauri-spike/platform/plugins/packages'

const definition: ResourcePackage = {
  publisher: 'aio',
  id: 'pilot-onboarding',
  version: '1.0.0',
  hostApi: 1,
  contributions: [
    {
      id: 'guide',
      kind: 'panel',
      entry: 'Onboarding guidance generated from synthetic CLI state.',
      activation: 'manual',
      permissions: [],
      provides: [],
      requires: [],
      optional: [],
    },
  ],
}

// Static JSON only. The test host binds this exact string; nothing here can execute.
export const manifest = JSON.stringify(definition)

export interface SyntheticCliState {
  readonly cliInstalled: boolean
  readonly authenticated: boolean
  readonly projectSelected: boolean
}

export type OnboardingStepId = 'install-cli' | 'authenticate' | 'select-project'

export interface OnboardingStep {
  id: OnboardingStepId
  status: 'missing' | 'ready'
  title: string
  advice: string
}

export interface OnboardingPlan {
  ready: boolean
  next: OnboardingStepId | null
  steps: OnboardingStep[]
}

const stateFields = ['authenticated', 'cliInstalled', 'projectSelected'] as const

function validateState(input: unknown): SyntheticCliState {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Invalid synthetic CLI state')
  const record = input as Record<string, unknown>
  if (Object.keys(record).length !== stateFields.length || !stateFields.every((field) => Object.hasOwn(record, field) && typeof record[field] === 'boolean')) {
    throw new TypeError('Invalid synthetic CLI state')
  }
  return record as unknown as SyntheticCliState
}

function buildPlan(input: unknown): OnboardingPlan {
  const state = validateState(input)
  const steps: OnboardingStep[] = [
    {
      id: 'install-cli',
      status: state.cliInstalled ? 'ready' : 'missing',
      title: 'Install the synthetic CLI',
      advice: state.cliInstalled ? 'The synthetic CLI is installed.' : 'Install the synthetic CLI in the host, then check again.',
    },
    {
      id: 'authenticate',
      status: state.authenticated ? 'ready' : 'missing',
      title: 'Authenticate the synthetic CLI',
      advice: state.authenticated ? 'Authentication is ready.' : 'Complete sign-in through the host settings, then check again.',
    },
    {
      id: 'select-project',
      status: state.projectSelected ? 'ready' : 'missing',
      title: 'Select a project',
      advice: state.projectSelected ? 'A project is selected.' : 'Choose a project in the workspace, then check again.',
    },
  ]
  const next = steps.find((step) => step.status === 'missing')?.id ?? null
  return { ready: next === null, next, steps }
}

const digest = packageDigest(manifest)
const target = `${definition.publisher}/${definition.id}`
const contribution = definition.contributions[0]

type PackageStore = ReturnType<typeof openPackages>

export function createOnboardingPilot(store: PackageStore) {
  function authorize(project: string) {
    if (store.readOnly) throw Error('Package catalog is read-only')
    const state = store.project(project)
    const binding = state.packages.find((row) => `${row.manifest.publisher}/${row.manifest.id}` === target)
    const part = binding?.manifest.contributions.find((item) => item.id === contribution.id)
    if (
      !binding ||
      binding.digest !== digest ||
      binding.manifest.version !== definition.version ||
      binding.manifest.contributions.length !== definition.contributions.length ||
      !part ||
      part.kind !== contribution.kind ||
      part.entry !== contribution.entry ||
      part.activation !== 'manual' ||
      part.permissions.length !== 0 ||
      part.provides.length !== 0 ||
      part.requires.length !== 0 ||
      part.optional.length !== 0
    ) {
      throw Error('Onboarding pilot is not bound to project')
    }
  }

  return {
    plan(project: string, state: SyntheticCliState): OnboardingPlan {
      authorize(project)
      return buildPlan(state)
    },
  }
}
