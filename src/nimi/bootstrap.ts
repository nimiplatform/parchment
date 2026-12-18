import waitingGifUrl from '../common/waiting.gif'
import type { ParchmentOptions } from '../common/interface.js'

interface ParchmentBootstrapWindow extends Window {
  parchment_options?: Partial<ParchmentOptions>
}

const win = window as unknown as ParchmentBootstrapWindow

// Resolve Emglken engine .js / .wasm assets relative to the document base URL
// so dev (`http://127.0.0.1:4409`), Desktop `managed-web`, and Hosted Web all work identically.
const defaultEnginesBaseUrl = new URL('./engines/', document.baseURI).href
win.parchment_options = {
  lib_path: defaultEnginesBaseUrl,
  ...win.parchment_options,
}

const loadingImg = document.querySelector<HTMLImageElement>('#loadingpane img')
if (loadingImg) {
  loadingImg.src = waitingGifUrl
}
