import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  NimiAppScope,
  NimiAppSessionSnapshot,
  NimiRequireRuntimeBlockedResult,
  NimiRequireRuntimeOptions,
  NimiRequireRuntimeResult,
  NimiShellElement,
  NimiShellSlotState,
} from '@nimiplatform/app-shell'
import type {
  NimiLocalAppScenarioJob,
  NimiLocalAppScenarioJobEvent,
  NimiLocalAppTextTurnEvent,
} from '@nimiplatform/sdk/app'
import { ProviderBasedBrowserDialog } from '../../upstream/asyncglk/src/dialog/browser/browser.js'
import {
  attachBundledStoryButton,
  BUNDLED_ADVENTURE_STORY,
  loadBundledStory,
} from '../bundled-story.js'
import {
  buildCompanionMessages,
  extractSuggestedCommands,
  runCompanionStream,
} from '../companion-ai.js'
import {
  applyParchmentSavesToLocalStorage,
  collectLocalParchmentSaves,
  GUEST_JOURNAL_STORAGE_KEY,
  loadBundleFromNimiPc,
  loadGuestJournalEntries,
  NIMI_SYNC_ASSET_BUNDLE_PATH,
  NIMI_SYNC_JSON_BUNDLE_PATH,
  NIMI_SYNC_META_PATH,
  saveBundleToNimiPc,
  saveGuestJournalEntries,
} from '../journal-storage.js'
import {
  attachCompanionKeyboardIsolation,
  mountNimiCompanion,
  unmountNimiCompanion,
} from '../mount-companion.js'
import { synthesizeAndPlayNarration } from '../narrator-voice.js'
import {
  abortAllActiveNimiOperations,
  attachNimiShellKeyboardIsolation,
  getActiveNimiOperationCount,
  isNimiSlotReady,
  isSnapshotRevoked,
  isTransientScopeDisconnect,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  readPassiveShellState,
  registerActiveNimiOperation,
  resolveShellViewKey,
  setRequireRuntimeOverride,
  startPassiveNimiShellObserver,
} from '../runtime.js'
import { buildSceneArtPrompt, generateSceneIllustration } from '../scene-art.js'
import {
  dispatchCommandToStory,
  readTranscriptSnapshot,
  SAMPLE_IF_EXCERPT,
} from '../transcript.js'
import type { AdventureJournalEntry, TranscriptSnapshot } from '../types.js'

function makeBlockedResult(
  reason: NimiRequireRuntimeBlockedResult['reason'] = 'disconnected',
  slotId?: string,
): NimiRequireRuntimeBlockedResult {
  return {
    ok: false,
    reason,
    reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
    prompted: true,
    ...(slotId ? { slotId } : {}),
  }
}

function makeMockShell(options: {
  connected?: boolean
  viewKey?: string | null
  openCenterSpy?: ReturnType<typeof vi.fn>
  slots?: Record<string, NimiShellSlotState | null>
} = {}): NimiShellElement & EventTarget {
  const target = new EventTarget()
  const controller = new AbortController()
  const scope = options.connected
    ? ({
        viewKey: options.viewKey ?? 'user-1:pc-1',
        signal: controller.signal,
        client: {},
      } as unknown as NimiAppScope)
    : null

  return Object.assign(target, {
    ready: true,
    scope,
    snapshot: scope
      ? {
          webView: null,
          pendingRevocation: false,
          view: { viewKey: scope.viewKey, scope },
          revoked: false,
          identity: {
            status: 'signed-in',
            viewKey: options.viewKey ?? 'user-1:pc-1',
            user: { displayName: 'Ada' },
          },
          runtime: {
            status: 'connected',
            scope,
            displayName: 'Home PC',
          },
        }
      : {
          webView: null,
          pendingRevocation: false,
          view: null,
          revoked: false,
          identity: { status: 'signed-out', viewKey: null, user: null },
          runtime: { status: 'disconnected', displayName: null },
        },
    getSlotState: vi.fn((slotId: string) => options.slots?.[slotId] ?? null),
    openCenter: options.openCenterSpy ?? vi.fn(),
  }) as unknown as NimiShellElement & EventTarget
}

function makeSnapshot(overrides: Partial<TranscriptSnapshot> = {}): TranscriptSnapshot {
  return {
    storyTitle: 'Lantern Keep',
    storyKey: 'lantern-keep',
    statusBar: 'West of Lantern Keep   Score: 0   Moves: 1',
    recentText: SAMPLE_IF_EXCERPT,
    latestPassage: 'You stand beside a weathered stone archway half-buried in autumn ivy. On the oak table rests a brass lantern.',
    hasLiveStory: true,
    hasLineInput: true,
    lineCount: 6,
    source: 'live',
    ...overrides,
  }
}

function createInMemoryRuntimeStorage() {
  const jsonDocs = new Map<string, unknown>()
  const assets = new Map<string, { bytes: Uint8Array; mediaType: string }>()

  const storage = {
    readJson: vi.fn(async (relativePath: string) => {
      if (!jsonDocs.has(relativePath)) {
        const err = Object.assign(new Error(`Not found: ${relativePath}`), { status: 404, code: 'NOT_FOUND' })
        throw err
      }
      const value = jsonDocs.get(relativePath)
      return { relativePath, value, sizeBytes: JSON.stringify(value).length }
    }),
    writeJson: vi.fn(async (relativePath: string, value: unknown) => {
      jsonDocs.set(relativePath, value)
      return { relativePath, value, sizeBytes: JSON.stringify(value).length }
    }),
    removeJson: vi.fn(async (relativePath: string) => {
      jsonDocs.delete(relativePath)
      return { removed: true }
    }),
    assets: {
      write: vi.fn(async (input: { relativePath: string; body: Uint8Array; mediaType?: string }) => {
        const bytes = ArrayBuffer.isView(input.body)
          ? new Uint8Array(input.body.buffer, input.body.byteOffset, input.body.byteLength).slice()
          : new Uint8Array()
        assets.set(input.relativePath, { bytes, mediaType: input.mediaType ?? 'application/octet-stream' })
        return { relativePath: input.relativePath, sizeBytes: bytes.byteLength }
      }),
      read: vi.fn(async (input: { relativePath: string }) => {
        const found = assets.get(input.relativePath)
        if (!found) {
          const err = Object.assign(new Error(`Asset not found: ${input.relativePath}`), { status: 404, code: 'NOT_FOUND' })
          throw err
        }
        return {
          relativePath: input.relativePath,
          mediaType: found.mediaType,
          sizeBytes: found.bytes.byteLength,
          body: (async function* () {
            yield found.bytes
          })(),
        }
      }),
    },
  }

  return { storage, jsonDocs, assets }
}

beforeEach(() => {
  unmountNimiCompanion()
  setRequireRuntimeOverride(null)
  abortAllActiveNimiOperations()
  document.body.innerHTML = ''
  localStorage.clear()
})

describe('Guest-preview passive startup & keyboard isolation', () => {
  it('observes <nimi-shell> passively on cold start without calling requireNimiRuntime or openCenter', async () => {
    const openCenterSpy = vi.fn()
    const requireSpy = vi.fn<(_?: NimiRequireRuntimeOptions) => Promise<NimiRequireRuntimeResult>>()
    setRequireRuntimeOverride(requireSpy)

    const shell = makeMockShell({ connected: false, openCenterSpy })
    const observedStates: Array<{ connected: boolean; shellReady: boolean }> = []

    const stop = startPassiveNimiShellObserver({
      resolveShell: async () => shell,
      onStateChange: (state) => {
        observedStates.push({ connected: state.connected, shellReady: state.shellReady })
      },
      onScopeCleared: vi.fn(),
    })

    await Promise.resolve()
    await Promise.resolve()

    expect(observedStates.length).toBeGreaterThan(0)
    expect(observedStates[observedStates.length - 1]).toEqual({ connected: false, shellReady: true })
    expect(openCenterSpy).not.toHaveBeenCalled()
    expect(requireSpy).not.toHaveBeenCalled()
    stop()
  })

  it('derives slot readiness via official isNimiSlotReady helper', () => {
    const readySlot: NimiShellSlotState = {
      slotId: 'companion',
      capabilityContract: 'text.generate',
      label: 'AI Story Companion',
      modelName: 'gpt-4o-mini',
      source: 'cloud',
      posture: 'cloud-configured',
      ready: true,
    }
    const unconfiguredSlot: NimiShellSlotState = {
      slotId: 'art',
      capabilityContract: 'image.generate',
      label: 'Scene Illustrator',
      modelName: '',
      source: 'unset',
      posture: 'unconfigured',
      ready: false,
    }
    const shell = makeMockShell({
      connected: true,
      slots: {
        companion: readySlot,
        art: unconfiguredSlot,
        voice: null,
      },
    })

    const state = readPassiveShellState(shell)
    expect(isNimiSlotReady(readySlot)).toBe(true)
    expect(isNimiSlotReady(unconfiguredSlot)).toBe(false)
    expect(state.companionSlotReady).toBe(true)
    expect(state.artSlotReady).toBe(false)
    expect(state.voiceSlotReady).toBe(false)
  })

  it('prevents keystrokes inside Companion root and <nimi-shell> from bubbling to document (protecting GlkOte focus)', () => {
    const documentKeydownSpy = vi.fn()
    document.addEventListener('keydown', documentKeydownSpy)

    const companionRoot = document.createElement('div')
    const input = document.createElement('input')
    companionRoot.appendChild(input)
    document.body.appendChild(companionRoot)

    const fakeShell = document.createElement('div')
    const shellBtn = document.createElement('button')
    fakeShell.appendChild(shellBtn)
    document.body.appendChild(fakeShell)

    const detachCompanion = attachCompanionKeyboardIsolation(companionRoot)
    const detachShell = attachNimiShellKeyboardIsolation(fakeShell)

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
    shellBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    expect(documentKeydownSpy).not.toHaveBeenCalled()

    // Outside both isolated containers, document still receives normal Parchment game keydowns!
    const gameport = document.createElement('div')
    document.body.appendChild(gameport)
    gameport.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', bubbles: true }))
    expect(documentKeydownSpy).toHaveBeenCalledTimes(1)

    detachCompanion()
    detachShell()
    document.removeEventListener('keydown', documentKeydownSpy)
  })
})

describe('Transcript reader & parser command extraction/dispatch', () => {
  it('reads live GridWindow and BufferWindow transcript cleanly and extracts latest passage', () => {
    document.body.innerHTML = `
      <div id="windowport">
        <div class="WindowFrame GridWindow">
          <div class="GridLine">West of House   Score: 5   Moves: 2</div>
        </div>
        <div class="WindowFrame BufferWindow">
          <div class="BufferWindowInner">
            <div class="BufferLine">Opening banner text.</div>
            <div class="BufferLine">&gt; examine mailbox</div>
            <div class="BufferLine">The small mailbox is closed.</div>
            <div class="BufferLine">&gt;<textarea class="Input LineInput">draft typing</textarea></div>
          </div>
        </div>
      </div>
    `

    const snap = readTranscriptSnapshot()
    expect(snap.source).toBe('live')
    expect(snap.hasLiveStory).toBe(true)
    expect(snap.hasLineInput).toBe(true)
    expect(snap.statusBar).toContain('West of House')
    expect(snap.recentText).not.toContain('draft typing')
    expect(snap.latestPassage).toBe('The small mailbox is closed.')
  })

  it('extracts deduplicated CMD suggestions and dispatches commands into active LineInput', () => {
    const markdown = [
      '你想检查桌子上的物品，在经典互动小说中可以用 `examine`：',
      '- CMD: examine table',
      '- CMD: look on table',
      '- **CMD:** `examine table`',
      '2. CMD: take brass lantern',
    ].join('\n')

    expect(extractSuggestedCommands(markdown)).toEqual([
      'examine table',
      'look on table',
      'take brass lantern',
    ])

    document.body.innerHTML = `
      <div id="windowport">
        <textarea class="Input LineInput"></textarea>
      </div>
    `
    const textarea = document.querySelector('textarea')!
    const keypressSpy = vi.fn()
    textarea.addEventListener('keypress', keypressSpy)

    const sent = dispatchCommandToStory('examine table', { submit: true })
    expect(sent).toBe(true)
    expect(textarea.value).toBe('examine table')
    expect(keypressSpy).toHaveBeenCalledTimes(1)
  })
})

describe('AI Story Companion (companion slot — text.generate)', () => {
  it('returns connection-required cleanly when requireNimiRuntime is blocked', async () => {
    const requireSpy = vi.fn(async () => makeBlockedResult('disconnected', 'companion'))
    setRequireRuntimeOverride(requireSpy)

    const result = await runCompanionStream({
      mode: 'hint',
      hintLevel: 'gentle',
      snapshot: makeSnapshot(),
    })

    expect(requireSpy).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ai', slotId: 'companion' }),
    )
    expect(result.status).toBe('connection-required')
  })

  it('streams deltas via scope.client.ai.text.streamTurn and supports cancellation', async () => {
    const cancelSpy = vi.fn(async () => undefined)
    const streamTurnSpy = vi.fn(async () => {
      const events: NimiLocalAppTextTurnEvent[] = [
        { type: 'delta', sequence: '1', traceId: 't1', itemIndex: 0, text: 'Try inspecting the oak table:\n' },
        { type: 'delta', sequence: '2', traceId: 't1', itemIndex: 0, text: '- CMD: examine table' },
        { type: 'completed', sequence: '3', traceId: 't1', finishReason: 'stop' },
      ]
      return {
        cancel: cancelSpy,
        async *[Symbol.asyncIterator]() {
          for (const ev of events) {
            yield ev
          }
        },
      }
    })

    const scopeController = new AbortController()
    setRequireRuntimeOverride(async () => ({
      ok: true,
      scope: {
        viewKey: 'acct-1',
        signal: scopeController.signal,
        client: {
          ai: {
            text: { streamTurn: streamTurnSpy },
          },
        },
      } as unknown as NimiAppScope,
    }))

    const deltas: string[] = []
    const outcome = await runCompanionStream({
      mode: 'command',
      userInput: '看看桌子上有什么',
      snapshot: makeSnapshot(),
      onDelta: (delta) => deltas.push(delta),
    })

    expect(outcome.status).toBe('completed')
    if (outcome.status === 'completed') {
      expect(outcome.text).toContain('examine table')
      expect(extractSuggestedCommands(outcome.text)).toEqual(['examine table'])
    }
    expect(deltas.length).toBe(2)
    expect(streamTurnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: { slotId: 'companion' },
      }),
    )

    // Verify spoiler-free prompt includes transcript grounding
    const built = buildCompanionMessages({ mode: 'hint', hintLevel: 'gentle', snapshot: makeSnapshot() })
    expect(built[0].text).toContain('SPOILER SAFETY')
    expect(built[1].text).toContain('Lantern Keep')
  })

  it('cancels an in-flight companion stream cleanly on AbortSignal', async () => {
    const cancelSpy = vi.fn(async () => undefined)
    const abortController = new AbortController()
    const streamTurnSpy = vi.fn(async () => ({
      cancel: cancelSpy,
      async *[Symbol.asyncIterator]() {
        yield { type: 'delta', sequence: '1', traceId: 't2', itemIndex: 0, text: 'Partial hint…' } as NimiLocalAppTextTurnEvent
        abortController.abort()
        yield { type: 'delta', sequence: '2', traceId: 't2', itemIndex: 0, text: 'Should not appear' } as NimiLocalAppTextTurnEvent
      },
    }))

    setRequireRuntimeOverride(async () => ({
      ok: true,
      scope: {
        viewKey: 'acct-1',
        signal: new AbortController().signal,
        client: { ai: { text: { streamTurn: streamTurnSpy } } },
      } as unknown as NimiAppScope,
    }))

    const outcome = await runCompanionStream({
      mode: 'hint',
      snapshot: makeSnapshot(),
      signal: abortController.signal,
    })

    expect(outcome.status).toBe('cancelled')
    expect(cancelSpy).toHaveBeenCalled()
  })
})

describe('Optional Scene Illustrator (art) & Narrator Voice (voice)', () => {
  it('submits image-generate job on art slot, tracks progress, and reads artifact bytes', async () => {
    const fakePng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
    const submitSpy = vi.fn(async () => ({
      job: {
        jobId: 'job-art-1',
        scenarioType: 'image-generate',
        status: 'running',
        progressPercent: 10,
        progressCurrentStep: 1,
        progressTotalSteps: 4,
        reasonCode: '',
        reasonDetail: '',
        artifacts: [],
        traceId: 'trace-1',
        createdAt: null,
        updatedAt: null,
      } as NimiLocalAppScenarioJob,
    }))

    const subscribeSpy = vi.fn(async () => ({
      cancel: vi.fn(async () => undefined),
      async *[Symbol.asyncIterator]() {
        yield {
          eventType: 'completed',
          sequence: '2',
          traceId: 'trace-1',
          timestamp: null,
          job: {
            jobId: 'job-art-1',
            scenarioType: 'image-generate',
            status: 'completed',
            progressPercent: 100,
            progressCurrentStep: 4,
            progressTotalSteps: 4,
            reasonCode: '',
            reasonDetail: '',
            artifacts: [
              {
                artifactRole: 'primary',
                artifactId: 'art-1',
                mimeType: 'image/png',
                bytes: new Uint8Array(0),
                sizeBytes: fakePng.byteLength,
                sha256: 'abc',
                durationMs: 0,
                width: 1024,
                height: 576,
                sampleRateHz: 0,
                channels: 0,
              },
            ],
            traceId: 'trace-1',
            createdAt: null,
            updatedAt: null,
          },
        } as NimiLocalAppScenarioJobEvent
      },
    }))

    const readArtifactSpy = vi.fn(async () => ({
      bytes: fakePng,
      mimeType: 'image/png',
      sizeBytes: fakePng.byteLength,
    }))

    setRequireRuntimeOverride(async () => ({
      ok: true,
      scope: {
        viewKey: 'acct-1',
        signal: new AbortController().signal,
        client: {
          ai: {
            scenarioJobs: {
              submit: submitSpy,
              subscribe: subscribeSpy,
              cancel: vi.fn(async () => ({ job: {} })),
              get: vi.fn(),
            },
            artifacts: { read: readArtifactSpy },
          },
        },
      } as unknown as NimiAppScope,
    }))

    const prompt = buildSceneArtPrompt(makeSnapshot(), 'bookplate')
    expect(prompt).toContain('brass lantern')

    const progressUpdates: number[] = []
    const result = await generateSceneIllustration({
      prompt,
      aspectRatio: '16:9',
      style: 'bookplate',
      onProgress: (p) => progressUpdates.push(p.progressPercent),
    })

    expect(result.status).toBe('completed')
    if (result.status === 'completed') {
      expect(result.bytes).toEqual(fakePng)
      expect(result.mimeType).toBe('image/png')
      expect(result.width).toBe(1024)
    }
    expect(progressUpdates).toEqual([10, 100])
    expect(submitSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'image-generate',
        size: '',
        aspectRatio: '',
        quality: '',
        style: '',
        outputFormat: 'png',
      }),
      expect.objectContaining({ selection: { slotId: 'art' } }),
    )
    expect(readArtifactSpy).toHaveBeenCalledWith('art-1')
  })

  it('negotiates image.generate geometry for local Stable Diffusion and cloud capability profiles and folds style into prompt', async () => {
    const fakePng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
    const submitSpy = vi.fn(async () => ({
      job: {
        jobId: 'job-art-caps',
        scenarioType: 'image-generate',
        status: 'completed',
        progressPercent: 100,
        progressCurrentStep: 1,
        progressTotalSteps: 1,
        reasonCode: '',
        reasonDetail: '',
        artifacts: [
          {
            artifactRole: 'primary',
            artifactId: 'art-caps',
            mimeType: 'image/png',
            bytes: fakePng,
            sizeBytes: fakePng.byteLength,
            sha256: 'abc',
            durationMs: 0,
            width: 1344,
            height: 768,
            sampleRateHz: 0,
            channels: 0,
          },
        ],
        traceId: 'trace-caps',
        createdAt: null,
        updatedAt: null,
      } as NimiLocalAppScenarioJob,
    }))

    const aiConfigGet = vi
      .fn()
      // 1. Local SD with empty supportedAspectRatios & empty supportedSizes
      .mockResolvedValueOnce({
        config: null,
        revision: 'rev-sd',
        effectiveSelections: [
          {
            capabilityContract: 'image.generate',
            state: 'ready',
            reasons: [],
            resource: {
              oneofKind: 'local',
              local: {
                loadoutRef: 'sd-local',
                label: 'Local SD',
                capabilityContract: 'image.generate',
                implementation: {
                  implementationId: 'sdcpp',
                  driverId: 'stablediffusion',
                  driverDialect: 'sdcpp',
                },
                implementationSupportedFeatures: [],
                configuredFeatures: [],
                state: 'ready',
                reasons: [],
                capabilityProfile: {
                  wireDialect: 'sdcpp',
                  inputRoles: [],
                  silentIgnoreFields: [],
                  detail: {
                    oneofKind: 'image',
                    image: {
                      supportedBackgrounds: [],
                      supportedControlTypes: [],
                      supportedOutputFormats: ['png'],
                      supportedSizes: [],
                      supportedAspectRatios: [],
                      supportsNegativePrompt: true,
                      supportsSeed: true,
                      supportsStrength: false,
                      supportedScales: [],
                    },
                  },
                },
              },
            },
          },
        ],
      })
      // 2. Local SD with explicit pixel supportedSizes & supportsNegativePrompt: false
      .mockResolvedValueOnce({
        config: null,
        revision: 'rev-sd-flux',
        effectiveSelections: [
          {
            capabilityContract: 'image.generate',
            state: 'ready',
            reasons: [],
            resource: {
              oneofKind: 'local',
              local: {
                loadoutRef: 'sd-flux',
                label: 'Local Flux',
                capabilityContract: 'image.generate',
                implementation: {
                  implementationId: 'sdcpp',
                  driverId: 'stablediffusion',
                  driverDialect: 'sdcpp',
                },
                implementationSupportedFeatures: [],
                configuredFeatures: [],
                state: 'ready',
                reasons: [],
                capabilityProfile: {
                  wireDialect: 'sdcpp',
                  inputRoles: [],
                  silentIgnoreFields: [],
                  detail: {
                    oneofKind: 'image',
                    image: {
                      supportedBackgrounds: [],
                      supportedControlTypes: [],
                      supportedOutputFormats: ['png'],
                      supportedSizes: ['1024x1024', '1152x896', '1344x768'],
                      supportedAspectRatios: [],
                      supportsNegativePrompt: false,
                      supportsSeed: true,
                      supportsStrength: false,
                      supportedScales: [],
                    },
                  },
                },
              },
            },
          },
        ],
      })
      // 3. Cloud profile with supportedAspectRatios & scale-tier supportedSizes
      .mockResolvedValueOnce({
        config: null,
        revision: 'rev-cloud',
        effectiveSelections: [
          {
            capabilityContract: 'image.generate',
            state: 'ready',
            reasons: [],
            resource: {
              oneofKind: 'cloud',
              cloud: {
                connector: {
                  connectorRef: 'c-1',
                  label: 'Cloud',
                  provider: 'google',
                  state: 'ready',
                  reasons: [],
                },
                target: {
                  connectorRef: 'c-1',
                  label: 'Cloud Image',
                  capabilityContract: 'image.generate',
                  target: {
                    provider: 'google',
                    modelId: 'cloud-image',
                    wireDialect: 'gemini',
                    targetSource: 'catalog',
                  },
                  supportedFeatures: [],
                  state: 'ready',
                  reasons: [],
                  capabilityProfile: {
                    wireDialect: 'gemini',
                    inputRoles: [],
                    silentIgnoreFields: [],
                    detail: {
                      oneofKind: 'image',
                      image: {
                        supportedBackgrounds: [],
                        supportedControlTypes: [],
                        supportedOutputFormats: ['png', 'jpeg'],
                        supportedSizes: ['1K', '2K', '4K'],
                        supportedAspectRatios: ['1:1', '16:9', '4:3', '3:4'],
                        supportsNegativePrompt: false,
                        supportsSeed: false,
                        supportsStrength: false,
                        supportedScales: [],
                      },
                    },
                  },
                },
              },
            },
          },
        ],
      })

    setRequireRuntimeOverride(async () => ({
      ok: true,
      scope: {
        viewKey: 'acct-1',
        signal: new AbortController().signal,
        client: {
          aiConfig: { get: aiConfigGet },
          ai: {
            scenarioJobs: {
              submit: submitSpy,
              subscribe: vi.fn(),
              cancel: vi.fn(async () => ({ job: {} })),
              get: vi.fn(),
            },
            artifacts: { read: vi.fn() },
          },
        },
      } as unknown as NimiAppScope,
    }))

    const sdWide = await generateSceneIllustration({
      prompt: 'A weathered stone archway with a brass lantern',
      aspectRatio: '16:9',
      style: 'woodcut',
    })
    expect(sdWide.status).toBe('completed')
    expect(aiConfigGet).toHaveBeenCalledWith({ slotId: 'art' })
    expect(submitSpy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        prompt: 'A weathered stone archway with a brass lantern\nStyle: woodcut',
        negativePrompt: 'text, watermark, signature, UI frame, caption, modern logos',
        size: '1344x768',
        aspectRatio: '',
        quality: '',
        style: '',
        outputFormat: 'png',
      }),
      expect.objectContaining({ selection: { slotId: 'art' } }),
    )

    const sdSquare = await generateSceneIllustration({
      prompt: 'A candlelit cellar doorway',
      aspectRatio: '1:1',
      style: 'watercolor',
    })
    expect(sdSquare.status).toBe('completed')
    expect(submitSpy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        prompt: 'A candlelit cellar doorway\nStyle: watercolor',
        negativePrompt: '',
        size: '1024x1024',
        aspectRatio: '',
        quality: '',
        style: '',
        outputFormat: 'png',
      }),
      expect.objectContaining({ selection: { slotId: 'art' } }),
    )

    const cloudFourThree = await generateSceneIllustration({
      prompt: 'A weathered stone archway with a brass lantern',
      aspectRatio: '4:3',
      style: 'painterly',
    })
    expect(cloudFourThree.status).toBe('completed')
    expect(submitSpy).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        prompt: 'A weathered stone archway with a brass lantern\nStyle: painterly',
        negativePrompt: '',
        size: '',
        aspectRatio: '4:3',
        quality: '',
        style: '',
        outputFormat: 'png',
      }),
      expect.objectContaining({ selection: { slotId: 'art' } }),
    )
  })

  it('submits speech-synthesize job on voice slot and plays returned audio bytes', async () => {
    const fakeMp3 = new Uint8Array([73, 68, 51, 3, 0, 0, 0])
    const submitSpy = vi.fn(async () => ({
      job: {
        jobId: 'job-tts-1',
        scenarioType: 'speech-synthesize',
        status: 'completed',
        progressPercent: 100,
        progressCurrentStep: 1,
        progressTotalSteps: 1,
        reasonCode: '',
        reasonDetail: '',
        artifacts: [
          {
            artifactId: 'aud-1',
            mimeType: 'audio/mpeg',
            bytes: fakeMp3,
            sizeBytes: fakeMp3.byteLength,
            sha256: 'def',
            durationMs: 1200,
            width: 0,
            height: 0,
            sampleRateHz: 24000,
            channels: 1,
          },
        ],
        traceId: 'trace-tts',
        createdAt: null,
        updatedAt: null,
      } as NimiLocalAppScenarioJob,
    }))

    setRequireRuntimeOverride(async () => ({
      ok: true,
      scope: {
        viewKey: 'acct-1',
        signal: new AbortController().signal,
        client: {
          ai: {
            scenarioJobs: {
              submit: submitSpy,
              subscribe: vi.fn(),
              cancel: vi.fn(),
              get: vi.fn(),
            },
            artifacts: { read: vi.fn() },
          },
        },
      } as unknown as NimiAppScope,
    }))

    const playAudioSpy = vi.fn(async () => undefined)
    const outcome = await synthesizeAndPlayNarration({
      text: 'You stand beside a weathered stone archway.',
      language: 'en-US',
      playAudio: playAudioSpy,
    })

    expect(outcome).toEqual({
      status: 'played',
      mimeType: 'audio/mpeg',
      byteLength: fakeMp3.byteLength,
    })
    expect(submitSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'speech-synthesize', audioFormat: 'mp3', language: 'en-US' }),
      expect.objectContaining({ selection: { slotId: 'voice' } }),
    )
    expect(playAudioSpy).toHaveBeenCalledWith(fakeMp3, 'audio/mpeg', expect.any(AbortSignal))
  })
})

describe('Nimi PC storage sync, asset spilling, and strict guest/revocation isolation', () => {
  const sampleJournal: AdventureJournalEntry[] = [
    {
      id: 'j-1',
      storyKey: 'lantern-keep',
      storyTitle: 'Lantern Keep',
      location: 'Archway',
      exits: 'North: Cellar',
      notes: 'Brass lantern on oak table.',
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
    },
  ]

  it('saves small bundles to JSON and spills large save blobs & oversized bundles to storage.assets cleanly', async () => {
    const { storage, jsonDocs, assets } = createInMemoryRuntimeStorage()
    setRequireRuntimeOverride(async () => ({
      ok: true,
      scope: {
        viewKey: 'acct-1',
        signal: new AbortController().signal,
        client: { storage },
      } as unknown as NimiAppScope,
    }))

    // 1. Small bundle stays in JSON
    const smallSave = await saveBundleToNimiPc({
      journalEntries: sampleJournal,
      savedFiles: [
        {
          path: '/usr/lantern/slot1.glksave',
          encodedData: 'SMALL_SAVE_PAYLOAD',
          atime: 1000,
          mtime: 2000,
          approxBytes: 18,
        },
      ],
    })
    expect(smallSave.status).toBe('saved')
    expect(jsonDocs.has(NIMI_SYNC_JSON_BUNDLE_PATH)).toBe(true)
    expect(jsonDocs.has(NIMI_SYNC_META_PATH)).toBe(true)

    const smallLoaded = await loadBundleFromNimiPc()
    expect(smallLoaded.status).toBe('loaded')
    if (smallLoaded.status === 'loaded') {
      expect(smallLoaded.journalEntries).toEqual(sampleJournal)
      expect(smallLoaded.savedFiles[0]?.encodedData).toBe('SMALL_SAVE_PAYLOAD')
    }

    // 2. Large save blob + oversized bundle spill cleanly into storage.assets
    const bigBlob = 'X'.repeat(4096)
    const spilledSave = await saveBundleToNimiPc({
      journalEntries: sampleJournal,
      savedFiles: [
        {
          path: '/usr/lantern/huge.glksave',
          encodedData: bigBlob,
          atime: 3000,
          mtime: 4000,
          approxBytes: bigBlob.length,
        },
      ],
      saveBlobThresholdBytes: 512,
      jsonThresholdBytes: 128,
    })

    expect(spilledSave.status).toBe('saved')
    if (spilledSave.status === 'saved') {
      expect(spilledSave.meta.storageKind).toBe('asset')
      expect(spilledSave.meta.spilledAssetCount).toBe(1)
      expect(spilledSave.meta.bundlePath).toBe(NIMI_SYNC_ASSET_BUNDLE_PATH)
    }
    expect(assets.has(NIMI_SYNC_ASSET_BUNDLE_PATH)).toBe(true)
    expect(assets.size).toBe(2) // bundle asset + spilled save asset

    const spilledLoaded = await loadBundleFromNimiPc()
    expect(spilledLoaded.status).toBe('loaded')
    if (spilledLoaded.status === 'loaded') {
      expect(spilledLoaded.journalEntries).toEqual(sampleJournal)
      expect(spilledLoaded.savedFiles[0]?.path).toBe('/usr/lantern/huge.glksave')
      expect(spilledLoaded.savedFiles[0]?.encodedData).toBe(bigBlob)
    }
  })

  it('collects and restores local Parchment dialog save files without corrupting metadata', () => {
    const applied = applyParchmentSavesToLocalStorage([
      {
        path: '/usr/zork/save1.glksave',
        encodedData: 'ENCODED_ZORK_SAVE',
        atime: 111,
        mtime: 222,
        approxBytes: 17,
      },
    ])
    expect(applied).toBe(1)

    const collected = collectLocalParchmentSaves()
    expect(collected).toHaveLength(1)
    expect(collected[0].path).toBe('/usr/zork/save1.glksave')
    expect(collected[0].encodedData).toBe('ENCODED_ZORK_SAVE')
  })

  it('treats official Nimi storage not-found errors as empty and surfaces other storage errors', async () => {
    const readJson = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('missing meta'), { reasonCode: 'APP_STORAGE_ENTRY_NOT_FOUND' }))
      .mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 'not-found' }))
      .mockRejectedValueOnce(Object.assign(new Error('grpc missing'), { grpcCode: 5 }))
      .mockRejectedValueOnce(Object.assign(new Error('disk missing sector'), { code: 'APP_STORAGE_IO_ERROR' }))

    setRequireRuntimeOverride(async () => ({
      ok: true,
      scope: {
        viewKey: 'acct-1',
        signal: new AbortController().signal,
        client: { storage: { readJson } },
      } as unknown as NimiAppScope,
    }))

    expect(await loadBundleFromNimiPc()).toEqual({ status: 'empty' })
    expect(await loadBundleFromNimiPc()).toEqual({ status: 'empty' })
    expect(await loadBundleFromNimiPc()).toEqual({ status: 'empty' })

    const failed = await loadBundleFromNimiPc()
    expect(failed.status).toBe('failed')
    if (failed.status === 'failed') {
      expect(failed.message).toContain('disk missing sector')
    }
  })

  it('preserves user workspace on transient nimi:scope-change disconnects and only clears private cache on explicit sign-out or revocation', async () => {
    saveGuestJournalEntries(sampleJournal)
    expect(localStorage.getItem(GUEST_JOURNAL_STORAGE_KEY)).toBeTruthy()

    expect(isTransientScopeDisconnect({ retained: true, reason: 'transient-disconnect' })).toBe(true)
    expect(isTransientScopeDisconnect({ retained: false, reason: 'signed-out' })).toBe(false)
    expect(isTransientScopeDisconnect({ retained: false, reason: 'revoked' })).toBe(false)
    expect(isTransientScopeDisconnect({ retained: false, reason: 'manual-disconnect' })).toBe(false)
    expect(isTransientScopeDisconnect({})).toBe(true)

    const shell = makeMockShell({ connected: true, viewKey: 'user-1:pc-1' })
    const onScopeCleared = vi.fn()
    const onTransientDisconnect = vi.fn()
    const cancelSpy = vi.fn()
    registerActiveNimiOperation(cancelSpy)
    expect(getActiveNimiOperationCount()).toBe(1)

    const stop = startPassiveNimiShellObserver({
      resolveShell: async () => shell,
      onStateChange: vi.fn(),
      onTransientDisconnect,
      onScopeCleared,
    })

    await Promise.resolve()
    await Promise.resolve()

    // 1. Transient disconnect: aborts active AI operation ONLY, NEVER clears private cache or workspace!
    shell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: null, viewKey: 'user-1:pc-1', retained: true, reason: 'transient-disconnect' },
      }),
    )
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(getActiveNimiOperationCount()).toBe(0)
    expect(onTransientDisconnect).toHaveBeenCalledTimes(1)
    expect(onScopeCleared).not.toHaveBeenCalled()

    // 2. Explicit sign-out: aborts active operations AND clears private Nimi PC cache
    const cancelSpy2 = vi.fn()
    registerActiveNimiOperation(cancelSpy2)
    shell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: null, viewKey: null, retained: false, reason: 'signed-out' },
      }),
    )
    expect(cancelSpy2).toHaveBeenCalledTimes(1)
    expect(onScopeCleared).toHaveBeenCalledWith('signed-out')

    // 3. Explicit revocation: aborts active operations AND clears private Nimi PC cache
    const cancelSpy3 = vi.fn()
    registerActiveNimiOperation(cancelSpy3)
    shell.dispatchEvent(new CustomEvent('nimi:revoked'))
    expect(cancelSpy3).toHaveBeenCalledTimes(1)
    expect(onScopeCleared).toHaveBeenCalledWith('revoked')

    // Local browser journal must remain strictly untouched and isolated!
    expect(loadGuestJournalEntries()).toEqual(sampleJournal)
    stop()
  })

  it('mounts NimiCompanionDrawer non-intrusively without status badges, guest-import nag banners, or redundant connection-required notices', async () => {
    saveGuestJournalEntries(sampleJournal)
    const requireSpy = vi.fn(async () => makeBlockedResult('disconnected', 'companion'))
    setRequireRuntimeOverride(requireSpy)

    const docKeydownSpy = vi.fn()
    document.addEventListener('keydown', docKeydownSpy)

    const fakeShell = makeMockShell({ connected: false })
    const shellHost = document.createElement('nimi-shell')
    Object.assign(shellHost, fakeShell)
    document.body.appendChild(shellHost)

    const root = document.createElement('div')
    root.id = 'nimi-companion-root'
    document.body.appendChild(root)

    const drawer = mountNimiCompanion()
    expect(drawer).not.toBeNull()

    // Passive startup: never calls requireNimiRuntime or openCenter; zero status badges or nag banners
    expect(requireSpy).not.toHaveBeenCalled()
    expect(fakeShell.openCenter).not.toHaveBeenCalled()
    const toggleBtn = root.querySelector<HTMLButtonElement>('.nimi-companion-toggle')
    expect(toggleBtn).not.toBeNull()
    expect(root.querySelector('#nimi-companion-drawer')).toBeNull()
    expect(root.textContent).not.toMatch(/Connected to Nimi|Guest Preview Mode|Not connected to Nimi/i)

    // Open drawer -> Guide tab shows <nimi-model-pill slot-id="companion"> and no import banner
    toggleBtn!.click()
    await Promise.resolve()

    const aside = root.querySelector('#nimi-companion-drawer')
    expect(aside).not.toBeNull()
    expect(root.querySelector('.nimi-import-banner')).toBeNull()
    expect(root.querySelector('nimi-model-pill[slot-id="companion"]')).not.toBeNull()

    // Triggering an on-demand AI action while disconnected returns silently on connection-required (no redundant notice/error)
    const sampleBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Load sample excerpt'),
    )
    sampleBtn?.click()
    await Promise.resolve()

    const hintBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Spoiler-Free Hint'),
    )
    expect(hintBtn).toBeDefined()
    hintBtn!.click()
    await Promise.resolve()
    await Promise.resolve()

    expect(requireSpy).toHaveBeenCalledWith(expect.objectContaining({ action: 'ai', slotId: 'companion' }))
    expect(root.querySelector('.nimi-notice')).toBeNull()
    expect(root.querySelector('.nimi-error')).toBeNull()

    // Typing inside the Companion command input must NOT bubble to document (GlkOte safety)
    const cmdInput = root.querySelector<HTMLInputElement>('input[type="text"]')
    expect(cmdInput).not.toBeNull()
    cmdInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true }))
    expect(docKeydownSpy).not.toHaveBeenCalled()

    // Switch to Scene & Voice tab -> shows art and voice <nimi-model-pill> elements
    const tabs = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    const mediaTab = tabs.find((btn) => btn.textContent?.includes('Scene'))
    expect(mediaTab).toBeDefined()
    mediaTab!.click()
    await Promise.resolve()
    expect(root.querySelector('nimi-model-pill[slot-id="art"]')).not.toBeNull()
    expect(root.querySelector('nimi-model-pill[slot-id="voice"]')).not.toBeNull()

    // Switch to Journal & Sync tab -> shows journal notes without Guest Preview Mode / Connected to Nimi chrome
    const journalTab = tabs.find((btn) => btn.textContent?.includes('Journal'))
    expect(journalTab).toBeDefined()
    journalTab!.click()
    await Promise.resolve()

    expect(aside!.textContent).not.toMatch(/Connected to Nimi|Connected workspace|Guest Preview mode|Guest Notes/i)
    expect(aside!.textContent).toContain('Brass lantern on oak table.')

    // Transient disconnect on <nimi-shell> must NOT wipe the visible journal notes
    shellHost.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: null, viewKey: 'user-1:pc-1', retained: true, reason: 'transient-disconnect' },
      }),
    )
    await Promise.resolve()
    expect(aside!.textContent).toContain('Brass lantern on oak table.')

    // Clicking Save to Nimi PC while disconnected returns silently on connection-required
    const saveBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Save to Nimi PC'),
    )
    expect(saveBtn).toBeDefined()
    saveBtn!.click()
    await Promise.resolve()
    await Promise.resolve()
    expect(root.querySelector('.nimi-notice')).toBeNull()
    expect(root.querySelector('.nimi-error')).toBeNull()

    unmountNimiCompanion()
    document.removeEventListener('keydown', docKeydownSpy)
  })

  it('retains restored Nimi PC journal across transient disconnect and clears private cache only on explicit sign-out', async () => {
    saveGuestJournalEntries(sampleJournal)
    const privateEntry: AdventureJournalEntry = {
      id: 'cloud-1',
      storyKey: 'lantern-keep',
      storyTitle: 'Lantern Keep',
      location: 'Cellar Vault',
      exits: 'South: Stairs',
      notes: 'Private Nimi PC note.',
      createdAt: '2026-12-18T01:00:00.000Z',
      updatedAt: '2026-12-18T01:00:00.000Z',
    }
    const { storage } = createInMemoryRuntimeStorage()
    setRequireRuntimeOverride(async () => ({
      ok: true,
      scope: {
        viewKey: 'user-1:pc-1',
        signal: new AbortController().signal,
        client: { storage },
      } as unknown as NimiAppScope,
    }))
    await saveBundleToNimiPc({ journalEntries: [privateEntry], savedFiles: [] })

    const fakeShell = makeMockShell({ connected: true, viewKey: 'user-1:pc-1' })
    const shellHost = document.createElement('nimi-shell')
    Object.assign(shellHost, fakeShell)
    document.body.appendChild(shellHost)

    const root = document.createElement('div')
    root.id = 'nimi-companion-root'
    document.body.appendChild(root)

    mountNimiCompanion()
    await Promise.resolve()
    await Promise.resolve()

    // Open drawer -> no forced guest-import banner even when connected with local notes!
    root.querySelector<HTMLButtonElement>('.nimi-companion-toggle')!.click()
    await Promise.resolve()
    expect(root.querySelector('.nimi-import-banner')).toBeNull()

    // Switch to Journal & Sync and explicitly restore from Nimi PC
    const journalTab = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((btn) =>
      btn.textContent?.includes('Journal'),
    )
    journalTab!.click()
    await Promise.resolve()

    const restoreBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Restore from Nimi PC'),
    )
    restoreBtn!.click()
    await new Promise((resolve) => setTimeout(resolve, 10))

    const aside = root.querySelector('#nimi-companion-drawer')!
    expect(aside.textContent).toContain('Private Nimi PC note.')

    // Transient disconnect: private restored journal & sync metadata MUST remain intact!
    shellHost.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: null, viewKey: 'user-1:pc-1', retained: true, reason: 'transient-disconnect' },
      }),
    )
    await Promise.resolve()
    expect(aside.textContent).toContain('Private Nimi PC note.')
    expect(aside.textContent).toContain('Confirmed on Nimi PC:')

    // Explicit sign-out: clears private Nimi PC cache and restores local journal view without wiping localStorage!
    shellHost.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: null, viewKey: null, retained: false, reason: 'signed-out' },
      }),
    )
    await Promise.resolve()
    expect(aside.textContent).not.toContain('Private Nimi PC note.')
    expect(aside.textContent).not.toContain('Confirmed on Nimi PC:')
    expect(aside.textContent).toContain('Brass lantern on oak table.')
    expect(loadGuestJournalEntries()).toEqual(sampleJournal)

    unmountNimiCompanion()
  })
})

describe('0.27 shell viewKey precedence, revocation sign-out reset, and cross-account cleanup', () => {
  it('prefers stable view.viewKey over per-connection scope.viewKey across Hosted Web reconnects', async () => {
    const target = new EventTarget()
    const scope1 = {
      viewKey: 'acct-1:conn-1',
      signal: new AbortController().signal,
      client: {},
    } as unknown as NimiAppScope
    const scope2 = {
      viewKey: 'acct-1:conn-2',
      signal: new AbortController().signal,
      client: {},
    } as unknown as NimiAppScope

    const shell = Object.assign(target, {
      ready: true,
      scope: scope1,
      snapshot: {
        webView: null,
        pendingRevocation: false,
        identity: {
          status: 'signed-in',
          viewKey: 'acct-1:identity',
          user: { displayName: 'Ada' },
        },
        runtime: {
          status: 'connected',
          scope: scope1,
          displayName: 'Home PC',
        },
        revoked: false,
        view: {
          viewKey: 'acct-1:stable-view',
          scope: scope1,
        },
      },
      getSlotState: vi.fn(() => null),
      openCenter: vi.fn(),
    }) as unknown as NimiShellElement & EventTarget

    expect(resolveShellViewKey(shell)).toBe('acct-1:stable-view')
    expect(readPassiveShellState(shell).viewKey).toBe('acct-1:stable-view')
    expect(readPassiveShellState(shell).connected).toBe(true)

    const onScopeCleared = vi.fn()
    const onTransientDisconnect = vi.fn()
    const onAccountConnected = vi.fn()
    const stop = startPassiveNimiShellObserver({
      resolveShell: async () => shell,
      onStateChange: vi.fn(),
      onScopeCleared,
      onTransientDisconnect,
      onAccountConnected,
    })

    await Promise.resolve()
    await Promise.resolve()
    expect(onAccountConnected).toHaveBeenCalledWith('acct-1:stable-view')

    // Transient disconnect retains stable view.viewKey
    ;(shell as unknown as { scope: NimiAppScope | null }).scope = null
    shell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: null, viewKey: 'acct-1:stable-view', retained: true, reason: 'transient-disconnect' },
      }),
    )
    expect(onTransientDisconnect).toHaveBeenCalledTimes(1)
    expect(onScopeCleared).not.toHaveBeenCalled()

    // Reconnect with a brand-new per-connection scope.viewKey while view.viewKey is unchanged
    ;(shell as unknown as { scope: NimiAppScope | null }).scope = scope2
    ;(shell as unknown as { snapshot: { view: { viewKey: string; scope: NimiAppScope } } }).snapshot.view = {
      viewKey: 'acct-1:stable-view',
      scope: scope2,
    }
    shell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: scope2, retained: false, reason: 'connected' },
      }),
    )

    // Must NOT treat same-account Web reconnect as an account switch!
    expect(onScopeCleared).not.toHaveBeenCalled()
    expect(onAccountConnected).toHaveBeenLastCalledWith('acct-1:stable-view')
    stop()
  })

  it('clears revocation state on explicit signed-out and cleans up private caches on cross-account viewKey switch', async () => {
    expect(isTransientScopeDisconnect({ retained: false, reason: 'transient-disconnect' })).toBe(false)
    expect(isTransientScopeDisconnect({ retained: false, reason: 'session-changed' })).toBe(false)

    const shell = makeMockShell({ connected: true, viewKey: 'acct-A:view' })
    const onScopeCleared = vi.fn()
    const onAccountConnected = vi.fn()

    const stop = startPassiveNimiShellObserver({
      resolveShell: async () => shell,
      onStateChange: vi.fn(),
      onScopeCleared,
      onAccountConnected,
    })

    await Promise.resolve()
    await Promise.resolve()
    expect(onAccountConnected).toHaveBeenCalledWith('acct-A:view')

    // 1. Cross-account switch from acct-A -> acct-B clears acct-A private state first
    const cancelOp = vi.fn()
    registerActiveNimiOperation(cancelOp)
    const scopeB = {
      viewKey: 'acct-B:conn-1',
      signal: new AbortController().signal,
      client: {},
    } as unknown as NimiAppScope
    shell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: scopeB, viewKey: 'acct-B:view', retained: false, reason: 'connected' },
      }),
    )
    expect(cancelOp).toHaveBeenCalledTimes(1)
    expect(onScopeCleared).toHaveBeenCalledWith('account-switched')
    expect(onAccountConnected).toHaveBeenLastCalledWith('acct-B:view')

    // 2. Revocation marks session revoked & clears caches; explicit signed-out clears revocation cleanly
    shell.dispatchEvent(new CustomEvent('nimi:revoked'))
    expect(onScopeCleared).toHaveBeenCalledWith('revoked')

    ;(shell as unknown as { scope: NimiAppScope | null }).scope = null
    ;(shell as unknown as { snapshot: Record<string, unknown> }).snapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      revoked: false,
      view: null,
    }
    shell.dispatchEvent(
      new CustomEvent('nimi:state-change', {
        detail: { snapshot: shell.snapshot },
      }),
    )
    expect(onScopeCleared).toHaveBeenLastCalledWith('signed-out')

    // revoked=true always reports connected=false in readPassiveShellState
    const pendingRevokedShell = makeMockShell({ connected: true, viewKey: 'acct-B:view' })
    ;(pendingRevokedShell as unknown as { snapshot: { revoked: boolean } }).snapshot.revoked = true
    expect(readPassiveShellState(pendingRevokedShell).connected).toBe(false)

    stop()
  })

  it('keeps Desktop (scope-backed view) connect and transient disconnect consistent on same-tick nimi:state-change with identity-1 (zero false account-switched)', async () => {
    const scope1 = {
      viewKey: 'connection-1',
      signal: new AbortController().signal,
      client: {},
    } as unknown as NimiAppScope
    const identitySignal = new AbortController().signal

    const makeSnapshot = (
      runtime: NimiAppSessionSnapshot['runtime'],
    ): NimiAppSessionSnapshot => ({
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        viewKey: 'identity-1',
        user: { displayName: 'Ada' },
        signal: identitySignal,
      },
      runtime,
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    })

    const target = new EventTarget()
    const shell = Object.assign(target, {
      ready: true,
      scope: scope1 as NimiAppScope | null,
      snapshot: makeSnapshot({
        status: 'connected',
        scope: scope1,
        displayName: 'Desktop PC',
      }),
      getSlotState: vi.fn(() => null),
      openCenter: vi.fn(),
    }) as unknown as NimiShellElement & EventTarget & {
      scope: NimiAppScope | null
      snapshot: NimiAppSessionSnapshot
    }

    expect(resolveShellViewKey(shell)).toBe('connection-1')

    const onScopeCleared = vi.fn()
    const onTransientDisconnect = vi.fn()
    const onAccountConnected = vi.fn()
    const stop = startPassiveNimiShellObserver({
      resolveShell: async () => shell,
      onStateChange: vi.fn(),
      onScopeCleared,
      onTransientDisconnect,
      onAccountConnected,
    })

    await Promise.resolve()
    await Promise.resolve()
    expect(onAccountConnected).toHaveBeenCalledWith('connection-1')
    expect(onScopeCleared).not.toHaveBeenCalled()

    // Same-tick state-change after connect stays consistent on Desktop
    shell.dispatchEvent(
      new CustomEvent('nimi:state-change', {
        detail: { snapshot: shell.snapshot },
      }),
    )
    expect(onScopeCleared).not.toHaveBeenCalled()

    // Desktop transient disconnect: scope=null, view=null, identity still signed-in (`identity-1`)
    const cancelOp = vi.fn()
    registerActiveNimiOperation(cancelOp)
    shell.scope = null
    shell.snapshot = makeSnapshot({
      status: 'disconnected',
      displayName: 'Desktop PC',
    })
    expect(resolveShellViewKey(shell)).toBeNull()
    expect(resolveShellViewKey(shell, { snapshot: shell.snapshot })).toBeNull()

    shell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: null, viewKey: null, retained: true, reason: 'transient-disconnect' },
      }),
    )
    shell.dispatchEvent(
      new CustomEvent('nimi:state-change', {
        detail: { snapshot: shell.snapshot },
      }),
    )

    expect(cancelOp).toHaveBeenCalledTimes(1)
    expect(onTransientDisconnect).toHaveBeenCalledTimes(1)
    expect(onScopeCleared).not.toHaveBeenCalled()
    stop()
  })

  it('never triggers false account-switched when attaching while signed-in before connect (identity-1 -> web-1-1 / connection-1)', async () => {
    const identitySignal = new AbortController().signal

    // Case 1: Hosted Web attaches signed-in before view/scope exist, then connects (`web-1-1`, `connection-1`) and reconnects (`connection-2`)
    const webShell = Object.assign(new EventTarget(), {
      ready: true,
      scope: null as NimiAppScope | null,
      snapshot: {
        webView: null,
        pendingRevocation: false,
        identity: {
          status: 'signed-in',
          viewKey: 'identity-1',
          user: { displayName: 'Ada' },
          signal: identitySignal,
        },
        runtime: { status: 'connecting', stage: 'connecting', displayName: 'Home PC' },
        busy: 'none',
        issue: null,
        revoked: false,
        view: null,
      } as NimiAppSessionSnapshot,
      getSlotState: vi.fn(() => null),
      openCenter: vi.fn(),
    }) as unknown as NimiShellElement & EventTarget & {
      scope: NimiAppScope | null
      snapshot: NimiAppSessionSnapshot
    }

    expect(resolveShellViewKey(webShell)).toBeNull()

    const webCleared = vi.fn()
    const webConnected = vi.fn()
    const stopWeb = startPassiveNimiShellObserver({
      resolveShell: async () => webShell,
      onStateChange: vi.fn(),
      onScopeCleared: webCleared,
      onAccountConnected: webConnected,
    })

    await Promise.resolve()
    await Promise.resolve()
    expect(webConnected).not.toHaveBeenCalled()
    expect(webCleared).not.toHaveBeenCalled()

    // Intermediate state-change while still connecting
    webShell.dispatchEvent(
      new CustomEvent('nimi:state-change', {
        detail: { snapshot: webShell.snapshot },
      }),
    )
    expect(webCleared).not.toHaveBeenCalled()

    const webScope1 = {
      viewKey: 'connection-1',
      signal: new AbortController().signal,
      client: {},
    } as unknown as NimiAppScope
    webShell.scope = webScope1
    webShell.snapshot = {
      ...webShell.snapshot,
      runtime: { status: 'connected', scope: webScope1, displayName: 'Home PC' },
      view: { viewKey: 'web-1-1', scope: webScope1 },
    }
    webShell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: webScope1, viewKey: 'web-1-1', retained: false, reason: 'connected' },
      }),
    )
    webShell.dispatchEvent(
      new CustomEvent('nimi:state-change', {
        detail: { snapshot: webShell.snapshot },
      }),
    )

    expect(webCleared).not.toHaveBeenCalled()
    expect(webConnected).toHaveBeenCalledWith('web-1-1')

    // Reconnect under same web-1-1 with a new connection-2 scope
    webShell.scope = null
    webShell.snapshot = {
      ...webShell.snapshot,
      runtime: { status: 'recovering', displayName: 'Home PC' },
      view: { viewKey: 'web-1-1', scope: null },
    }
    webShell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: null, viewKey: 'web-1-1', retained: true, reason: 'transient-disconnect' },
      }),
    )
    webShell.dispatchEvent(
      new CustomEvent('nimi:state-change', {
        detail: { snapshot: webShell.snapshot },
      }),
    )

    const webScope2 = {
      viewKey: 'connection-2',
      signal: new AbortController().signal,
      client: {},
    } as unknown as NimiAppScope
    webShell.scope = webScope2
    webShell.snapshot = {
      ...webShell.snapshot,
      runtime: { status: 'connected', scope: webScope2, displayName: 'Home PC' },
      view: { viewKey: 'web-1-1', scope: webScope2 },
    }
    webShell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: webScope2, viewKey: 'web-1-1', retained: false, reason: 'connected' },
      }),
    )
    webShell.dispatchEvent(
      new CustomEvent('nimi:state-change', {
        detail: { snapshot: webShell.snapshot },
      }),
    )
    expect(webCleared).not.toHaveBeenCalled()
    stopWeb()

    // Case 2: Desktop (scope-backed view) attaches signed-in before scope exists, then connects (`connection-1`)
    const desktopShell = Object.assign(new EventTarget(), {
      ready: true,
      scope: null as NimiAppScope | null,
      snapshot: {
        webView: null,
        pendingRevocation: false,
        identity: {
          status: 'signed-in',
          viewKey: 'identity-1',
          user: { displayName: 'Ada' },
          signal: identitySignal,
        },
        runtime: { status: 'disconnected' },
        busy: 'none',
        issue: null,
        revoked: false,
        view: null,
      } as NimiAppSessionSnapshot,
      getSlotState: vi.fn(() => null),
      openCenter: vi.fn(),
    }) as unknown as NimiShellElement & EventTarget & {
      scope: NimiAppScope | null
      snapshot: NimiAppSessionSnapshot
    }

    expect(resolveShellViewKey(desktopShell)).toBeNull()

    const desktopCleared = vi.fn()
    const desktopConnected = vi.fn()
    const stopDesktop = startPassiveNimiShellObserver({
      resolveShell: async () => desktopShell,
      onStateChange: vi.fn(),
      onScopeCleared: desktopCleared,
      onAccountConnected: desktopConnected,
    })

    await Promise.resolve()
    await Promise.resolve()

    const desktopScope1 = {
      viewKey: 'connection-1',
      signal: new AbortController().signal,
      client: {},
    } as unknown as NimiAppScope
    desktopShell.scope = desktopScope1
    desktopShell.snapshot = {
      ...desktopShell.snapshot,
      runtime: { status: 'connected', scope: desktopScope1, displayName: 'Desktop PC' },
      view: { viewKey: desktopScope1.viewKey, scope: desktopScope1 },
    }
    desktopShell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: desktopScope1, viewKey: 'connection-1', retained: false, reason: 'connected' },
      }),
    )
    desktopShell.dispatchEvent(
      new CustomEvent('nimi:state-change', {
        detail: { snapshot: desktopShell.snapshot },
      }),
    )

    expect(desktopCleared).not.toHaveBeenCalled()
    expect(desktopConnected).toHaveBeenCalledWith('connection-1')
    stopDesktop()
  })

  it('preserves revoked latch across same-tick revocation events and ignores non-explicit signed-out snapshots', async () => {
    const scope1 = {
      viewKey: 'connection-1',
      signal: new AbortController().signal,
      client: {},
    } as unknown as NimiAppScope
    const shell = Object.assign(new EventTarget(), {
      ready: true,
      scope: scope1 as NimiAppScope | null,
      snapshot: {
        webView: null,
        pendingRevocation: false,
        identity: {
          status: 'signed-in',
          viewKey: 'identity-1',
          user: { displayName: 'Ada' },
          signal: new AbortController().signal,
        },
        runtime: { status: 'connected', scope: scope1, displayName: 'Home PC' },
        busy: 'none',
        issue: null,
        revoked: false,
        view: { viewKey: 'web-1-1', scope: scope1 },
      } as NimiAppSessionSnapshot,
      getSlotState: vi.fn(() => null),
      openCenter: vi.fn(),
    }) as unknown as NimiShellElement & EventTarget & {
      scope: NimiAppScope | null
      snapshot: NimiAppSessionSnapshot
    }

    const onScopeCleared = vi.fn()
    const stop = startPassiveNimiShellObserver({
      resolveShell: async () => shell,
      onStateChange: vi.fn(),
      onScopeCleared,
    })

    await Promise.resolve()
    await Promise.resolve()

    // Same-tick revocation: nimi:revoked + nimi:scope-change(revoked) + nimi:state-change(signed-out, revoked: true)
    shell.scope = null
    shell.snapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: null,
      revoked: true,
      view: null,
    }
    expect(isSnapshotRevoked(shell.snapshot)).toBe(true)

    shell.dispatchEvent(new CustomEvent('nimi:revoked', { detail: { reasonCode: undefined } }))
    shell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: null, viewKey: null, retained: false, reason: 'revoked' },
      }),
    )
    shell.dispatchEvent(
      new CustomEvent('nimi:state-change', {
        detail: { snapshot: shell.snapshot },
      }),
    )

    expect(onScopeCleared.mock.calls.map(([reason]) => reason)).toEqual(['revoked'])

    // Revocation reason code snapshot and non-explicit signed-out (runtime.reason !== 'signed-out') MUST keep revoked=true
    const pausedSnapshot: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      busy: 'none',
      issue: {
        area: 'runtime',
        message: 'Source paused',
        reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED',
      },
      revoked: true,
      view: null,
    }
    expect(isSnapshotRevoked(pausedSnapshot)).toBe(true)
    shell.snapshot = pausedSnapshot
    shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot: pausedSnapshot } }))
    expect(onScopeCleared.mock.calls.map(([reason]) => reason)).toEqual(['revoked'])

    const nonExplicitSignedOut: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    }
    shell.snapshot = nonExplicitSignedOut
    shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot: nonExplicitSignedOut } }))
    expect(onScopeCleared.mock.calls.map(([reason]) => reason)).toEqual(['revoked'])

    // Verify revoked remained latched: a subsequent explicit signed-out clears revoked and fires 'signed-out' ONCE
    const explicitSignedOut: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      busy: 'sign-out',
      issue: null,
      revoked: false,
      view: null,
    }
    shell.snapshot = explicitSignedOut
    shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot: explicitSignedOut } }))
    expect(onScopeCleared.mock.calls.map(([reason]) => reason)).toEqual(['revoked', 'signed-out'])

    // Follow-up state-change (`busy: 'none'`) must NOT fire duplicate 'signed-out' because revoked is now cleared
    shell.snapshot = { ...explicitSignedOut, busy: 'none' }
    shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot: shell.snapshot } }))
    expect(onScopeCleared.mock.calls.map(([reason]) => reason)).toEqual(['revoked', 'signed-out'])

    // readPassiveShellState reports connected=false when snapshot carries a revocation issue code
    const pausedConnectedShell = makeMockShell({ connected: true, viewKey: 'web-1-1' })
    Object.assign(pausedConnectedShell.snapshot, { revoked: true })
    ;(pausedConnectedShell as unknown as { snapshot: Record<string, unknown> }).snapshot.issue = {
      area: 'runtime',
      message: 'Not admitted',
      reasonCode: 'RUNTIME_CLIENT_NOT_ADMITTED',
    }
    expect(readPassiveShellState(pausedConnectedShell).connected).toBe(false)

    stop()
  })

  it('handles nimi:state-change-only explicit signed-out after manual-disconnect AND after revoked even when previousViewKey is null', async () => {
    const makeConnectedShell = () => {
      const scope1 = {
        viewKey: 'connection-1',
        signal: new AbortController().signal,
        client: {},
      } as unknown as NimiAppScope
      const identitySignal = new AbortController().signal
      return {
        identitySignal,
        shell: Object.assign(new EventTarget(), {
          ready: true,
          scope: scope1 as NimiAppScope | null,
          snapshot: {
            webView: null,
            pendingRevocation: false,
            identity: {
              status: 'signed-in',
              viewKey: 'identity-1',
              user: { displayName: 'Ada' },
              signal: identitySignal,
            },
            runtime: { status: 'connected', scope: scope1, displayName: 'Home PC' },
            busy: 'none',
            issue: null,
            revoked: false,
            view: { viewKey: 'web-1-1', scope: scope1 },
          } as NimiAppSessionSnapshot,
          getSlotState: vi.fn(() => null),
          openCenter: vi.fn(),
        }) as unknown as NimiShellElement & EventTarget & {
          scope: NimiAppScope | null
          snapshot: NimiAppSessionSnapshot
        },
      }
    }

    // 1. manual-disconnect (clears previousViewKey to null) -> nimi:state-change-only explicit signed-out
    const manualCtx = makeConnectedShell()
    const manualCleared = vi.fn()
    const manualTransient = vi.fn()
    const stopManual = startPassiveNimiShellObserver({
      resolveShell: async () => manualCtx.shell,
      onStateChange: vi.fn(),
      onScopeCleared: manualCleared,
      onTransientDisconnect: manualTransient,
    })

    await Promise.resolve()
    await Promise.resolve()

    manualCtx.shell.scope = null
    manualCtx.shell.snapshot = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        viewKey: 'identity-1',
        user: { displayName: 'Ada' },
        signal: manualCtx.identitySignal,
      },
      runtime: { status: 'disconnected', reason: 'manual-disconnect', displayName: 'Home PC' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    }
    manualCtx.shell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: null, viewKey: null, retained: false, reason: 'manual-disconnect' },
      }),
    )
    manualCtx.shell.dispatchEvent(
      new CustomEvent('nimi:disconnected', {
        detail: { manual: true, retained: false },
      }),
    )
    manualCtx.shell.dispatchEvent(
      new CustomEvent('nimi:state-change', {
        detail: { snapshot: manualCtx.shell.snapshot },
      }),
    )
    expect(manualTransient).not.toHaveBeenCalled()
    expect(manualCleared.mock.calls.map(([reason]) => reason)).toEqual(['manual-disconnect'])

    // Now user clicks Sign Out while disconnected: scope & viewKey stay null, so ONLY nimi:state-change fires
    const cancelManualOp = vi.fn()
    registerActiveNimiOperation(cancelManualOp)
    manualCtx.shell.snapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      busy: 'sign-out',
      issue: null,
      revoked: false,
      view: null,
    }
    manualCtx.shell.dispatchEvent(
      new CustomEvent('nimi:state-change', {
        detail: { snapshot: manualCtx.shell.snapshot },
      }),
    )
    expect(cancelManualOp).toHaveBeenCalledTimes(1)
    expect(manualCleared.mock.calls.map(([reason]) => reason)).toEqual([
      'manual-disconnect',
      'signed-out',
    ])

    // Subsequent busy='none' tick does not duplicate 'signed-out'
    manualCtx.shell.snapshot = { ...manualCtx.shell.snapshot, busy: 'none' }
    manualCtx.shell.dispatchEvent(
      new CustomEvent('nimi:state-change', {
        detail: { snapshot: manualCtx.shell.snapshot },
      }),
    )
    expect(manualCleared.mock.calls.map(([reason]) => reason)).toEqual([
      'manual-disconnect',
      'signed-out',
    ])
    stopManual()

    // 2. revoked (clears previousViewKey to null) -> nimi:state-change-only explicit signed-out
    const revokedCtx = makeConnectedShell()
    const revokedCleared = vi.fn()
    const stopRevoked = startPassiveNimiShellObserver({
      resolveShell: async () => revokedCtx.shell,
      onStateChange: vi.fn(),
      onScopeCleared: revokedCleared,
    })

    await Promise.resolve()
    await Promise.resolve()

    revokedCtx.shell.scope = null
    revokedCtx.shell.snapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: {
        area: 'runtime',
        message: 'App access revoked',
        reasonCode: 'RUNTIME_CLIENT_NOT_ADMITTED',
      },
      revoked: true,
      view: null,
    }
    revokedCtx.shell.dispatchEvent(
      new CustomEvent('nimi:revoked', { detail: { reasonCode: 'RUNTIME_CLIENT_NOT_ADMITTED' } }),
    )
    revokedCtx.shell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: null, viewKey: null, retained: false, reason: 'revoked' },
      }),
    )
    revokedCtx.shell.dispatchEvent(
      new CustomEvent('nimi:state-change', {
        detail: { snapshot: revokedCtx.shell.snapshot },
      }),
    )
    expect(revokedCleared.mock.calls.map(([reason]) => reason)).toEqual(['revoked'])

    // Explicit sign-out completes via nimi:state-change only
    const cancelRevokedOp = vi.fn()
    registerActiveNimiOperation(cancelRevokedOp)
    revokedCtx.shell.snapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    }
    revokedCtx.shell.dispatchEvent(
      new CustomEvent('nimi:state-change', {
        detail: { snapshot: revokedCtx.shell.snapshot },
      }),
    )
    expect(cancelRevokedOp).toHaveBeenCalledTimes(1)
    expect(revokedCleared.mock.calls.map(([reason]) => reason)).toEqual(['revoked', 'signed-out'])

    // Follow-up state-change confirms revoked latch was cleared
    revokedCtx.shell.dispatchEvent(
      new CustomEvent('nimi:state-change', {
        detail: { snapshot: revokedCtx.shell.snapshot },
      }),
    )
    expect(revokedCleared.mock.calls.map(([reason]) => reason)).toEqual(['revoked', 'signed-out'])
    stopRevoked()
  })
})

describe('Bundled free story & guest save/restore round-trip without login wall', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
  const bundledStoryPath = path.join(repoRoot, 'src', 'upstream', 'asyncglk', 'tests', 'advent.z5')

  it('loads the bundled Colossal Cave Adventure (.z5) story in guest mode without calling requireNimiRuntime', async () => {
    const requireSpy = vi.fn()
    setRequireRuntimeOverride(requireSpy)

    const realBytes = new Uint8Array(readFileSync(bundledStoryPath))
    // Z-Machine version 5 header check
    expect(realBytes[0]).toBe(5)
    expect(realBytes.byteLength).toBeGreaterThan(100_000)

    const loadedFiles: File[] = []
    const fakeParchment = {
      story: { title: '' as string | undefined },
      async load_uploaded_file(file: File) {
        expect(this).toBe(fakeParchment)
        loadedFiles.push(file)
        this.story = { title: file.name }
      },
    }
    ;(window as unknown as { parchment?: typeof fakeParchment }).parchment = fakeParchment

    const fetchStub = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => realBytes.buffer.slice(realBytes.byteOffset, realBytes.byteOffset + realBytes.byteLength),
    })) as unknown as typeof fetch

    await loadBundledStory(BUNDLED_ADVENTURE_STORY, { fetchImpl: fetchStub })

    expect(requireSpy).not.toHaveBeenCalled()
    expect(loadedFiles).toHaveLength(1)
    expect(loadedFiles[0].name).toBe('advent.z5')
    expect(loadedFiles[0].size).toBe(realBytes.byteLength)
    expect(fakeParchment.story?.title).toBe('Colossal Cave Adventure')

    // Landing button wires up cleanly without login wall
    document.body.innerHTML = `
      <div id="bundled-story-section">
        <button id="play-bundled-story-button" type="button">Play Colossal Cave Adventure</button>
        <p id="play-bundled-story-error"></p>
      </div>
    `
    attachBundledStoryButton()
    expect(document.querySelector<HTMLButtonElement>('#play-bundled-story-button')?.dataset.bound).toBe('1')
    delete (window as unknown as { parchment?: typeof fakeParchment }).parchment
  })

  it('saves and restores story progress via ProviderBasedBrowserDialog in localStorage cleanly in guest mode', async () => {
    const requireSpy = vi.fn()
    setRequireRuntimeOverride(requireSpy)

    const storyBytes = new Uint8Array(readFileSync(bundledStoryPath))
    const dialog1 = new ProviderBasedBrowserDialog()
    await dialog1.init({} as never)
    const uploadedPath = await dialog1.upload('advent.z5', storyBytes)
    expect(uploadedPath).toBe('/upload/advent.z5')
    expect(dialog1.get_dirs().working).toBe('/usr/advent')

    const saveBytes = new Uint8Array([0x46, 0x4f, 0x52, 0x4d, 0x00, 0x00, 0x00, 0x10, 0x49, 0x46, 0x5a, 0x53])
    const savePath = '/usr/advent/lantern-checkpoint.glksave'
    await dialog1.write({ [savePath]: saveBytes })
    expect(await dialog1.exists(savePath)).toBe(true)

    // Collect local saves and simulate a fresh browser session reload reading them back
    const collected = collectLocalParchmentSaves()
    expect(collected).toHaveLength(1)
    expect(collected[0].path).toBe(savePath)

    const dialog2 = new ProviderBasedBrowserDialog()
    await dialog2.init({} as never)
    const restored = await dialog2.read(savePath)
    expect(restored).not.toBeNull()
    expect(Array.from(restored!)).toEqual(Array.from(saveBytes))
    expect(requireSpy).not.toHaveBeenCalled()
  })
})

describe('Canceling AI voice reading or AI generation preserves story turn and save state', () => {
  it('never dispatches story input, advances turn, or mutates local saves when canceling AI text, art, or voice', async () => {
    // Seed active guest save state in localStorage
    applyParchmentSavesToLocalStorage([
      {
        path: '/usr/advent/checkpoint.glksave',
        encodedData: 'GUEST_CHECKPOINT_SAVE_PAYLOAD',
        atime: 1000,
        mtime: 2000,
        approxBytes: 29,
      },
    ])
    const savedBefore = localStorage.getItem('/usr/advent/checkpoint.glksave')
    const metadataBefore = localStorage.getItem('dialog_metadata')

    // Mount live story transcript + active player command prompt with unsent draft
    document.body.innerHTML = `
      <div id="windowport">
        <div class="WindowFrame GridWindow">
          <div class="GridLine">At End Of Road   Score: 0   Moves: 1</div>
        </div>
        <div class="WindowFrame BufferWindow">
          <div class="BufferWindowInner">
            <div class="BufferLine">ADVENTURE</div>
            <div class="BufferLine">&gt; east</div>
            <div class="BufferLine">You are inside a building, a well house for a large spring.</div>
            <div class="BufferLine">&gt;<textarea class="Input LineInput">get lamp</textarea></div>
          </div>
        </div>
      </div>
    `
    const lineInput = document.querySelector<HTMLTextAreaElement>('textarea.Input.LineInput')!
    const keypressSpy = vi.fn()
    const keydownSpy = vi.fn()
    lineInput.addEventListener('keypress', keypressSpy)
    lineInput.addEventListener('keydown', keydownSpy)

    const snapshotBefore = readTranscriptSnapshot()

    // 1. Cancel AI Story Companion stream mid-flight
    const companionAbort = new AbortController()
    setRequireRuntimeOverride(async () => ({
      ok: true,
      scope: {
        viewKey: 'acct-1',
        signal: new AbortController().signal,
        client: {
          ai: {
            text: {
              streamTurn: async () => ({
                cancel: vi.fn(async () => undefined),
                async *[Symbol.asyncIterator]() {
                  yield { type: 'delta', sequence: '1', traceId: 't-cancel', itemIndex: 0, text: 'Consider checking the lamp.' } as NimiLocalAppTextTurnEvent
                  companionAbort.abort()
                  yield { type: 'delta', sequence: '2', traceId: 't-cancel', itemIndex: 0, text: '\n- CMD: take lamp' } as NimiLocalAppTextTurnEvent
                },
              }),
            },
          },
        },
      } as unknown as NimiAppScope,
    }))
    const textOutcome = await runCompanionStream({
      mode: 'hint',
      snapshot: snapshotBefore,
      signal: companionAbort.signal,
    })
    expect(textOutcome.status).toBe('cancelled')

    // 2. Cancel Scene Illustrator job mid-flight
    const artAbort = new AbortController()
    const cancelArtJobSpy = vi.fn(async () => ({ job: {} }))
    setRequireRuntimeOverride(async () => ({
      ok: true,
      scope: {
        viewKey: 'acct-1',
        signal: new AbortController().signal,
        client: {
          ai: {
            scenarioJobs: {
              submit: async () => ({
                job: {
                  jobId: 'job-art-cancel',
                  scenarioType: 'image-generate',
                  status: 'running',
                  progressPercent: 25,
                  progressCurrentStep: 1,
                  progressTotalSteps: 4,
                  reasonCode: '',
                  reasonDetail: '',
                  artifacts: [],
                  traceId: 'trace-art-cancel',
                  createdAt: null,
                  updatedAt: null,
                } as NimiLocalAppScenarioJob,
              }),
              subscribe: async () => ({
                cancel: vi.fn(async () => undefined),
                async *[Symbol.asyncIterator]() {
                  artAbort.abort()
                  yield {
                    eventType: 'running',
                    sequence: '1',
                    traceId: 'trace-art-cancel',
                    timestamp: null,
                    job: { jobId: 'job-art-cancel', status: 'running' },
                  } as unknown as NimiLocalAppScenarioJobEvent
                },
              }),
              cancel: cancelArtJobSpy,
              get: vi.fn(),
            },
            artifacts: { read: vi.fn() },
          },
        },
      } as unknown as NimiAppScope,
    }))
    const artOutcome = await generateSceneIllustration({
      prompt: 'Well house by a spring',
      signal: artAbort.signal,
    })
    expect(artOutcome.status).toBe('cancelled')

    // 3. Cancel Narrator Voice mid-playback AND on connection-required
    const voiceAbort = new AbortController()
    const fakeMp3 = new Uint8Array([73, 68, 51, 3, 0, 0, 0])
    setRequireRuntimeOverride(async () => ({
      ok: true,
      scope: {
        viewKey: 'acct-1',
        signal: new AbortController().signal,
        client: {
          ai: {
            scenarioJobs: {
              submit: async () => ({
                job: {
                  jobId: 'job-voice-cancel',
                  scenarioType: 'speech-synthesize',
                  status: 'completed',
                  progressPercent: 100,
                  progressCurrentStep: 1,
                  progressTotalSteps: 1,
                  reasonCode: '',
                  reasonDetail: '',
                  artifacts: [
                    {
                      artifactId: 'aud-cancel',
                      mimeType: 'audio/mpeg',
                      bytes: fakeMp3,
                      sizeBytes: fakeMp3.byteLength,
                      sha256: 'abc',
                      durationMs: 1000,
                      width: 0,
                      height: 0,
                      sampleRateHz: 24000,
                      channels: 1,
                    },
                  ],
                  traceId: 'trace-voice-cancel',
                  createdAt: null,
                  updatedAt: null,
                } as NimiLocalAppScenarioJob,
              }),
              subscribe: vi.fn(),
              cancel: vi.fn(),
              get: vi.fn(),
            },
            artifacts: { read: vi.fn() },
          },
        },
      } as unknown as NimiAppScope,
    }))
    const voiceOutcome = await synthesizeAndPlayNarration({
      text: snapshotBefore.latestPassage,
      signal: voiceAbort.signal,
      playAudio: async (_bytes, _mime, signal) => {
        voiceAbort.abort()
        expect(signal?.aborted).toBe(true)
      },
    })
    expect(voiceOutcome.status).toBe('cancelled')

    // Also verify connection-required cancel (user dismisses Nimi Center)
    setRequireRuntimeOverride(async () => makeBlockedResult('disconnected', 'voice'))
    const blockedVoice = await synthesizeAndPlayNarration({
      text: snapshotBefore.latestPassage,
    })
    expect(blockedVoice.status).toBe('connection-required')

    // Assert story turn, draft command, and local save files are 100% untouched!
    expect(keypressSpy).not.toHaveBeenCalled()
    expect(keydownSpy).not.toHaveBeenCalled()
    expect(lineInput.value).toBe('get lamp')
    const snapshotAfter = readTranscriptSnapshot()
    expect(snapshotAfter).toEqual(snapshotBefore)
    expect(localStorage.getItem('/usr/advent/checkpoint.glksave')).toBe(savedBefore)
    expect(localStorage.getItem('dialog_metadata')).toBe(metadataBefore)
  })
})
