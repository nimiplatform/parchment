import type { NimiAppScope, NimiRequireRuntimeBlockedResult } from '@nimiplatform/app-shell'
import type { NimiJsonValue } from '@nimiplatform/sdk/contracts'
import { guardNimiRuntime, isNimiConnectionRequiredResult } from './runtime.js'
import type {
  AdventureJournalEntry,
  NimiSyncBundleV1,
  NimiSyncMetaV1,
  NimiSyncSaveManifestEntry,
  ParchmentSavedFileRecord,
} from './types.js'

export const GUEST_JOURNAL_STORAGE_KEY = 'parchment:nimi:guest-journal:v1'
export const GUEST_IMPORT_DECISIONS_KEY = 'parchment:nimi:guest-import-decisions:v1'

export const NIMI_SYNC_META_PATH = 'parchment/v1/meta.json'
export const NIMI_SYNC_JSON_BUNDLE_PATH = 'parchment/v1/bundle.json'
export const NIMI_SYNC_ASSET_BUNDLE_PATH = 'parchment/v1/bundle-asset.json'
export const NIMI_SYNC_SAVE_ASSET_PREFIX = 'parchment/v1/saves'

// Stay safely below Nimi Runtime's 256 KiB single JSON document limit.
export const JSON_DOC_MAX_SAFE_BYTES = 200 * 1024
// Individual save files above this threshold spill cleanly into `storage.assets`.
export const SAVE_BLOB_ASSET_THRESHOLD_BYTES = 48 * 1024

const DIALOG_METADATA_KEY = 'dialog_metadata'
const DIALOG_STORAGE_VERSION_KEY = 'dialog_storage_version'

type RuntimeStorageClient = NimiAppScope['client']['storage']

export type NimiSyncSaveOutcome =
  | { readonly status: 'saved'; readonly meta: NimiSyncMetaV1 }
  | { readonly status: 'connection-required'; readonly blocked: NimiRequireRuntimeBlockedResult }
  | { readonly status: 'failed'; readonly message: string }

export type NimiSyncLoadOutcome =
  | {
      readonly status: 'loaded'
      readonly journalEntries: AdventureJournalEntry[]
      readonly savedFiles: ParchmentSavedFileRecord[]
      readonly meta: NimiSyncMetaV1
    }
  | { readonly status: 'empty' }
  | { readonly status: 'connection-required'; readonly blocked: NimiRequireRuntimeBlockedResult }
  | { readonly status: 'failed'; readonly message: string }

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false
  }
  const rec = error as { status?: unknown; code?: unknown; reasonCode?: unknown; message?: unknown }
  const text = `${String(rec.code ?? '')} ${String(rec.reasonCode ?? '')} ${String(rec.message ?? '')}`.toLowerCase()
  return (
    rec.status === 404 ||
    text.includes('not-found') ||
    text.includes('not_found') ||
    text.includes('not found') ||
    text.includes('enoent') ||
    text.includes('missing')
  )
}

export function sanitizeJournalEntry(raw: unknown): AdventureJournalEntry | null {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const obj = raw as Partial<AdventureJournalEntry>
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : ''
  const storyKey = typeof obj.storyKey === 'string' && obj.storyKey.trim() ? obj.storyKey.trim() : ''
  const notes = typeof obj.notes === 'string' ? obj.notes.trim() : ''
  const location = typeof obj.location === 'string' ? obj.location.trim() : ''
  const exits = typeof obj.exits === 'string' ? obj.exits.trim() : ''
  if (!id || !storyKey || (!notes && !location && !exits)) {
    return null
  }
  const now = new Date().toISOString()
  return {
    id,
    storyKey,
    storyTitle: typeof obj.storyTitle === 'string' && obj.storyTitle.trim() ? obj.storyTitle.trim() : storyKey,
    location,
    exits,
    notes,
    createdAt: typeof obj.createdAt === 'string' && obj.createdAt ? obj.createdAt : now,
    updatedAt: typeof obj.updatedAt === 'string' && obj.updatedAt ? obj.updatedAt : now,
  }
}

export function createJournalEntryId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `journal-${crypto.randomUUID()}`
  }
  return `journal-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
}

export function loadGuestJournalEntries(storage: Storage = localStorage): AdventureJournalEntry[] {
  try {
    const raw = storage.getItem(GUEST_JOURNAL_STORAGE_KEY)
    if (!raw) {
      return []
    }
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      return []
    }
    return parsed
      .map(sanitizeJournalEntry)
      .filter((entry): entry is AdventureJournalEntry => entry !== null)
  }
  catch {
    return []
  }
}

export function saveGuestJournalEntries(entries: readonly AdventureJournalEntry[], storage: Storage = localStorage): void {
  try {
    storage.setItem(GUEST_JOURNAL_STORAGE_KEY, JSON.stringify(entries))
  }
  catch {
    // Ignore storage quota errors in restricted browser contexts.
  }
}

export function hasGuestImportDecision(viewKey: string, storage: Storage = localStorage): boolean {
  try {
    const raw = storage.getItem(GUEST_IMPORT_DECISIONS_KEY)
    if (!raw) {
      return false
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return Boolean(parsed && typeof parsed === 'object' && parsed[viewKey])
  }
  catch {
    return false
  }
}

export function recordGuestImportDecision(
  viewKey: string,
  decision: 'imported' | 'kept-separate',
  storage: Storage = localStorage,
): void {
  try {
    const raw = storage.getItem(GUEST_IMPORT_DECISIONS_KEY)
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
    const next = parsed && typeof parsed === 'object' ? { ...parsed, [viewKey]: decision } : { [viewKey]: decision }
    storage.setItem(GUEST_IMPORT_DECISIONS_KEY, JSON.stringify(next))
  }
  catch {
    // Ignore storage quota errors.
  }
}

export function mergeJournalEntries(
  base: readonly AdventureJournalEntry[],
  incoming: readonly AdventureJournalEntry[],
): AdventureJournalEntry[] {
  const byId = new Map<string, AdventureJournalEntry>()
  for (const entry of base) {
    byId.set(entry.id, entry)
  }
  for (const entry of incoming) {
    const existing = byId.get(entry.id)
    if (!existing || entry.updatedAt >= existing.updatedAt) {
      byId.set(entry.id, entry)
    }
  }
  return [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

/**
 * Reads Parchment's local AsyncGlk Dialog save/data/transcript files from
 * `localStorage` (`dialog_metadata` + base32768-encoded gzipped file keys)
 * without mutating them.
 */
export function collectLocalParchmentSaves(storage: Storage = localStorage): ParchmentSavedFileRecord[] {
  try {
    const rawMeta = storage.getItem(DIALOG_METADATA_KEY)
    if (!rawMeta) {
      return []
    }
    const metadata = JSON.parse(rawMeta) as Record<string, { atime?: number; mtime?: number }>
    if (!metadata || typeof metadata !== 'object') {
      return []
    }

    const records: ParchmentSavedFileRecord[] = []
    for (const [filePath, times] of Object.entries(metadata)) {
      if (!filePath || filePath.endsWith('/.dir')) {
        continue
      }
      const encodedData = storage.getItem(filePath)
      if (encodedData === null) {
        continue
      }
      const now = Date.now()
      records.push({
        path: filePath,
        encodedData,
        atime: typeof times?.atime === 'number' && Number.isFinite(times.atime) ? times.atime : now,
        mtime: typeof times?.mtime === 'number' && Number.isFinite(times.mtime) ? times.mtime : now,
        approxBytes: new TextEncoder().encode(encodedData).byteLength,
      })
    }

    return records.sort((a, b) => b.mtime - a.mtime)
  }
  catch {
    return []
  }
}

/**
 * Restores synced Parchment Dialog save files into local browser storage so
 * Parchment's built-in `RESTORE` file dialog sees them immediately.
 */
export function applyParchmentSavesToLocalStorage(
  savedFiles: readonly ParchmentSavedFileRecord[],
  storage: Storage = localStorage,
): number {
  if (savedFiles.length === 0) {
    return 0
  }
  let metadata: Record<string, { atime: number; mtime: number }> = {}
  try {
    const rawMeta = storage.getItem(DIALOG_METADATA_KEY)
    if (rawMeta) {
      const parsed = JSON.parse(rawMeta)
      if (parsed && typeof parsed === 'object') {
        metadata = parsed as Record<string, { atime: number; mtime: number }>
      }
    }
  }
  catch {
    metadata = {}
  }

  let applied = 0
  for (const record of savedFiles) {
    if (!record.path || !record.path.startsWith('/') || record.path.endsWith('/.dir')) {
      continue
    }
    storage.setItem(record.path, record.encodedData)
    metadata[record.path] = {
      atime: record.atime,
      mtime: record.mtime,
    }
    applied += 1
  }

  storage.setItem(DIALOG_METADATA_KEY, JSON.stringify(metadata))
  if (!storage.getItem(DIALOG_STORAGE_VERSION_KEY)) {
    storage.setItem(DIALOG_STORAGE_VERSION_KEY, '3')
  }
  return applied
}

function makeSaveAssetRelativePath(filePath: string, index: number): string {
  const safeName = filePath
    .replace(/^\/+/, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 64)
  return `${NIMI_SYNC_SAVE_ASSET_PREFIX}/${index}-${safeName || 'save'}.b32k`
}

async function readAssetText(
  storage: RuntimeStorageClient,
  relativePath: string,
): Promise<{ text: string; sizeBytes: number }> {
  const result = await storage.assets.read({ relativePath })
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of result.body) {
    chunks.push(chunk)
    total += chunk.byteLength
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return {
    text: new TextDecoder().decode(merged),
    sizeBytes: merged.byteLength,
  }
}

export async function saveBundleToNimiPc(input: {
  readonly journalEntries: readonly AdventureJournalEntry[]
  readonly savedFiles?: readonly ParchmentSavedFileRecord[]
  readonly now?: string
  readonly jsonThresholdBytes?: number
  readonly saveBlobThresholdBytes?: number
}): Promise<NimiSyncSaveOutcome> {
  const guard = await guardNimiRuntime({
    feature: 'Nimi PC Journal & Save Sync',
    action: 'storage',
  })
  if (!guard.ok) {
    return { status: 'connection-required', blocked: guard }
  }

  try {
    const runtimeStorage = guard.scope.client.storage
    const updatedAt = input.now ?? new Date().toISOString()
    const savedFiles = input.savedFiles ?? collectLocalParchmentSaves()
    const blobThreshold = input.saveBlobThresholdBytes ?? SAVE_BLOB_ASSET_THRESHOLD_BYTES
    const jsonThreshold = input.jsonThresholdBytes ?? JSON_DOC_MAX_SAFE_BYTES

    const manifestSaves: NimiSyncSaveManifestEntry[] = []
    let spilledAssetCount = 0
    let totalAssetBytes = 0

    for (let i = 0; i < savedFiles.length; i++) {
      const record = savedFiles[i]
      const encodedBytes = new TextEncoder().encode(record.encodedData)
      if (encodedBytes.byteLength > blobThreshold) {
        const assetPath = makeSaveAssetRelativePath(record.path, i)
        const writeAsset = await runtimeStorage.assets.write({
          relativePath: assetPath,
          body: encodedBytes,
          mediaType: 'text/plain; charset=utf-8',
          overwrite: true,
        })
        spilledAssetCount += 1
        totalAssetBytes += writeAsset.sizeBytes || encodedBytes.byteLength
        manifestSaves.push({
          path: record.path,
          atime: record.atime,
          mtime: record.mtime,
          approxBytes: encodedBytes.byteLength,
          assetRelativePath: assetPath,
        })
      }
      else {
        manifestSaves.push({
          path: record.path,
          atime: record.atime,
          mtime: record.mtime,
          approxBytes: encodedBytes.byteLength,
          inlineEncodedData: record.encodedData,
        })
      }
    }

    const bundle: NimiSyncBundleV1 = {
      format: 'parchment.nimi-sync/v1',
      updatedAt,
      journalEntries: [...input.journalEntries],
      savedFiles: manifestSaves,
    }

    const bundleBytes = new TextEncoder().encode(JSON.stringify(bundle))
    let storageKind: 'json' | 'asset'
    let bundlePath: string
    let bundleSizeBytes: number

    if (bundleBytes.byteLength <= jsonThreshold) {
      const writeRes = await runtimeStorage.writeJson(
        NIMI_SYNC_JSON_BUNDLE_PATH,
        bundle as unknown as NimiJsonValue,
      )
      storageKind = 'json'
      bundlePath = NIMI_SYNC_JSON_BUNDLE_PATH
      bundleSizeBytes = writeRes.sizeBytes || bundleBytes.byteLength
    }
    else {
      const writeAsset = await runtimeStorage.assets.write({
        relativePath: NIMI_SYNC_ASSET_BUNDLE_PATH,
        body: bundleBytes,
        mediaType: 'application/json',
        overwrite: true,
      })
      storageKind = 'asset'
      bundlePath = NIMI_SYNC_ASSET_BUNDLE_PATH
      bundleSizeBytes = writeAsset.sizeBytes || bundleBytes.byteLength
    }

    const meta: NimiSyncMetaV1 = {
      format: 'parchment.nimi-sync-meta/v1',
      updatedAt,
      storageKind,
      bundlePath,
      journalCount: bundle.journalEntries.length,
      saveFileCount: bundle.savedFiles.length,
      spilledAssetCount,
      sizeBytes: bundleSizeBytes + totalAssetBytes,
    }

    await runtimeStorage.writeJson(NIMI_SYNC_META_PATH, meta as unknown as NimiJsonValue)
    return { status: 'saved', meta }
  }
  catch (error) {
    if (isNimiConnectionRequiredResult(error)) {
      return { status: 'connection-required', blocked: error }
    }
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

export function parseNimiSyncBundle(raw: unknown): NimiSyncBundleV1 {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid Nimi PC Parchment sync bundle format.')
  }
  const obj = raw as Partial<NimiSyncBundleV1>
  if (obj.format !== 'parchment.nimi-sync/v1') {
    throw new Error('Unsupported Nimi PC Parchment sync bundle version.')
  }
  const journalEntries = Array.isArray(obj.journalEntries)
    ? obj.journalEntries
      .map(sanitizeJournalEntry)
      .filter((entry): entry is AdventureJournalEntry => entry !== null)
    : []

  const savedFiles: NimiSyncSaveManifestEntry[] = []
  if (Array.isArray(obj.savedFiles)) {
    for (const item of obj.savedFiles) {
      if (!item || typeof item !== 'object') {
        continue
      }
      const rec = item as Partial<NimiSyncSaveManifestEntry>
      if (typeof rec.path !== 'string' || !rec.path.startsWith('/')) {
        continue
      }
      if (typeof rec.inlineEncodedData !== 'string' && typeof rec.assetRelativePath !== 'string') {
        continue
      }
      savedFiles.push({
        path: rec.path,
        atime: typeof rec.atime === 'number' && Number.isFinite(rec.atime) ? rec.atime : Date.now(),
        mtime: typeof rec.mtime === 'number' && Number.isFinite(rec.mtime) ? rec.mtime : Date.now(),
        approxBytes: typeof rec.approxBytes === 'number' && Number.isFinite(rec.approxBytes) ? rec.approxBytes : 0,
        ...(typeof rec.inlineEncodedData === 'string' ? { inlineEncodedData: rec.inlineEncodedData } : {}),
        ...(typeof rec.assetRelativePath === 'string' ? { assetRelativePath: rec.assetRelativePath } : {}),
      })
    }
  }

  return {
    format: 'parchment.nimi-sync/v1',
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
    journalEntries,
    savedFiles,
  }
}

export async function loadBundleFromNimiPc(options: {
  readonly silent?: boolean
  readonly includeSaveBlobs?: boolean
} = {}): Promise<NimiSyncLoadOutcome> {
  const guard = await guardNimiRuntime({
    feature: 'Nimi PC Journal & Save Restore',
    action: 'storage',
    ...(options.silent ? { silent: true } : {}),
  })
  if (!guard.ok) {
    return { status: 'connection-required', blocked: guard }
  }

  try {
    const runtimeStorage = guard.scope.client.storage
    let meta: NimiSyncMetaV1 | null = null
    try {
      const metaDoc = await runtimeStorage.readJson(NIMI_SYNC_META_PATH)
      if (metaDoc.value && typeof metaDoc.value === 'object') {
        const candidate = metaDoc.value as Partial<NimiSyncMetaV1>
        if (candidate.format === 'parchment.nimi-sync-meta/v1' && typeof candidate.bundlePath === 'string') {
          meta = candidate as NimiSyncMetaV1
        }
      }
    }
    catch (error) {
      if (!isNotFoundError(error)) {
        throw error
      }
      return { status: 'empty' }
    }

    if (!meta) {
      return { status: 'empty' }
    }

    let rawBundle: unknown
    if (meta.storageKind === 'asset') {
      const asset = await readAssetText(runtimeStorage, meta.bundlePath)
      rawBundle = JSON.parse(asset.text)
    }
    else {
      const doc = await runtimeStorage.readJson(meta.bundlePath)
      rawBundle = doc.value
    }

    const bundle = parseNimiSyncBundle(rawBundle)
    const hydratedSaves: ParchmentSavedFileRecord[] = []

    if (options.includeSaveBlobs !== false) {
      for (const entry of bundle.savedFiles) {
        if (typeof entry.inlineEncodedData === 'string') {
          hydratedSaves.push({
            path: entry.path,
            encodedData: entry.inlineEncodedData,
            atime: entry.atime,
            mtime: entry.mtime,
            approxBytes: entry.approxBytes,
          })
        }
        else if (entry.assetRelativePath) {
          const asset = await readAssetText(runtimeStorage, entry.assetRelativePath)
          hydratedSaves.push({
            path: entry.path,
            encodedData: asset.text,
            atime: entry.atime,
            mtime: entry.mtime,
            approxBytes: asset.sizeBytes,
          })
        }
      }
    }

    return {
      status: 'loaded',
      journalEntries: [...bundle.journalEntries],
      savedFiles: hydratedSaves,
      meta,
    }
  }
  catch (error) {
    if (isNotFoundError(error)) {
      return { status: 'empty' }
    }
    if (isNimiConnectionRequiredResult(error)) {
      return { status: 'connection-required', blocked: error }
    }
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
    }
  }
}
