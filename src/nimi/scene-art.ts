import type { NimiRequireRuntimeBlockedResult } from '@nimiplatform/app-shell'
import type { NimiAIConfigSnapshot, NimiImageCapabilityProfile } from '@nimiplatform/sdk/ai'
import type {
  NimiLocalAppImageGenerateSpec,
  NimiLocalAppScenarioArtifact,
  NimiLocalAppScenarioJob,
  NimiLocalAppScenarioJobEvent,
} from '@nimiplatform/sdk/app'
import {
  guardNimiRuntime,
  isNimiConnectionRequiredResult,
  registerActiveNimiOperation,
} from './runtime.js'
import {
  ART_SLOT_ID,
  type SceneArtAspectRatio,
  type SceneArtStyle,
  type TranscriptSnapshot,
} from './types.js'

export interface SceneIllustrationProgress {
  readonly status: NimiLocalAppScenarioJob['status']
  readonly progressPercent: number
  readonly currentStep: number
  readonly totalSteps: number
}

export interface GenerateSceneIllustrationInput {
  readonly prompt: string
  readonly negativePrompt?: string
  readonly aspectRatio?: SceneArtAspectRatio
  readonly style?: SceneArtStyle
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: SceneIllustrationProgress) => void
}

export type GenerateSceneIllustrationOutcome =
  | {
      readonly status: 'completed'
      readonly bytes: Uint8Array
      readonly mimeType: string
      readonly width: number
      readonly height: number
      readonly jobId: string
      readonly artifactId: string
    }
  | { readonly status: 'cancelled' }
  | { readonly status: 'connection-required'; readonly blocked: NimiRequireRuntimeBlockedResult }
  | { readonly status: 'failed'; readonly message: string }

const TERMINAL_STATUSES = new Set<NimiLocalAppScenarioJob['status']>([
  'completed',
  'failed',
  'canceled',
  'timeout',
])

const ASPECT_RATIO_ALIGNED_SIZES: Readonly<Record<string, string>> = {
  '16:9': '1344x768',
  '1:1': '1024x1024',
  '4:3': '1152x896',
  '3:4': '896x1152',
  '9:16': '768x1344',
}

interface ResolvedImageCapability {
  readonly imageCaps: NimiImageCapabilityProfile | null
  readonly isLocal: boolean
}

function resolveImageCapability(
  snapshot: NimiAIConfigSnapshot | null | undefined,
): ResolvedImageCapability {
  const selection =
    snapshot?.effectiveSelections?.find((s) => s.capabilityContract === 'image.generate') ??
    snapshot?.effectiveSelections?.[0]
  if (!selection) {
    return { imageCaps: null, isLocal: false }
  }
  const profile =
    selection.capabilityProfile ??
    (selection.resource?.oneofKind === 'local'
      ? selection.resource.local.capabilityProfile
      : selection.resource?.oneofKind === 'cloud'
        ? selection.resource.cloud.target.capabilityProfile
        : selection.resource?.oneofKind === 'external'
          ? selection.resource.external.target.capabilityProfile
          : undefined)
  return {
    imageCaps: profile?.detail?.oneofKind === 'image' ? profile.detail.image : null,
    isLocal: selection.resource?.oneofKind === 'local',
  }
}

function parseAspectRatio(ratio: string): number | null {
  const match = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/.exec(ratio)
  if (!match) {
    return null
  }
  const width = Number(match[1])
  const height = Number(match[2])
  return width > 0 && height > 0 ? width / height : null
}

function selectClosestAspectRatio(
  requestedRatio: string,
  supportedAspectRatios: readonly string[],
): string {
  if (supportedAspectRatios.includes(requestedRatio)) {
    return requestedRatio
  }
  const target = parseAspectRatio(requestedRatio)
  if (target === null) {
    return supportedAspectRatios[0] ?? ''
  }
  let best = supportedAspectRatios[0] ?? ''
  let bestDiff = Number.POSITIVE_INFINITY
  for (const candidate of supportedAspectRatios) {
    const candidateRatio = parseAspectRatio(candidate)
    if (candidateRatio === null) {
      continue
    }
    const diff = Math.abs(Math.log(candidateRatio / target))
    if (diff < bestDiff) {
      bestDiff = diff
      best = candidate
    }
  }
  return best
}

function selectClosestPixelSize(
  requestedRatio: string,
  supportedSizes: readonly string[] | undefined,
  isLocal: boolean,
): string {
  const target = parseAspectRatio(requestedRatio) ?? 16 / 9
  const preferredArea = 1024 * 1024
  let bestSize: string | null = null
  let bestRatioDiff = Number.POSITIVE_INFINITY
  let bestAreaDiff = Number.POSITIVE_INFINITY

  for (const raw of supportedSizes ?? []) {
    const match = /^(\d+)x(\d+)$/i.exec(raw.trim())
    if (!match) {
      continue
    }
    const width = Number(match[1])
    const height = Number(match[2])
    if (width <= 0 || height <= 0) {
      continue
    }
    const ratioDiff = Math.abs(Math.log(width / height / target))
    const areaDiff = Math.abs(width * height - preferredArea)
    if (
      ratioDiff < bestRatioDiff - 1e-9 ||
      (Math.abs(ratioDiff - bestRatioDiff) <= 1e-9 && areaDiff < bestAreaDiff)
    ) {
      bestRatioDiff = ratioDiff
      bestAreaDiff = areaDiff
      bestSize = `${width}x${height}`
    }
  }

  if (bestSize) {
    return bestSize
  }
  const hasNonEmptySizes = (supportedSizes ?? []).some((s) => s.trim().length > 0)
  if (!hasNonEmptySizes || isLocal) {
    return ASPECT_RATIO_ALIGNED_SIZES[requestedRatio] ?? '1024x1024'
  }
  return ''
}

function resolveImageGeometry(
  requestedAspectRatio: string | undefined,
  capability: ResolvedImageCapability,
): { readonly size: string; readonly aspectRatio: string } {
  const requestedRatio = (requestedAspectRatio ?? '16:9').trim() || '16:9'
  const supportedAspectRatios = (capability.imageCaps?.supportedAspectRatios ?? [])
    .map((r) => r.trim())
    .filter(Boolean)

  if (supportedAspectRatios.length > 0) {
    return {
      size: '',
      aspectRatio: selectClosestAspectRatio(requestedRatio, supportedAspectRatios),
    }
  }

  if (capability.imageCaps || capability.isLocal) {
    return {
      size: selectClosestPixelSize(
        requestedRatio,
        capability.imageCaps?.supportedSizes,
        capability.isLocal,
      ),
      aspectRatio: '',
    }
  }

  return { size: '', aspectRatio: '' }
}

function foldStyleIntoPrompt(prompt: string, style?: string): string {
  const trimmedStyle = (style ?? '').trim()
  if (!trimmedStyle) {
    return prompt
  }
  if (prompt.toLowerCase().includes(trimmedStyle.toLowerCase())) {
    return prompt
  }
  return `${prompt}\nStyle: ${trimmedStyle}`
}

function buildSceneGenerateSpec(
  prompt: string,
  input: GenerateSceneIllustrationInput,
  capability: ResolvedImageCapability,
): NimiLocalAppImageGenerateSpec {
  const { size, aspectRatio } = resolveImageGeometry(input.aspectRatio, capability)
  const trimmedNegativePrompt = (
    input.negativePrompt ?? 'text, watermark, signature, UI frame, caption, modern logos'
  ).trim()
  const negativePrompt =
    capability.imageCaps?.supportsNegativePrompt === false ? '' : trimmedNegativePrompt
  const supportedFormats = (capability.imageCaps?.supportedOutputFormats ?? [])
    .map((f) => f.trim().toLowerCase())
    .filter(Boolean)
  const outputFormat: NimiLocalAppImageGenerateSpec['outputFormat'] =
    supportedFormats.length > 0 && !supportedFormats.includes('png') ? '' : 'png'

  return {
    type: 'image-generate',
    prompt: foldStyleIntoPrompt(prompt, input.style),
    negativePrompt,
    n: 1,
    size,
    aspectRatio,
    quality: '',
    style: '',
    outputFormat,
  }
}

function makeSubmissionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `parchment-art-${crypto.randomUUID()}`
  }
  return `parchment-art-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
}

export function buildSceneArtPrompt(snapshot: TranscriptSnapshot, style: SceneArtStyle = 'bookplate'): string {
  const sceneText = (snapshot.latestPassage || snapshot.recentText).trim().slice(0, 900)
  const heading = snapshot.statusBar ? `${snapshot.storyTitle} — ${snapshot.statusBar}` : snapshot.storyTitle

  const styleDirection: Record<SceneArtStyle, string> = {
    bookplate:
      'Classic interactive fiction bookplate illustration, finely inked copperplate engraving with warm muted watercolor wash on aged cream parchment, atmospheric candlelight and depth, no text or borders.',
    painterly:
      'Atmospheric painterly fantasy environment illustration, rich chiaroscuro lighting, tactile stone and wood textures, cinematic wide composition, faithful to the story scene, no text or watermarks.',
    woodcut:
      'Hand-carved gothic woodcut print illustration, dramatic ink linework and crosshatching, moody sepia and slate ink accents, classic adventure book illustration, no readable text.',
    watercolor:
      'Delicate hand-painted storybook watercolor and ink wash illustration, soft atmospheric perspective, rich narrative props and architectural details, no captions or UI text.',
  }

  if (!sceneText) {
    return styleDirection[style]
  }

  return `${styleDirection[style]}\n\nScene context (${heading}):\n${sceneText}`
}

export async function generateSceneIllustration(
  input: GenerateSceneIllustrationInput,
): Promise<GenerateSceneIllustrationOutcome> {
  const prompt = input.prompt.trim()
  if (!prompt) {
    return {
      status: 'failed',
      message: 'Scene prompt is empty. Load a story scene or enter a short description first.',
    }
  }

  if (input.signal?.aborted) {
    return { status: 'cancelled' }
  }

  let guard
  try {
    guard = await guardNimiRuntime({
      feature: 'Scene Illustrator',
      action: 'ai',
      slotId: ART_SLOT_ID,
      ...(input.signal ? { signal: input.signal } : {}),
    })
  }
  catch (error) {
    if (input.signal?.aborted) {
      return { status: 'cancelled' }
    }
    if (isNimiConnectionRequiredResult(error)) {
      return { status: 'connection-required', blocked: error }
    }
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
    }
  }
  if (isNimiConnectionRequiredResult(guard)) {
    return { status: 'connection-required', blocked: guard }
  }

  const scope = guard.scope
  if (scope.signal.aborted || input.signal?.aborted) {
    return { status: 'cancelled' }
  }

  let cancelled = false
  let activeJobId: string | null = null
  let cancelSub: (() => Promise<void>) | null = null

  const triggerCancel = () => {
    if (cancelled) {
      return
    }
    cancelled = true
    void cancelSub?.().catch(() => undefined)
    if (activeJobId && !scope.signal.aborted) {
      const id = activeJobId
      activeJobId = null
      void scope.client.ai.scenarioJobs.cancel(id, 'user_cancelled').catch(() => undefined)
    }
  }

  const unregister = registerActiveNimiOperation(triggerCancel)
  const onCallerAbort = () => triggerCancel()
  const onScopeAbort = () => triggerCancel()
  input.signal?.addEventListener('abort', onCallerAbort, { once: true })
  scope.signal.addEventListener('abort', onScopeAbort, { once: true })

  const report = (job: NimiLocalAppScenarioJob) => {
    input.onProgress?.({
      status: job.status,
      progressPercent: job.progressPercent,
      currentStep: job.progressCurrentStep,
      totalSteps: job.progressTotalSteps,
    })
  }

  try {
    let capability: ResolvedImageCapability = { imageCaps: null, isLocal: false }
    if (typeof scope.client.aiConfig?.get === 'function') {
      try {
        const snapshot = await scope.client.aiConfig.get({ slotId: ART_SLOT_ID })
        capability = resolveImageCapability(snapshot)
      }
      catch {
        // Best-effort profile lookup; fall back to conservative empty optional fields.
      }
    }

    if (cancelled || input.signal?.aborted || scope.signal.aborted) {
      return { status: 'cancelled' }
    }

    const spec = buildSceneGenerateSpec(prompt, input, capability)
    const submitted = await scope.client.ai.scenarioJobs.submit(spec, {
      selection: { slotId: ART_SLOT_ID },
      clientSubmissionId: makeSubmissionId(),
    })

    let job = submitted.job
    activeJobId = job.jobId
    report(job)

    if (cancelled || input.signal?.aborted || scope.signal.aborted) {
      triggerCancel()
      return { status: 'cancelled' }
    }

    if (!TERMINAL_STATUSES.has(job.status)) {
      const subscription = await scope.client.ai.scenarioJobs.subscribe(job.jobId)
      cancelSub = () => subscription.cancel()
      try {
        for await (const event of subscription as AsyncIterable<NimiLocalAppScenarioJobEvent>) {
          if (cancelled || input.signal?.aborted || scope.signal.aborted) {
            await subscription.cancel().catch(() => undefined)
            return { status: 'cancelled' }
          }
          job = event.job
          report(job)
          if (TERMINAL_STATUSES.has(job.status)) {
            break
          }
        }
      }
      finally {
        await subscription.cancel().catch(() => undefined)
      }

      if (!TERMINAL_STATUSES.has(job.status) && !cancelled) {
        const latest = await scope.client.ai.scenarioJobs.get(job.jobId)
        job = latest.job
        report(job)
      }
    }

    activeJobId = null

    if (cancelled || job.status === 'canceled') {
      return { status: 'cancelled' }
    }
    if (job.status !== 'completed') {
      return {
        status: 'failed',
        message: job.reasonDetail || `Scene illustration did not complete (${job.reasonCode || job.status}).`,
      }
    }

    let primary: NimiLocalAppScenarioArtifact | undefined =
      job.artifacts.find((artifact) => artifact.artifactRole === 'primary') ?? job.artifacts[0]
    if (!primary) {
      const refreshed = await scope.client.ai.scenarioJobs.get(job.jobId)
      primary =
        refreshed.job.artifacts.find((artifact) => artifact.artifactRole === 'primary') ??
        refreshed.job.artifacts[0]
    }
    if (!primary) {
      return { status: 'failed', message: 'Nimi Runtime completed the job without returning an image artifact.' }
    }

    let bytes = primary.bytes
    let mimeType = primary.mimeType || 'image/png'
    if (!bytes || bytes.byteLength === 0) {
      const read = await scope.client.ai.artifacts.read(primary.artifactId)
      bytes = read.bytes
      mimeType = read.mimeType || mimeType
    }
    if (!bytes || bytes.byteLength === 0) {
      return { status: 'failed', message: 'Scene illustration returned empty image data.' }
    }

    return {
      status: 'completed',
      bytes,
      mimeType,
      width: primary.width,
      height: primary.height,
      jobId: job.jobId,
      artifactId: primary.artifactId,
    }
  }
  catch (error) {
    if (cancelled || input.signal?.aborted || scope.signal.aborted) {
      return { status: 'cancelled' }
    }
    if (isNimiConnectionRequiredResult(error)) {
      return { status: 'connection-required', blocked: error }
    }
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
    }
  }
  finally {
    unregister()
    input.signal?.removeEventListener('abort', onCallerAbort)
    scope.signal.removeEventListener('abort', onScopeAbort)
  }
}
