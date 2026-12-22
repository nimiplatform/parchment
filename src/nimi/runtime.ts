import {
  getNimiShell,
  isNimiConnectionRequiredResult,
  isNimiSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  requireNimiRuntime,
  waitForNimiShell,
  type NimiAppScope,
  type NimiAppSessionSnapshot,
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

const NIMI_REVOCATION_REASON_CODES = new Set([
  'RUNTIME_CLIENT_SOURCE_PAUSED',
  'RUNTIME_CLIENT_NOT_ADMITTED',
  'SOURCE_NOT_ALLOWED',
  'RUNTIME_CLIENT_CONTEXT_INVALID',
  'PRIMARY_RUNTIME_BINDING_CHANGED',
  'RUNTIME_CLIENT_SOURCE_CHANGED',
])

export function isSnapshotRevoked(snapshot: NimiAppSessionSnapshot | null | undefined): boolean {
  if (!snapshot) {
    return false
  }
  if (snapshot.pendingRevocation) {
    return true
  }
  const reasonCode = snapshot.issue?.reasonCode
  return typeof reasonCode === 'string' && NIMI_REVOCATION_REASON_CODES.has(reasonCode)
}

function isExplicitSignedOutSnapshot(snapshot: NimiAppSessionSnapshot | null | undefined): boolean {
  return Boolean(
    snapshot &&
      snapshot.identity?.status === 'signed-out' &&
      !isSnapshotRevoked(snapshot) &&
      snapshot.runtime?.status === 'disconnected' &&
      snapshot.runtime.reason === 'signed-out',
  )
}

/**
 * Resolves the stable scope/view key for `<nimi-shell>`, strictly following
 * `detail.viewKey ?? snapshot?.webView?.viewKey ?? scope?.viewKey ?? null`.
 *
 * Prefers the persistent `webView.viewKey` (`web-*`) over per-connection
 * `scope.viewKey` (`connection-*`) so transient Web reconnects with a fresh
 * connection scope do not trigger false account-switch wipes. NEVER falls back
 * to `snapshot.identity.viewKey` (`identity-*`), which belongs to a separate
 * namespace.
 */
export function resolveShellViewKey(
  shell: NimiShellElement | null,
  detail?: {
    readonly viewKey?: string | null
    readonly scope?: Pick<NimiAppScope, 'viewKey'> | null
    readonly snapshot?: NimiAppSessionSnapshot | null
  } | null,
): string | null {
  const detailViewKey = typeof detail?.viewKey === 'string' && detail.viewKey.trim() ? detail.viewKey : null
  if (detailViewKey) {
    return detailViewKey
  }
  const hasExplicitNullScope = Boolean(detail && 'scope' in detail && detail.scope === null)
  if (detail && 'viewKey' in detail && detail.viewKey === null && hasExplicitNullScope) {
    return null
  }
  const snapshot = detail && 'snapshot' in detail ? detail.snapshot ?? null : shell?.snapshot ?? null
  const webViewKey =
    typeof snapshot?.webView?.viewKey === 'string' && snapshot.webView.viewKey.trim()
      ? snapshot.webView.viewKey
      : null
  if (webViewKey) {
    return webViewKey
  }
  const scope =
    detail && 'scope' in detail
      ? detail.scope
      : snapshot
        ? snapshot.runtime?.status === 'connected'
          ? snapshot.runtime.scope ?? shell?.scope ?? null
          : snapshot.webView?.scope ?? null
        : shell?.scope ?? null
  const scopeViewKey = typeof scope?.viewKey === 'string' && scope.viewKey.trim() ? scope.viewKey : null
  if (scopeViewKey) {
    return scopeViewKey
  }
  return null
}

/**
 * Determines whether a `nimi:scope-change` event with `scope === null` represents
 * a transient disconnect where user workspace state and private caches should be
 * retained (aborting only active in-flight AI operations).
 *
 * Only explicit sign-out, revocation, manual disconnect, session change, or
 * non-retained disconnects (`retained === false`) clear in-memory private Nimi PC caches.
 */
export function isTransientScopeDisconnect(detail?: {
  readonly retained?: boolean
  readonly reason?: NimiScopeChangeReason | string
} | null): boolean {
  if (!detail) {
    return true
  }
  if (
    detail.reason === 'signed-out' ||
    detail.reason === 'revoked' ||
    detail.reason === 'manual-disconnect' ||
    detail.reason === 'session-changed'
  ) {
    return false
  }
  if (detail.retained === false) {
    return false
  }
  if (detail.retained === true || detail.reason === 'transient-disconnect') {
    return true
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
  const connected = Boolean(
    scope && snapshot?.runtime?.status === 'connected' && !isSnapshotRevoked(snapshot),
  )
  const viewKey = resolveShellViewKey(shell)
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
  let revoked = false
  let hadSignedInOrDisconnectedSession = false

  const emitState = () => {
    if (disposed) {
      return
    }
    options.onStateChange(readPassiveShellState(attachedShell), attachedShell)
  }

  const handleScopeChange = (event: Event) => {
    const detail = (
      event as CustomEvent<{
        scope?: Pick<NimiAppScope, 'viewKey'> | null
        viewKey?: string | null
        retained?: boolean
        reason?: NimiScopeChangeReason
      }>
    ).detail
    const nextScope = detail && 'scope' in detail ? detail.scope : attachedShell?.scope ?? null
    const nextViewKey = resolveShellViewKey(attachedShell, detail)

    if (!nextScope) {
      abortAllActiveNimiOperations()
      if (previousViewKey && nextViewKey && previousViewKey !== nextViewKey) {
        revoked = false
        previousViewKey = nextViewKey
        hadSignedInOrDisconnectedSession = true
        options.onScopeCleared('account-switched')
        emitState()
        return
      }
      if (isTransientScopeDisconnect(detail)) {
        previousViewKey = nextViewKey ?? previousViewKey
        hadSignedInOrDisconnectedSession = true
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
      if (clearReason === 'revoked') {
        const alreadyRevoked = revoked
        revoked = true
        hadSignedInOrDisconnectedSession = false
        if (!alreadyRevoked) {
          options.onScopeCleared('revoked')
        }
        emitState()
        return
      }
      // Explicit sign-out clears any pending revocation and session state;
      // manual disconnect keeps signed-in session awareness for a subsequent
      // `nimi:state-change`-only sign-out.
      revoked = false
      hadSignedInOrDisconnectedSession =
        clearReason === 'manual-disconnect' ||
        (clearReason === 'session-changed' &&
          attachedShell?.snapshot?.identity?.status === 'signed-in')
      options.onScopeCleared(clearReason)
      emitState()
      return
    }

    revoked = false
    hadSignedInOrDisconnectedSession = true
    if (previousViewKey && nextViewKey && previousViewKey !== nextViewKey) {
      abortAllActiveNimiOperations()
      options.onScopeCleared('account-switched')
    }
    else if (previousViewKey && !nextViewKey) {
      abortAllActiveNimiOperations()
      options.onScopeCleared('session-changed')
    }
    previousViewKey = nextViewKey
    if (nextViewKey) {
      options.onAccountConnected?.(nextViewKey)
    }
    emitState()
  }

  const handleRevoked = () => {
    abortAllActiveNimiOperations()
    revoked = true
    previousViewKey = null
    hadSignedInOrDisconnectedSession = false
    options.onScopeCleared('revoked')
    emitState()
  }

  const handleDisconnected = (event: Event) => {
    const detail = (
      event as CustomEvent<{
        manual?: boolean
        retained?: boolean
      }>
    ).detail
    abortAllActiveNimiOperations()
    if (detail?.manual === true) {
      hadSignedInOrDisconnectedSession = true
    }
    if (detail?.retained !== false && detail?.manual !== true) {
      options.onTransientDisconnect?.()
    }
    emitState()
  }

  const handleStateChange = (event: Event) => {
    const snapshot =
      (event as CustomEvent<{ snapshot?: NimiAppSessionSnapshot }>).detail?.snapshot ??
      attachedShell?.snapshot

    if (snapshot) {
      // Check revocation BEFORE explicit signed-out so a same-tick revocation
      // (`pendingRevocation` or revocation reason code) never prematurely resets
      // `revoked` or emits a spurious `signed-out` clear.
      if (isSnapshotRevoked(snapshot)) {
        const wasActive = !revoked && (previousViewKey !== null || hadSignedInOrDisconnectedSession)
        revoked = true
        previousViewKey = null
        hadSignedInOrDisconnectedSession = false
        if (wasActive) {
          abortAllActiveNimiOperations()
          options.onScopeCleared('revoked')
        }
      }
      else if (isExplicitSignedOutSnapshot(snapshot)) {
        if (revoked || hadSignedInOrDisconnectedSession || previousViewKey !== null) {
          revoked = false
          previousViewKey = null
          hadSignedInOrDisconnectedSession = false
          abortAllActiveNimiOperations()
          options.onScopeCleared('signed-out')
        }
      }
      else if (snapshot.identity?.status !== 'signed-out') {
        if (
          snapshot.identity?.status === 'signed-in' ||
          (snapshot.runtime?.status === 'disconnected' &&
            snapshot.runtime.reason === 'manual-disconnect')
        ) {
          hadSignedInOrDisconnectedSession = true
        }
        const snapshotViewKey = resolveShellViewKey(attachedShell, { snapshot })
        if (previousViewKey && snapshotViewKey && previousViewKey !== snapshotViewKey) {
          revoked = false
          previousViewKey = snapshotViewKey
          abortAllActiveNimiOperations()
          options.onScopeCleared('account-switched')
        }
      }
    }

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
    revoked = isSnapshotRevoked(shell.snapshot)
    previousViewKey = resolveShellViewKey(shell)
    hadSignedInOrDisconnectedSession = Boolean(
      shell.scope ||
        previousViewKey !== null ||
        shell.snapshot?.identity?.status === 'signed-in' ||
        (shell.snapshot?.runtime?.status === 'disconnected' &&
          shell.snapshot.runtime.reason === 'manual-disconnect'),
    )
    detachKeyboardIsolation = attachNimiShellKeyboardIsolation(shell)

    shell.addEventListener('nimi:ready', handleGenericChange)
    shell.addEventListener('nimi:state-change', handleStateChange)
    shell.addEventListener('nimi:slot-change', handleGenericChange)
    shell.addEventListener('nimi:scope-change', handleScopeChange)
    shell.addEventListener('nimi:revoked', handleRevoked)
    shell.addEventListener('nimi:disconnected', handleDisconnected)

    if (shell.scope && previousViewKey && !revoked) {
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
      attachedShell.removeEventListener('nimi:state-change', handleStateChange)
      attachedShell.removeEventListener('nimi:slot-change', handleGenericChange)
      attachedShell.removeEventListener('nimi:scope-change', handleScopeChange)
      attachedShell.removeEventListener('nimi:revoked', handleRevoked)
      attachedShell.removeEventListener('nimi:disconnected', handleDisconnected)
    }
  }
}
