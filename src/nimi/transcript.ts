import type { TranscriptSnapshot } from './types.js'

const MAX_RECENT_TRANSCRIPT_CHARS = 6500
const MAX_LATEST_PASSAGE_CHARS = 1400

export const SAMPLE_IF_EXCERPT = `West of Lantern Keep
Score: 0   Moves: 1

You stand beside a weathered stone archway half-buried in autumn ivy. A tarnished brass lantern rests atop a rough-hewn oak table near the eastern wall, its wick still smelling faintly of pine oil. To the north, a heavy iron-studded door stands slightly ajar; warm drafts drift from the cellar stairs beyond.

On the oak table you can see a tarnished brass lantern and a folded vellum note sealed with crimson wax.

>`

interface ParchmentWindowLike {
  parchment?: {
    story?: {
      title?: string
      path?: string
      url?: string
    }
  }
  $?: (el: HTMLElement) => {
    val: (v: string) => unknown
    trigger: (ev: unknown) => unknown
  } & {
    Event?: unknown
  }
  jQuery?: {
    Event: new (type: string, props?: Record<string, unknown>) => unknown
  }
}

export function slugifyStoryKey(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/\.[^/.]+$/, '')
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return cleaned || 'untitled-story'
}

function readCleanLineText(lineEl: Element): string {
  const clone = lineEl.cloneNode(true) as Element
  clone.querySelectorAll('textarea.Input, input.Input, .InvisibleCursor').forEach((node) => node.remove())
  return (clone.textContent ?? '').replace(/\u00a0/g, ' ').trimEnd()
}

export function extractLatestPassageFromLines(lines: readonly string[]): string {
  const trimmedLines = lines.map((line) => line.trimEnd())
  while (trimmedLines.length > 0 && trimmedLines[trimmedLines.length - 1].trim() === '') {
    trimmedLines.pop()
  }
  // Drop trailing bare prompt like ">"
  while (trimmedLines.length > 0 && /^>\s*$/.test(trimmedLines[trimmedLines.length - 1].trim())) {
    trimmedLines.pop()
  }
  if (trimmedLines.length === 0) {
    return ''
  }

  // Find the last command line (e.g. "> look" or "> examine table") so we capture the response passage.
  let startIndex = 0
  for (let i = trimmedLines.length - 1; i >= 0; i--) {
    if (/^>\s*\S/.test(trimmedLines[i].trim())) {
      startIndex = i + 1
      break
    }
  }

  const candidate = trimmedLines.slice(startIndex).join('\n').trim()
  const passage = candidate || trimmedLines.slice(-12).join('\n').trim()
  if (passage.length <= MAX_LATEST_PASSAGE_CHARS) {
    return passage
  }
  return passage.slice(passage.length - MAX_LATEST_PASSAGE_CHARS).trim()
}

export function readTranscriptSnapshot(options: {
  readonly root?: Document | HTMLElement
  readonly customPassage?: string
} = {}): TranscriptSnapshot {
  const doc = options.root && 'querySelectorAll' in options.root ? options.root : document
  const windowport = doc.querySelector('#windowport')

  const gridLines: string[] = []
  const bufferLines: string[] = []
  let hasLineInput = false

  if (windowport) {
    windowport.querySelectorAll('.GridWindow .GridLine').forEach((el) => {
      const text = (el.textContent ?? '').replace(/\u00a0/g, ' ').trim()
      if (text) {
        gridLines.push(text)
      }
    })

    windowport.querySelectorAll('.BufferWindow .BufferLine').forEach((el) => {
      const text = readCleanLineText(el)
      bufferLines.push(text)
    })

    hasLineInput = windowport.querySelector('textarea.Input.LineInput:not(:disabled)') !== null
  }

  const nonEmptyBufferLines = bufferLines.filter((line) => line.trim().length > 0)
  const hasLiveStory = nonEmptyBufferLines.length > 0 || gridLines.length > 0

  const win = typeof window !== 'undefined' ? (window as unknown as ParchmentWindowLike) : undefined
  const storyMeta = win?.parchment?.story
  const inferredTitle =
    storyMeta?.title?.trim() ||
    (gridLines[0] ? gridLines[0].split(/\s{2,}/)[0]?.trim() : '') ||
    (typeof document !== 'undefined' && document.title && document.title !== 'Parchment' ? document.title.trim() : '') ||
    'Parchment Story'

  const storyKeySource = storyMeta?.path || storyMeta?.url || inferredTitle

  if (hasLiveStory) {
    const joinedBuffer = bufferLines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
    const recentText =
      joinedBuffer.length > MAX_RECENT_TRANSCRIPT_CHARS
        ? joinedBuffer.slice(joinedBuffer.length - MAX_RECENT_TRANSCRIPT_CHARS).trim()
        : joinedBuffer
    const latestPassage = extractLatestPassageFromLines(bufferLines)
    return {
      storyTitle: inferredTitle,
      storyKey: slugifyStoryKey(storyKeySource),
      statusBar: gridLines.join('\n'),
      recentText,
      latestPassage: latestPassage || recentText.slice(-MAX_LATEST_PASSAGE_CHARS),
      hasLiveStory: true,
      hasLineInput,
      lineCount: nonEmptyBufferLines.length,
      source: 'live',
    }
  }

  const custom = (options.customPassage ?? '').trim()
  if (custom) {
    const lines = custom.split(/\r?\n/)
    const firstHeading = lines.find((l) => l.trim().length > 0)?.trim() ?? 'Sample Excerpt'
    return {
      storyTitle: firstHeading.slice(0, 60),
      storyKey: slugifyStoryKey(firstHeading),
      statusBar: '',
      recentText: custom.slice(-MAX_RECENT_TRANSCRIPT_CHARS),
      latestPassage: extractLatestPassageFromLines(lines) || custom.slice(-MAX_LATEST_PASSAGE_CHARS),
      hasLiveStory: false,
      hasLineInput: false,
      lineCount: lines.filter((l) => l.trim().length > 0).length,
      source: 'custom',
    }
  }

  return {
    storyTitle: inferredTitle,
    storyKey: slugifyStoryKey(storyKeySource),
    statusBar: '',
    recentText: '',
    latestPassage: '',
    hasLiveStory: false,
    hasLineInput: false,
    lineCount: 0,
    source: 'empty',
  }
}

export function findActiveLineInput(root: Document | HTMLElement = document): HTMLTextAreaElement | null {
  const input = root.querySelector('#windowport textarea.Input.LineInput:not(:disabled)')
  return input instanceof HTMLTextAreaElement ? input : null
}

/**
 * Inserts a parser command into Parchment's active GlkOte line input prompt.
 * If `submit` is true, submits the command to the running story via GlkOte's
 * keypress handler (`which === 13`).
 */
export function dispatchCommandToStory(
  command: string,
  options: { readonly submit?: boolean; readonly root?: Document | HTMLElement } = {},
): boolean {
  const cleaned = command.replace(/[\r\n]+/g, ' ').trim()
  if (!cleaned) {
    return false
  }
  const input = findActiveLineInput(options.root)
  if (!input) {
    return false
  }

  input.value = cleaned
  input.focus()

  if (options.submit) {
    const win = typeof window !== 'undefined' ? (window as unknown as ParchmentWindowLike) : undefined
    if (win?.$ && win?.jQuery?.Event) {
      const $el = win.$(input)
      $el.val(cleaned)
      const pressEvent = new win.jQuery.Event('keypress', { which: 13, keyCode: 13, key: 'Enter' })
      $el.trigger(pressEvent)
    }
    else {
      const ev = new KeyboardEvent('keypress', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true })
      input.dispatchEvent(ev)
    }
  }

  return true
}
