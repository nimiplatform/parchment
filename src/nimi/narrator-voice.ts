import {
  getNimiShell,
  isNimiSlotReady,
  type NimiRequireRuntimeBlockedResult,
} from '@nimiplatform/app-shell'
import type { NimiLocalAppScenarioJob, NimiLocalAppScenarioJobEvent } from '@nimiplatform/sdk/app'
import {
  guardNimiRuntime,
  isNimiConnectionRequiredResult,
  registerActiveNimiOperation,
} from './runtime.js'
import { VOICE_SLOT_ID } from './types.js'

export type NarrationOutcome =
  | { readonly status: 'played'; readonly mimeType: string; readonly byteLength: number }
  | { readonly status: 'cancelled' }
  | { readonly status: 'connection-required'; readonly blocked: NimiRequireRuntimeBlockedResult }
  | { readonly status: 'failed'; readonly message: string }

export interface SynthesizeNarrationInput {
  readonly text: string
  readonly language?: string
  readonly signal?: AbortSignal
  readonly playAudio?: (bytes: Uint8Array, mimeType: string, signal?: AbortSignal) => Promise<void>
}

const TERMINAL_STATUSES = new Set<NimiLocalAppScenarioJob['status']>([
  'completed',
  'failed',
  'canceled',
  'timeout',
])

let activeAudioCleanup: (() => void) | null = null

export function stopActiveNarrationPlayback(): void {
  activeAudioCleanup?.()
  activeAudioCleanup = null
}

async function defaultPlayAudioBytes(bytes: Uint8Array, mimeType: string, signal?: AbortSignal): Promise<void> {
  stopActiveNarrationPlayback()
  if (signal?.aborted) {
    return
  }

  const copied = new Uint8Array(bytes.byteLength)
  copied.set(bytes)
  const blob = new Blob([copied.buffer], { type: mimeType || 'audio/mpeg' })
  const objectUrl = URL.createObjectURL(blob)
  const audio = new Audio(objectUrl)

  await new Promise<void>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      audio.pause()
      audio.src = ''
      URL.revokeObjectURL(objectUrl)
      signal?.removeEventListener('abort', onAbort)
      if (activeAudioCleanup === finish) {
        activeAudioCleanup = null
      }
    }
    const finish = () => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      resolve()
    }
    const fail = (err: Error) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      reject(err)
    }
    const onAbort = () => finish()

    activeAudioCleanup = finish
    signal?.addEventListener('abort', onAbort, { once: true })
    audio.onended = finish
    audio.onerror = () => fail(new Error('Audio playback failed. Check your system audio output settings.'))
    void audio.play().catch((err) => {
      fail(err instanceof Error ? err : new Error(String(err)))
    })
  })
}

export function normalizeNarrationLanguage(language?: string): string {
  const cleaned = (language ?? '').trim().toLowerCase()
  if (cleaned === 'zh' || cleaned === 'zh-cn') {
    return 'zh-CN'
  }
  if (cleaned === 'en-gb') {
    return 'en-GB'
  }
  return 'en-US'
}

export async function synthesizeAndPlayNarration(input: SynthesizeNarrationInput): Promise<NarrationOutcome> {
  const cleanedText = input.text.replace(/\s+/g, ' ').trim()
  if (!cleanedText) {
    return { status: 'failed', message: 'There is no story passage to read aloud yet.' }
  }

  if (input.signal?.aborted) {
    return { status: 'cancelled' }
  }

  let guard
  try {
    guard = await guardNimiRuntime({
      feature: 'Narrator Voice',
      action: 'ai',
      slotId: VOICE_SLOT_ID,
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

  const controller = new AbortController()
  let activeJobId: string | null = null
  let subscriptionCancel: (() => Promise<void>) | null = null

  const cancelAll = () => {
    if (!controller.signal.aborted) {
      controller.abort()
    }
    stopActiveNarrationPlayback()
    void subscriptionCancel?.().catch(() => undefined)
    if (activeJobId && !scope.signal.aborted) {
      const id = activeJobId
      activeJobId = null
      void scope.client.ai.scenarioJobs.cancel(id, 'user_cancelled').catch(() => undefined)
    }
  }

  const unregister = registerActiveNimiOperation(cancelAll)
  const onCallerAbort = () => cancelAll()
  const onScopeAbort = () => cancelAll()
  input.signal?.addEventListener('abort', onCallerAbort, { once: true })
  scope.signal.addEventListener('abort', onScopeAbort, { once: true })

  try {
    const shell = getNimiShell()
    const voiceSlot = shell?.getSlotState(VOICE_SLOT_ID)
    const voiceId = isNimiSlotReady(voiceSlot) ? voiceSlot?.voiceId : undefined

    const submitted = await scope.client.ai.scenarioJobs.submit(
      {
        type: 'speech-synthesize',
        text: cleanedText.slice(0, 1200),
        language: normalizeNarrationLanguage(input.language),
        audioFormat: 'mp3',
        emotion: '',
        voiceRef: voiceId ? { type: 'preset', id: voiceId } : null,
        timingMode: 'none',
        voiceRenderHints: null,
      },
      {
        selection: { slotId: VOICE_SLOT_ID },
      },
    )

    let job = submitted.job
    activeJobId = job.jobId

    if (controller.signal.aborted) {
      cancelAll()
      return { status: 'cancelled' }
    }

    if (!TERMINAL_STATUSES.has(job.status)) {
      const sub = await scope.client.ai.scenarioJobs.subscribe(job.jobId)
      subscriptionCancel = () => sub.cancel()
      try {
        for await (const event of sub as AsyncIterable<NimiLocalAppScenarioJobEvent>) {
          if (controller.signal.aborted) {
            await sub.cancel().catch(() => undefined)
            return { status: 'cancelled' }
          }
          job = event.job
          if (TERMINAL_STATUSES.has(job.status)) {
            break
          }
        }
      }
      finally {
        await sub.cancel().catch(() => undefined)
      }
    }

    activeJobId = null

    if (controller.signal.aborted || job.status === 'canceled') {
      return { status: 'cancelled' }
    }
    if (job.status !== 'completed') {
      return {
        status: 'failed',
        message: job.reasonDetail || `Narration synthesis did not complete (${job.reasonCode || job.status}).`,
      }
    }

    const artifact = job.artifacts[0]
    if (!artifact) {
      return { status: 'failed', message: 'Nimi Runtime did not return an audio artifact.' }
    }

    let bytes = artifact.bytes
    let mimeType = artifact.mimeType || 'audio/mpeg'
    if (!bytes || bytes.byteLength === 0) {
      const read = await scope.client.ai.artifacts.read(artifact.artifactId)
      bytes = read.bytes
      mimeType = read.mimeType || mimeType
    }
    if (!bytes || bytes.byteLength === 0) {
      return { status: 'failed', message: 'Narration synthesis returned empty audio data.' }
    }

    const player = input.playAudio ?? defaultPlayAudioBytes
    await player(bytes, mimeType, controller.signal)
    if (controller.signal.aborted) {
      return { status: 'cancelled' }
    }
    return { status: 'played', mimeType, byteLength: bytes.byteLength }
  }
  catch (error) {
    if (controller.signal.aborted) {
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
