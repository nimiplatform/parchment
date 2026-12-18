import './companion.css'
import NimiCompanionDrawer from './NimiCompanionDrawer.svelte'

let mountedDrawer: NimiCompanionDrawer | null = null
let detachIsolation: (() => void) | null = null

/**
 * Prevents keyboard events inside the Nimi Story Companion container from
 * bubbling up to `document`, where AsyncGlk listens globally for keystrokes
 * to refocus the game window.
 */
export function attachCompanionKeyboardIsolation(root: EventTarget): () => void {
  const stopBubble = (event: Event) => {
    event.stopPropagation()
  }
  root.addEventListener('keydown', stopBubble)
  root.addEventListener('keypress', stopBubble)
  root.addEventListener('keyup', stopBubble)

  return () => {
    root.removeEventListener('keydown', stopBubble)
    root.removeEventListener('keypress', stopBubble)
    root.removeEventListener('keyup', stopBubble)
  }
}

export function mountNimiCompanion(): NimiCompanionDrawer | null {
  if (typeof document === 'undefined') {
    return null
  }
  if (mountedDrawer) {
    return mountedDrawer
  }

  let root = document.getElementById('nimi-companion-root')
  if (!root) {
    root = document.createElement('div')
    root.id = 'nimi-companion-root'
    document.body.appendChild(root)
  }

  detachIsolation = attachCompanionKeyboardIsolation(root)
  mountedDrawer = new NimiCompanionDrawer({
    target: root,
  })
  return mountedDrawer
}

export function unmountNimiCompanion(): void {
  detachIsolation?.()
  detachIsolation = null
  mountedDrawer?.$destroy()
  mountedDrawer = null
}
