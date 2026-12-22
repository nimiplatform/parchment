// Static import order is strict in ESM:
// 1. Expose global jQuery ($ / jQuery) before AsyncGlk evaluates.
import './nimi/jquery-global.js'
// 2. Configure parchment_options.lib_path & loading spinner before ParchmentLauncher boots.
import './nimi/bootstrap.js'
// 3. Boot upstream ParchmentLauncher.
import './common/launcher.js'
// 4. Mount the collapsible Nimi Story Companion side panel and bundled free story launcher.
import { attachBundledStoryButton } from './nimi/bundled-story.js'
import { mountNimiCompanion } from './nimi/mount-companion.js'

interface ParchmentRuntimeWindow extends Window {
  parchment?: {
    load_uploaded_file?: (file: File) => Promise<void>
  }
}

function attachStoryDragAndDrop() {
  const gameport = document.getElementById('gameport')
  if (!gameport) {
    return
  }

  const win = window as unknown as ParchmentRuntimeWindow

  gameport.addEventListener('dragover', (event) => {
    if (!document.getElementById('about')) {
      return
    }
    event.preventDefault()
    document.body.classList.add('parchment-drag-over')
  })

  gameport.addEventListener('dragleave', () => {
    document.body.classList.remove('parchment-drag-over')
  })

  gameport.addEventListener('drop', (event) => {
    document.body.classList.remove('parchment-drag-over')
    if (!document.getElementById('about')) {
      return
    }
    event.preventDefault()
    const file = event.dataTransfer?.files?.[0]
    if (file && win.parchment?.load_uploaded_file) {
      void win.parchment.load_uploaded_file(file)
    }
  })
}

const boot = () => {
  attachStoryDragAndDrop()
  attachBundledStoryButton()
  mountNimiCompanion()
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true })
}
else {
  boot()
}
