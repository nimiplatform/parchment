import adventStoryUrl from '../upstream/asyncglk/tests/advent.z5?url'

export interface BundledStoryDescriptor {
  readonly id: string
  readonly filename: string
  readonly title: string
  readonly author: string
  readonly formatLabel: string
  readonly url: string
}

interface ParchmentLauncherWindow extends Window {
  parchment?: {
    load_uploaded_file?: (file: File) => Promise<void>
    story?: {
      title?: string
      path?: string
      url?: string
    }
  }
}

export const BUNDLED_ADVENTURE_STORY: BundledStoryDescriptor = {
  id: 'colossal-cave-adventure',
  filename: 'advent.z5',
  title: 'Colossal Cave Adventure',
  author: 'Will Crowther & Don Woods (Inform 6 port by Graham Nelson)',
  formatLabel: 'Z-Machine (.z5)',
  url: adventStoryUrl,
}

export interface LoadBundledStoryOptions {
  readonly fetchImpl?: typeof fetch
  readonly loadUploadedFile?: (file: File) => Promise<void>
}

export async function loadBundledStory(
  story: BundledStoryDescriptor = BUNDLED_ADVENTURE_STORY,
  options: LoadBundledStoryOptions = {},
): Promise<void> {
  const win = typeof window !== 'undefined' ? (window as unknown as ParchmentLauncherWindow) : null
  const parchment = win?.parchment
  const loader =
    options.loadUploadedFile ??
    (parchment?.load_uploaded_file
      ? (file: File) => parchment.load_uploaded_file!(file)
      : null)

  if (!loader) {
    throw new Error('Parchment launcher is not ready yet.')
  }

  const fetchFn = options.fetchImpl ?? fetch
  const response = await fetchFn(story.url)
  if (!response.ok) {
    throw new Error(`Could not load bundled story "${story.title}" (HTTP ${response.status}).`)
  }

  const buffer = await response.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  if (bytes.byteLength === 0) {
    throw new Error(`Bundled story "${story.title}" is empty.`)
  }

  const file = new File([bytes], story.filename, { type: 'application/x-zmachine' })
  await loader(file)

  if (parchment?.story) {
    parchment.story.title = story.title
  }
}

export function attachBundledStoryButton(root: Document | HTMLElement = document): void {
  const button = root.querySelector<HTMLButtonElement>('#play-bundled-story-button')
  if (!button || button.dataset.bound === '1') {
    return
  }
  button.dataset.bound = '1'
  const errorEl = root.querySelector<HTMLElement>('#play-bundled-story-error')

  button.addEventListener('click', () => {
    if (button.disabled) {
      return
    }
    const originalLabel = button.textContent ?? 'Play Colossal Cave Adventure'
    button.disabled = true
    button.textContent = 'Loading Colossal Cave Adventure…'
    if (errorEl) {
      errorEl.textContent = ''
    }

    void loadBundledStory(BUNDLED_ADVENTURE_STORY).catch((error) => {
      button.disabled = false
      button.textContent = originalLabel
      if (errorEl) {
        errorEl.textContent = error instanceof Error ? error.message : String(error)
      }
    })
  })
}
