import {
  getNimiShell,
  isNimiConnectionRequiredResult,
  isNimiSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  requireNimiRuntime,
  waitForNimiShell,
  type NimiRequireRuntimeOptions,
  type NimiRequireRuntimeResult,
  type NimiScopeChangeReason,
  type NimiShellElement,
} from '@nimiplatform/app-shell'
import {
  ART_SLOT_ID,
  COMPANION_SLOT_ID,
  VOICE_SLOT_ID,
  type NimiSessionViewState,
} from './types.js'

export { isNimiConnectionRequiredResult, isNimiSlotReady, NIMI_CONNECTION_REQUIRED_REASON_CODE }

export type RequireRuntimeFn = (options?: NimiRequireRuntimeOptions) => Promise<NimiRequireRuntimeResult>

export type ScopeClearReason =
  | 'signed-out'
  | 'revoked'
  | 'manual-disconnect'
  | 'session-changed'
  | 'account-switched'

let customRequireRuntime: RequireRuntimeFn | null = null
const activeCancelHandlers = new Set<() => void>()

export function setRequireRuntimeOverride(fn: RequireRuntimeFn | null): void {
  customRequireRuntime = fn
}

export async function guardNimiRuntime(options: NimiRequireRuntimeOptions): Promise<NimiRequireRuntimeResult> {
  const fn = customRequireRuntime ?? requireNimiRuntime
  return fn(options)
}

export function registerActiveNimiOperation(cancel: () => void): () => void {
  activeCancelHandlers.add(cancel)
  return () => {
    activeCancelHandlers.delete(cancel)
  }
}

export function abortAllActiveNimiOperations(): number {
  const handlers = [...activeCancelHandlers]
  activeCancelHandlers.clear()
  for (const cancel of handlers) {
    try {
      cancel()
    }
    catch {
      // Best-effort cancellation during disconnect, sign-out, or revocation teardown.
    }
  }
  return handlers.length
}

export function getActiveNimiOperationCount(): number {
  return activeCancelHandlers.size
}

/**
 * Determines whether a `nimi:scope-change` event with `scope === null` represents
 * a transient disconnect where user workspace state and private caches should be
 * retained (aborting only active in-flight AI operations).
 *
 * Only explicit sign-out, revocation, or non-retained disconnects (`retained === false`)
 * clear in-memory private Nimi PC caches.
 */
export function isTransientScopeDisconnect(detail?: {
  readonly retained?: boolean
  readonly reason?: NimiScopeChangeReason | string
} | null): boolean {
  if (!detail) {
    return true
  }
  if (detail.reason === 'signed-out' || detail.reason === 'revoked') {
    return false
  }
  if (detail.retained === true || detail.reason === 'transient-disconnect') {
    return true
  }
  if (detail.retained === false || detail.reason === 'manual-disconnect') {
    return false
  }
  return true
}

export function readPassiveShellState(shell: NimiShellElement | null): NimiSessionViewState {
  if (!shell) {
    return {
      shellReady: false,
      connected: false,
      viewKey: null,
      displayName: null,
      companionSlot: null,
      companionSlotReady: false,
      artSlot: null,
      artSlotReady: false,
      voiceSlot: null,
      voiceSlotReady: false,
    }
  }

  const scope = shell.scope
  const snapshot = shell.snapshot
  const connected = Boolean(scope && snapshot?.runtime?.status === 'connected')
  const viewKey =
    scope?.viewKey ?? (snapshot?.identity?.status === 'signed-in' ? snapshot.identity.viewKey : null)
  const displayName =
    snapshot?.identity?.status === 'signed-in'
      ? snapshot.identity.user?.displayName ?? snapshot.runtime?.displayName ?? null
      : null
  const companionSlot = shell.getSlotState(COMPANION_SLOT_ID)
  const artSlot = shell.getSlotState(ART_SLOT_ID)
  const voiceSlot = shell.getSlotState(VOICE_SLOT_ID)

  return {
    shellReady: Boolean(shell.ready),
    connected,
    viewKey,
    displayName,
    companionSlot,
    companionSlotReady: isNimiSlotReady(companionSlot),
    artSlot,
    artSlotReady: isNimiSlotReady(artSlot),
    voiceSlot,
    voiceSlotReady: isNimiSlotReady(voiceSlot),
  }
}

/**
 * Stops bubble-phase keyboard events on `<nimi-shell>` so typing inside Nimi
 * Center's shadow DOM never reaches AsyncGlk's document-level keydown hook and
 * steals focus back to Parchment's story prompt.
 */
export function attachNimiShellKeyboardIsolation(shell: EventTarget): () => void {
  const stopBubble = (event: Event) => {
    event.stopPropagation()
  }
  shell.addEventListener('keydown', stopBubble)
  shell.addEventListener('keypress', stopBubble)
  shell.addEventListener('keyup', stopBubble)

  return () => {
    shell.removeEventListener('keydown', stopBubble)
    shell.removeEventListener('keypress', stopBubble)
    shell.removeEventListener('keyup', stopBubble)
  }
}

export interface PassiveShellObserverOptions {
  readonly onStateChange: (state: NimiSessionViewState, shell: NimiShellElement | null) => void
  readonly onScopeCleared: (reason: ScopeClearReason) => void
  readonly onTransientDisconnect?: () => void
  readonly onAccountConnected?: (viewKey: string) => void
  readonly resolveShell?: () => Promise<NimiShellElement | null>
}

/**
 * Passively observes `<nimi-shell>` lifecycle events on startup.
 * NEVER calls `requireNimiRuntime({ silent: false })` or `openCenter()`.
 */
export function startPassiveNimiShellObserver(options: PassiveShellObserverOptions): () => void {
  let disposed = false
  let attachedShell: NimiShellElement | null = null
  let detachKeyboardIsolation: (() => void) | null = null
  let previousViewKey: string | null = null

  const emitState = () => {
    if (disposed) {
      return
    }
    options.onStateChange(readPassiveShellState(attachedShell), attachedShell)
  }

  const handleScopeChange = (event: Event) => {
    const detail = (
      event as CustomEvent<{
        scope?: unknown
        viewKey?: string | null
        retained?: boolean
        reason?: NimiScopeChangeReason
      }>
    ).detail
    const nextScope = detail && 'scope' in detail ? detail.scope : attachedShell?.scope ?? null
    const nextViewKey = detail?.viewKey ?? (nextScope ? attachedShell?.scope?.viewKey ?? null : null)

    if (!nextScope) {
      abortAllActiveNimiOperations()
      if (isTransientScopeDisconnect(detail)) {
        options.onTransientDisconnect?.()
        emitState()
        return
      }
      previousViewKey = null
      const clearReason: ScopeClearReason =
        detail?.reason === 'revoked'
          ? 'revoked'
          : detail?.reason === 'signed-out'
            ? 'signed-out'
            : detail?.reason === 'manual-disconnect'
              ? 'manual-disconnect'
              : 'session-changed'
      options.onScopeCleared(clearReason)
      emitState()
      return
    }

    if (previousViewKey && nextViewKey && previousViewKey !== nextViewKey) {
      abortAllActiveNimiOperations()
      options.onScopeCleared('account-switched')
    }
    previousViewKey = nextViewKey
    if (nextViewKey) {
      options.onAccountConnected?.(nextViewKey)
    }
    emitState()
  }

  const handleRevoked = () => {
    abortAllActiveNimiOperations()
    previousViewKey = null
    options.onScopeCleared('revoked')
    emitState()
  }

  const handleDisconnected = () => {
    abortAllActiveNimiOperations()
    options.onTransientDisconnect?.()
    emitState()
  }

  const handleGenericChange = () => {
    emitState()
  }

  const attach = (shell: NimiShellElement) => {
    if (disposed) {
      return
    }
    attachedShell = shell
    previousViewKey = shell.scope?.viewKey ?? null
    detachKeyboardIsolation = attachNimiShellKeyboardIsolation(shell)

    shell.addEventListener('nimi:ready', handleGenericChange)
    shell.addEventListener('nimi:state-change', handleGenericChange)
    shell.addEventListener('nimi:slot-change', handleGenericChange)
    shell.addEventListener('nimi:scope-change', handleScopeChange)
    shell.addEventListener('nimi:revoked', handleRevoked)
    shell.addEventListener('nimi:disconnected', handleDisconnected)

    if (previousViewKey) {
      options.onAccountConnected?.(previousViewKey)
    }
    emitState()
  }

  const immediateShell = getNimiShell()
  if (immediateShell) {
    attach(immediateShell)
  }
  else {
    const resolver =
      options.resolveShell ??
      (() =>
        waitForNimiShell({ timeoutMs: 4000 }).catch(() => null))
    void resolver().then((shell) => {
      if (disposed) {
        return
      }
      if (shell) {
        attach(shell)
      }
      else {
        emitState()
      }
    })
  }

  return () => {
    disposed = true
    detachKeyboardIsolation?.()
    detachKeyboardIsolation = null
    if (attachedShell) {
      attachedShell.removeEventListener('nimi:ready', handleGenericChange)
      attachedShell.removeEventListener('nimi:state-change', handleGenericChange)
      attachedShell.removeEventListener('nimi:slot-change', handleGenericChange)
      attachedShell.removeEventListener('nimi:scope-change', handleScopeChange)
      attachedShell.removeEventListener('nimi:revoked', handleRevoked)
      attachedShell.removeEventListener('nimi:disconnected', handleDisconnected)
    }
  }
}
