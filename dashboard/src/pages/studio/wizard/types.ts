export type EnvGroup = 'application' | 'database' | 'authentication' | 'payments' | 'storage' | 'communication' | 'integrations' | 'custom'
export type PlanVariable = {
  key: string
  group: EnvGroup
  requirement: 'required' | 'optional' | 'unknown'
  sensitivity: 'secret' | 'public' | 'plain'
  timing: 'runtime' | 'build'
  source: 'detected' | 'generated' | 'user'
  generatedFrom?: string
  services: string[]
}
export type PlanService = {
  name: string
  displayName: string
  dir: string
  framework: string
  label: string
  evidence: string[]
  port: number
  healthPath: string | null
  healthTimeout: string
  hasDockerfile: boolean
  dockerfilePath: string
  buildContext: string
  dockerfileTarget: string
  cpu: number
  ramMb: number
  arch: string[]
  replicas: number
  restart: 'eager' | 'idle' | 'manual'
  placement: 'flexible' | 'preferred' | 'pinned'
  node: string | null
  internal: boolean
  env: string[]
  secrets: string[]
  uses: string[]
  engines: string[]
  gpu: boolean
}
export type PlanDatabase = {
  name: string
  engine: string
  because: string
  mode: 'create' | 'existing' | 'external' | 'skip'
  node: string | null
  version: string
  diskMb: number
  backup: 'hourly' | 'daily' | 'weekly'
  database: string
  user: string
  ramMb: number
  cpu: number
  existingId: string | null
  existingName: string | null
}
export type StudioPlan = {
  project: string
  fleet: string
  sha: string | null
  services: PlanService[]
  databases: PlanDatabase[]
  variables: PlanVariable[]
}
export type PlacementAdvice = {
  database: string
  engine: string
  recommendedNode: string | null
  summary: string | null
  candidates: Array<{ nodeId: string; nodeName: string; freeRamMb: number; freeDiskMb?: number; reason?: string; score: number }>
  rejected: Array<{ nodeId: string; nodeName: string; code: string; detail: string }>
  warnings: string[]
}
export type InspectResult = {
  repository: { fullName: string; branch: string; sha: string; private: boolean; language: string | null }
  project: string
  manifest: string
  questions: string[]
  dockerfiles: Array<{ path: string; content: string }>
  confidence: string
  notes: string[]
  hasManifest: boolean
  plan: StudioPlan
  placement?: PlacementAdvice[]
}
export type PreflightIssue = {
  id: string
  severity: 'error' | 'warning'
  message: string
  step: 'services' | 'databases' | 'environment' | 'review'
  target?: string
}
export type WizardStep = 'inspect' | 'services' | 'databases' | 'environment' | 'review'
