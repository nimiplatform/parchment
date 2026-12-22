import waitingGifUrl from '../common/waiting.gif'
import type { ParchmentOptions } from '../common/interface.js'

interface ParchmentBootstrapWindow extends Window {
  parchment_options?: Partial<ParchmentOptions>
}

const win = window as unknown as ParchmentBootstrapWindow

// Resolve Emglken engine .js / .wasm assets cleanly across dev (`http://127.0.0.1:4409`),
// Desktop `managed-web` (`./engines/`), Web (`base: '/'`), and Hosted Web releases (`/_releases/<version>/engines/`).
const configuredEnginesPath =
  typeof __PARCHMENT_ENGINES_PATH__ === 'string' && __PARCHMENT_ENGINES_PATH__.trim()
    ? __PARCHMENT_ENGINES_PATH__.trim()
    : './engines/'
const defaultEnginesBaseUrl = new URL(configuredEnginesPath, document.baseURI).href
win.parchment_options = {
  lib_path: defaultEnginesBaseUrl,
  ...win.parchment_options,
}

const loadingImg = document.querySelector<HTMLImageElement>('#loadingpane img')
if (loadingImg) {
  loadingImg.src = waitingGifUrl
}
