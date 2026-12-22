import type { NimiRequireRuntimeBlockedResult } from '@nimiplatform/app-shell'
import type {
  NimiLocalAppTextMessage,
  NimiLocalAppTextTurnEvent,
  NimiLocalAppTextTurnInput,
} from '@nimiplatform/sdk/app'
import {
  guardNimiRuntime,
  isNimiConnectionRequiredResult,
  registerActiveNimiOperation,
} from './runtime.js'
import {
  COMPANION_SLOT_ID,
  type HintLevel,
  type NimiCompanionMode,
  type TranscriptSnapshot,
} from './types.js'

export type CompanionStreamOutcome =
  | { readonly status: 'completed'; readonly text: string }
  | { readonly status: 'cancelled'; readonly partialText: string }
  | { readonly status: 'connection-required'; readonly blocked: NimiRequireRuntimeBlockedResult }
  | { readonly status: 'failed'; readonly message: string; readonly code?: string; readonly partialText: string }

export interface RunCompanionStreamInput {
  readonly mode: NimiCompanionMode
  readonly snapshot: TranscriptSnapshot
  readonly hintLevel?: HintLevel
  readonly userInput?: string
  readonly signal?: AbortSignal
  readonly onDelta?: (delta: string, accumulated: string) => void
}

function formatTranscriptContext(snapshot: TranscriptSnapshot): string {
  const parts: string[] = [`Story: ${snapshot.storyTitle}`]
  if (snapshot.statusBar) {
    parts.push(`Status bar:\n${snapshot.statusBar}`)
  }
  if (snapshot.recentText) {
    parts.push(`Recent visible transcript:\n---\n${snapshot.recentText}\n---`)
  }
  if (snapshot.latestPassage && snapshot.latestPassage !== snapshot.recentText) {
    parts.push(`Latest passage:\n---\n${snapshot.latestPassage}\n---`)
  }
  return parts.join('\n\n')
}

export function buildCompanionMessages(input: {
  readonly mode: NimiCompanionMode
  readonly snapshot: TranscriptSnapshot
  readonly hintLevel?: HintLevel
  readonly userInput?: string
}): NimiLocalAppTextMessage[] {
  const context = formatTranscriptContext(input.snapshot)
  const userText = (input.userInput ?? '').trim()

  const baseRules = [
    'You are the Nimi Story Companion for Parchment, an Interactive Fiction (Z-Machine, Glulx, TADS, Hugo, ADRIFT) player.',
    'STRICT GROUNDING & SPOILER SAFETY: Base every answer strictly on the visible story transcript provided below. Never reveal later puzzles, hidden endings, or walkthrough spoilers beyond what the player has already seen.',
    'Whenever you suggest a runnable classic Interactive Fiction parser command, place each command on its own bullet line formatted strictly as `- CMD: <parser command>` (for example: `- CMD: examine table`) so the player can copy, fill, or send it directly to Parchment.',
    'Keep formatting crisp, readable, and concise.',
  ].join('\n')

  let instruction: string
  switch (input.mode) {
    case 'hint': {
      const level = input.hintLevel ?? 'gentle'
      const depth =
        level === 'gentle'
          ? 'Give a Level 1 Gentle Nudge: point out overlooked details, exits, or objects already mentioned in the visible text without telling the exact solution.'
          : level === 'clue'
            ? 'Give a Level 2 Clear Clue: suggest 1-2 specific lines of investigation or interactions grounded in the visible scene, without spoiling future areas.'
            : 'Give a Level 3 Step-by-Step Next Actions: list 2-3 concrete next parser commands (`- CMD: ...`) based strictly on the visible scene and objects.'
      instruction = [
        depth,
        userText ? `Player focus / question: ${userText}` : '',
        'Reply in the same language as the player question (or concise English with brief Chinese keywords if no question was typed).',
      ]
        .filter(Boolean)
        .join('\n')
      break
    }
    case 'translate': {
      instruction = [
        'Translate the latest visible Interactive Fiction passage into natural, atmospheric Chinese (or English if the passage is already Chinese).',
        'Then add a brief **IF Glossary & Key Objects** section highlighting 3-6 literary/archaic words or interactive nouns/exits the player may want to examine, with 1-3 optional `- CMD: ...` suggestions.',
      ].join('\n')
      break
    }
    case 'command': {
      const intent = userText || 'Examine the most interesting objects and exits in this room.'
      instruction = [
        `The player wants to express this action in natural language: "${intent}"`,
        'Explain briefly how classic parser Interactive Fiction expects this intent to be phrased (verb + noun / preposition), and provide 2-4 exact runnable parser commands using `- CMD: <command>` lines grounded in the visible room/objects.',
        'Reply in the same language as the player input (Chinese if the player typed Chinese, English otherwise), while keeping the `- CMD: ...` commands in the story language (usually concise English parser syntax).',
      ].join('\n')
      break
    }
    case 'recap': {
      instruction = [
        'Create a structured **Adventure Journal & Map Recap** grounded strictly in the visible transcript:',
        '### Current Location',
        'Name and brief 1-sentence summary.',
        '### Known Exits & Map Connections',
        'Bullet list of observed directions and connected rooms.',
        '### Key Objects, NPCs & Clues',
        'Items mentioned, carried, or unresolved mysteries.',
        '### Suggested Next Actions',
        '2-3 spoiler-free `- CMD: ...` commands.',
      ].join('\n')
      break
    }
    case 'ask':
    default: {
      instruction = [
        `Player question: ${userText || 'Summarize what matters most in the current scene.'}`,
        'Answer concisely, stay strictly spoiler-free, and include `- CMD: ...` lines whenever parser commands help.',
      ].join('\n')
      break
    }
  }

  return [
    { role: 'system', text: baseRules },
    { role: 'user', text: `${context}\n\nTask:\n${instruction}` },
  ]
}

/**
 * Extracts runnable Interactive Fiction parser commands from Companion output
 * (`- CMD: examine table` or `CMD: take lantern`) for one-click Copy / Fill / Send.
 */
export function extractSuggestedCommands(markdown: string): string[] {
  const results: string[] = []
  const seen = new Set<string>()
  const lines = markdown.split(/\r?\n/)

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    const match =
      trimmed.match(/^(?:[-*•]|\d+\.)?\s*(?:\*\*|`)?CMD:\s*`?([^`]+?)`?(?:\*\*)?$/i) ??
      trimmed.match(/^`CMD:\s*([^`]+)`$/i)
    if (!match) {
      continue
    }
    const cmd = match[1]
      .replace(/^>\s*/, '')
      .replace(/[*_`]+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!cmd || cmd.length > 80) {
      continue
    }
    const key = cmd.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      results.push(cmd)
    }
  }

  return results.slice(0, 6)
}

function featureLabelForMode(mode: NimiCompanionMode): string {
  switch (mode) {
    case 'hint':
      return 'Spoiler-Free Hint'
    case 'translate':
      return 'Translate & Glossary'
    case 'command':
      return 'Parser Command Helper'
    case 'recap':
      return 'Adventure Journal Recap'
    case 'ask':
      return 'AI Story Companion'
  }
}

export async function runCompanionStream(input: RunCompanionStreamInput): Promise<CompanionStreamOutcome> {
  if (!input.snapshot.recentText.trim()) {
    return {
      status: 'failed',
      message: 'No story transcript detected yet. Load a storyfile or enable the sample excerpt to try the Companion.',
      partialText: '',
    }
  }

  if (input.signal?.aborted) {
    return { status: 'cancelled', partialText: '' }
  }

  let guard
  try {
    guard = await guardNimiRuntime({
      feature: featureLabelForMode(input.mode),
      action: 'ai',
      slotId: COMPANION_SLOT_ID,
      ...(input.signal ? { signal: input.signal } : {}),
    })
  }
  catch (error) {
    if (input.signal?.aborted) {
      return { status: 'cancelled', partialText: '' }
    }
    if (isNimiConnectionRequiredResult(error)) {
      return { status: 'connection-required', blocked: error }
    }
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
      partialText: '',
    }
  }
  if (isNimiConnectionRequiredResult(guard)) {
    return { status: 'connection-required', blocked: guard }
  }

  const scope = guard.scope
  if (scope.signal.aborted || input.signal?.aborted) {
    return { status: 'cancelled', partialText: '' }
  }

  let cancelled = false
  let streamCancel: (() => Promise<void>) | null = null
  const triggerCancel = () => {
    if (cancelled) {
      return
    }
    cancelled = true
    void streamCancel?.().catch(() => undefined)
  }

  const unregister = registerActiveNimiOperation(triggerCancel)
  const onCallerAbort = () => triggerCancel()
  const onScopeAbort = () => triggerCancel()
  input.signal?.addEventListener('abort', onCallerAbort, { once: true })
  scope.signal.addEventListener('abort', onScopeAbort, { once: true })

  let accumulated = ''
  let sawTerminal = false

  try {
    const messages = buildCompanionMessages({
      mode: input.mode,
      snapshot: input.snapshot,
      hintLevel: input.hintLevel,
      userInput: input.userInput,
    })

    const turnInput: NimiLocalAppTextTurnInput = {
      selection: { slotId: COMPANION_SLOT_ID },
      messages,
      temperature: input.mode === 'command' ? 0.25 : 0.45,
      maxTokens: 1100,
    }

    const stream = await scope.client.ai.text.streamTurn(turnInput)
    streamCancel = () => stream.cancel()

    if (cancelled || scope.signal.aborted || input.signal?.aborted) {
      await stream.cancel().catch(() => undefined)
      return { status: 'cancelled', partialText: accumulated }
    }

    for await (const event of stream as AsyncIterable<NimiLocalAppTextTurnEvent>) {
      if (cancelled || scope.signal.aborted || input.signal?.aborted) {
        await stream.cancel().catch(() => undefined)
        return { status: 'cancelled', partialText: accumulated }
      }

      if (event.type === 'delta') {
        accumulated += event.text
        input.onDelta?.(event.text, accumulated)
      }
      else if (event.type === 'completed') {
        sawTerminal = true
        return { status: 'completed', text: accumulated }
      }
      else if (event.type === 'failed') {
        sawTerminal = true
        const msg = event.actionHint
          ? `${event.reasonCode}: ${event.actionHint}`
          : `Nimi AI execution failed (${event.reasonCode})`
        return {
          status: 'failed',
          code: event.reasonCode,
          message: msg,
          partialText: accumulated,
        }
      }
    }

    if (!sawTerminal) {
      if (cancelled) {
        return { status: 'cancelled', partialText: accumulated }
      }
      if (accumulated.trim().length > 0) {
        return { status: 'completed', text: accumulated }
      }
      return {
        status: 'failed',
        message: 'Nimi Runtime stream ended before completing.',
        partialText: accumulated,
      }
    }

    return { status: 'completed', text: accumulated }
  }
  catch (error) {
    if (cancelled || scope.signal.aborted || input.signal?.aborted) {
      return { status: 'cancelled', partialText: accumulated }
    }
    if (isNimiConnectionRequiredResult(error)) {
      return { status: 'connection-required', blocked: error }
    }
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
      partialText: accumulated,
    }
  }
  finally {
    unregister()
    input.signal?.removeEventListener('abort', onCallerAbort)
    scope.signal.removeEventListener('abort', onScopeAbort)
  }
}
