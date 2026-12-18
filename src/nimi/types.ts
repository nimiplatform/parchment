import type { NimiShellSlotState } from '@nimiplatform/app-shell'

export const COMPANION_SLOT_ID = 'companion' as const
export const ART_SLOT_ID = 'art' as const
export const VOICE_SLOT_ID = 'voice' as const

export type ParchmentSlotId = typeof COMPANION_SLOT_ID | typeof ART_SLOT_ID | typeof VOICE_SLOT_ID

export type NimiCompanionTab = 'guide' | 'media' | 'journal'

export type NimiCompanionMode = 'hint' | 'translate' | 'command' | 'recap' | 'ask'

export type HintLevel = 'gentle' | 'clue' | 'step'

export type SceneArtStyle = 'bookplate' | 'painterly' | 'woodcut' | 'watercolor'

export type SceneArtAspectRatio = '16:9' | '4:3' | '1:1'

export interface NimiSessionViewState {
  readonly shellReady: boolean
  readonly connected: boolean
  readonly viewKey: string | null
  readonly displayName: string | null
  readonly companionSlot: NimiShellSlotState | null
  readonly companionSlotReady: boolean
  readonly artSlot: NimiShellSlotState | null
  readonly artSlotReady: boolean
  readonly voiceSlot: NimiShellSlotState | null
  readonly voiceSlotReady: boolean
}

export interface TranscriptSnapshot {
  readonly storyTitle: string
  readonly storyKey: string
  readonly statusBar: string
  readonly recentText: string
  readonly latestPassage: string
  readonly hasLiveStory: boolean
  readonly hasLineInput: boolean
  readonly lineCount: number
  readonly source: 'live' | 'custom' | 'empty'
}

export interface AdventureJournalEntry {
  readonly id: string
  readonly storyKey: string
  readonly storyTitle: string
  readonly location: string
  readonly exits: string
  readonly notes: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ParchmentSavedFileRecord {
  readonly path: string
  readonly encodedData: string
  readonly atime: number
  readonly mtime: number
  readonly approxBytes: number
}

export interface NimiSyncSaveManifestEntry {
  readonly path: string
  readonly atime: number
  readonly mtime: number
  readonly approxBytes: number
  readonly inlineEncodedData?: string
  readonly assetRelativePath?: string
}

export interface NimiSyncBundleV1 {
  readonly format: 'parchment.nimi-sync/v1'
  readonly updatedAt: string
  readonly journalEntries: readonly AdventureJournalEntry[]
  readonly savedFiles: readonly NimiSyncSaveManifestEntry[]
}

export interface NimiSyncMetaV1 {
  readonly format: 'parchment.nimi-sync-meta/v1'
  readonly updatedAt: string
  readonly storageKind: 'json' | 'asset'
  readonly bundlePath: string
  readonly journalCount: number
  readonly saveFileCount: number
  readonly spilledAssetCount: number
  readonly sizeBytes: number
}
