<script lang="ts">
  import Cookies from 'js-cookie'
  import { onDestroy, onMount } from 'svelte'
  import { extractSuggestedCommands, runCompanionStream } from './companion-ai.js'
  import {
    applyParchmentSavesToLocalStorage,
    collectLocalParchmentSaves,
    createJournalEntryId,
    hasGuestImportDecision,
    loadBundleFromNimiPc,
    loadGuestJournalEntries,
    mergeJournalEntries,
    recordGuestImportDecision,
    saveBundleToNimiPc,
    saveGuestJournalEntries,
  } from './journal-storage.js'
  import { stopActiveNarrationPlayback, synthesizeAndPlayNarration } from './narrator-voice.js'
  import {
    abortAllActiveNimiOperations,
    describeBlockedResult,
    startPassiveNimiShellObserver,
  } from './runtime.js'
  import { buildSceneArtPrompt, generateSceneIllustration } from './scene-art.js'
  import {
    dispatchCommandToStory,
    readTranscriptSnapshot,
    SAMPLE_IF_EXCERPT,
  } from './transcript.js'
  import type {
    AdventureJournalEntry,
    HintLevel,
    NimiCompanionMode,
    NimiCompanionTab,
    NimiSessionViewState,
    NimiSyncMetaV1,
    ParchmentSavedFileRecord,
    SceneArtAspectRatio,
    SceneArtStyle,
    TranscriptSnapshot,
  } from './types.js'

  let drawerOpen = false
  let activeTab: NimiCompanionTab = 'guide'
  let darkTheme = false

  // Session state driven passively by <nimi-shell>
  let session: NimiSessionViewState = {
    shellReady: false,
    connected: false,
    viewKey: null,
    displayName: null,
    companionSlot: null,
    artSlot: null,
    voiceSlot: null,
    pendingGuestImport: false,
  }

  // Live transcript & optional sample excerpt
  let snapshot: TranscriptSnapshot = readTranscriptSnapshot()
  let showCustomPassageBox = false
  let customPassage = ''

  // Guide tab state (companion slot)
  let hintLevel: HintLevel = 'gentle'
  let commandIntent = ''
  let freeformQuestion = ''
  let streaming = false
  let streamOutput = ''
  let streamNotice = ''
  let streamError = ''
  let suggestedCommands: string[] = []
  let commandFeedback = ''
  let activeStreamController: AbortController | null = null

  // Scene & Voice tab state (art + voice slots)
  let artStyle: SceneArtStyle = 'bookplate'
  let artAspectRatio: SceneArtAspectRatio = '16:9'
  let artPrompt = ''
  let artPromptDirty = false
  let artGenerating = false
  let artProgressText = ''
  let artError = ''
  let artNotice = ''
  let artImageUrl: string | null = null
  let artImageMime = 'image/png'
  let activeArtController: AbortController | null = null

  let voiceLanguage = 'en-US'
  let voiceText = ''
  let voiceTextDirty = false
  let voicePlaying = false
  let voiceNotice = ''
  let voiceError = ''
  let activeVoiceController: AbortController | null = null

  // Journal & Sync tab state (guest vs account isolated)
  let guestEntries: AdventureJournalEntry[] = loadGuestJournalEntries()
  let accountEntries: AdventureJournalEntry[] = []
  let localSaves: ParchmentSavedFileRecord[] = collectLocalParchmentSaves()
  let lastSyncMeta: NimiSyncMetaV1 | null = null
  let syncBusy = false
  let syncNotice = ''
  let syncError = ''
  let restoreIncludeSaves = true

  let draftLocation = ''
  let draftExits = ''
  let draftNotes = ''

  let hydratedViewKey: string | null = null
  let stopObserver: (() => void) | null = null
  let transcriptObserver: MutationObserver | null = null
  let refreshTimer: ReturnType<typeof setTimeout> | null = null

  $: activeJournalEntries = session.connected ? accountEntries : guestEntries
  $: storyJournalEntries = activeJournalEntries.filter((entry) => entry.storyKey === snapshot.storyKey)
  $: otherJournalEntries = activeJournalEntries.filter((entry) => entry.storyKey !== snapshot.storyKey)

  $: if (typeof document !== 'undefined') {
    document.body.classList.toggle('nimi-companion-open', drawerOpen)
  }

  function revokeArtUrl() {
    if (artImageUrl) {
      URL.revokeObjectURL(artImageUrl)
      artImageUrl = null
    }
  }

  function syncThemeFromDocument() {
    if (typeof document === 'undefined') {
      return
    }
    darkTheme = document.documentElement.getAttribute('data-theme') === 'dark'
  }

  function toggleTheme() {
    darkTheme = !darkTheme
    if (typeof document !== 'undefined') {
      if (darkTheme) {
        document.documentElement.setAttribute('data-theme', 'dark')
      }
      else {
        document.documentElement.removeAttribute('data-theme')
      }
      try {
        Cookies.set('parchment_theme', darkTheme ? 'dark' : '', { expires: 365 })
      }
      catch {
        // Ignore cookie write restrictions.
      }
    }
  }

  function refreshTranscript() {
    snapshot = readTranscriptSnapshot({ customPassage })
    localSaves = collectLocalParchmentSaves()
    if (!artPromptDirty && snapshot.recentText) {
      artPrompt = buildSceneArtPrompt(snapshot, artStyle)
    }
    if (!voiceTextDirty && snapshot.latestPassage) {
      voiceText = snapshot.latestPassage
    }
  }

  function scheduleTranscriptRefresh() {
    if (refreshTimer) {
      clearTimeout(refreshTimer)
    }
    refreshTimer = setTimeout(() => {
      refreshTimer = null
      refreshTranscript()
    }, 220)
  }

  function loadSampleExcerpt() {
    customPassage = SAMPLE_IF_EXCERPT
    showCustomPassageBox = true
    artPromptDirty = false
    voiceTextDirty = false
    refreshTranscript()
  }

  function clearCustomExcerpt() {
    customPassage = ''
    artPromptDirty = false
    voiceTextDirty = false
    refreshTranscript()
  }

  function handleStyleChange() {
    if (!artPromptDirty) {
      artPrompt = buildSceneArtPrompt(snapshot, artStyle)
    }
  }

  function cancelCompanionStream() {
    activeStreamController?.abort()
    activeStreamController = null
    streaming = false
  }

  async function triggerCompanion(mode: NimiCompanionMode, userInput?: string) {
    refreshTranscript()
    cancelCompanionStream()

    const controller = new AbortController()
    activeStreamController = controller
    streaming = true
    streamOutput = ''
    streamNotice = ''
    streamError = ''
    suggestedCommands = []
    commandFeedback = ''

    const outcome = await runCompanionStream({
      mode,
      snapshot,
      hintLevel,
      userInput,
      signal: controller.signal,
      onDelta: (_delta, accumulated) => {
        streamOutput = accumulated
        suggestedCommands = extractSuggestedCommands(accumulated)
      },
    })

    if (activeStreamController === controller) {
      activeStreamController = null
      streaming = false
    }

    if (outcome.status === 'completed') {
      streamOutput = outcome.text
      suggestedCommands = extractSuggestedCommands(outcome.text)
    }
    else if (outcome.status === 'connection-required') {
      streamNotice = describeBlockedResult(outcome.blocked)
    }
    else if (outcome.status === 'cancelled') {
      if (outcome.partialText) {
        streamOutput = outcome.partialText
        suggestedCommands = extractSuggestedCommands(outcome.partialText)
      }
      streamNotice = 'Response cancelled.'
    }
    else {
      streamError = outcome.message
    }
  }

  async function copyCommand(command: string) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(command)
        commandFeedback = `Copied "${command}"`
        return
      }
    }
    catch {
      // Fall back to status notice.
    }
    commandFeedback = `Command ready: ${command}`
  }

  function fillCommand(command: string) {
    const ok = dispatchCommandToStory(command, { submit: false })
    commandFeedback = ok
      ? `Filled "${command}" into story prompt.`
      : 'No active story command prompt yet—copy the command once a story is running.'
  }

  function sendCommand(command: string) {
    const ok = dispatchCommandToStory(command, { submit: true })
    if (ok) {
      commandFeedback = `Sent "${command}" to Parchment.`
      scheduleTranscriptRefresh()
    }
    else {
      commandFeedback = 'No active story command prompt yet—open a storyfile first.'
    }
  }

  function saveStreamToJournal() {
    const text = streamOutput.trim()
    if (!text) {
      return
    }
    const now = new Date().toISOString()
    const entry: AdventureJournalEntry = {
      id: createJournalEntryId(),
      storyKey: snapshot.storyKey,
      storyTitle: snapshot.storyTitle,
      location: snapshot.statusBar.split('\n')[0]?.trim() || 'Current Scene',
      exits: '',
      notes: text,
      createdAt: now,
      updatedAt: now,
    }
    addJournalEntry(entry)
    activeTab = 'journal'
    syncNotice = session.connected
      ? 'Added to your account journal (click Save to Nimi PC to back up).'
      : 'Saved to local Guest Journal (not synced to Nimi PC).'
  }

  function cancelArtJob() {
    activeArtController?.abort()
    activeArtController = null
    artGenerating = false
    artProgressText = ''
  }

  async function runSceneIllustration() {
    refreshTranscript()
    if (!artPrompt.trim()) {
      artPrompt = buildSceneArtPrompt(snapshot, artStyle)
    }

    cancelArtJob()
    const controller = new AbortController()
    activeArtController = controller
    artGenerating = true
    artProgressText = 'Submitting scene illustration job…'
    artError = ''
    artNotice = ''

    const outcome = await generateSceneIllustration({
      prompt: artPrompt,
      style: artStyle,
      aspectRatio: artAspectRatio,
      signal: controller.signal,
      onProgress: (progress) => {
        if (progress.totalSteps > 0) {
          artProgressText = `${progress.status} (${progress.currentStep}/${progress.totalSteps})`
        }
        else if (progress.progressPercent > 0) {
          artProgressText = `${progress.status} (${Math.round(progress.progressPercent)}%)`
        }
        else {
          artProgressText = `${progress.status}…`
        }
      },
    })

    if (activeArtController === controller) {
      activeArtController = null
      artGenerating = false
      artProgressText = ''
    }

    if (outcome.status === 'completed') {
      revokeArtUrl()
      const copied = new Uint8Array(outcome.bytes.byteLength)
      copied.set(outcome.bytes)
      const blob = new Blob([copied.buffer], { type: outcome.mimeType || 'image/png' })
      artImageUrl = URL.createObjectURL(blob)
      artImageMime = outcome.mimeType || 'image/png'
    }
    else if (outcome.status === 'connection-required') {
      artNotice = describeBlockedResult(outcome.blocked, 'Scene Illustrator')
    }
    else if (outcome.status === 'cancelled') {
      artNotice = 'Scene illustration cancelled.'
    }
    else {
      artError = outcome.message
    }
  }

  function downloadIllustration() {
    if (!artImageUrl) {
      return
    }
    const ext = artImageMime.includes('jpeg') ? 'jpg' : artImageMime.includes('webp') ? 'webp' : 'png'
    const link = document.createElement('a')
    link.href = artImageUrl
    link.download = `${snapshot.storyKey || 'parchment'}-scene.${ext}`
    document.body.appendChild(link)
    link.click()
    link.remove()
  }

  function stopNarration() {
    activeVoiceController?.abort()
    activeVoiceController = null
    stopActiveNarrationPlayback()
    voicePlaying = false
  }

  async function playNarration() {
    refreshTranscript()
    const textToRead = (voiceText.trim() || snapshot.latestPassage || snapshot.recentText).trim()
    if (!textToRead) {
      voiceError = 'No story passage to read aloud yet. Load a story or use the sample excerpt.'
      return
    }

    stopNarration()
    const controller = new AbortController()
    activeVoiceController = controller
    voicePlaying = true
    voiceError = ''
    voiceNotice = ''

    const outcome = await synthesizeAndPlayNarration({
      text: textToRead,
      language: voiceLanguage,
      signal: controller.signal,
    })

    if (activeVoiceController === controller) {
      activeVoiceController = null
      voicePlaying = false
    }

    if (outcome.status === 'connection-required') {
      voiceNotice = describeBlockedResult(outcome.blocked, 'Narrator Voice')
    }
    else if (outcome.status === 'cancelled') {
      voiceNotice = 'Narration stopped.'
    }
    else if (outcome.status === 'failed') {
      voiceError = outcome.message
    }
  }

  function addJournalEntry(entry: AdventureJournalEntry) {
    if (session.connected) {
      accountEntries = [entry, ...accountEntries]
    }
    else {
      guestEntries = [entry, ...guestEntries]
      saveGuestJournalEntries(guestEntries)
    }
  }

  function handleAddManualNote() {
    if (!draftLocation.trim() && !draftExits.trim() && !draftNotes.trim()) {
      return
    }
    const now = new Date().toISOString()
    addJournalEntry({
      id: createJournalEntryId(),
      storyKey: snapshot.storyKey,
      storyTitle: snapshot.storyTitle,
      location: draftLocation.trim(),
      exits: draftExits.trim(),
      notes: draftNotes.trim(),
      createdAt: now,
      updatedAt: now,
    })
    draftLocation = ''
    draftExits = ''
    draftNotes = ''
    syncError = ''
    syncNotice = session.connected
      ? 'Entry added in memory. Click Save to Nimi PC to confirm backup.'
      : 'Entry saved locally in Guest Preview mode (not synced to Nimi PC).'
  }

  function deleteJournalEntry(id: string) {
    if (session.connected) {
      accountEntries = accountEntries.filter((entry) => entry.id !== id)
    }
    else {
      guestEntries = guestEntries.filter((entry) => entry.id !== id)
      saveGuestJournalEntries(guestEntries)
    }
  }

  function handleImportGuestJournal() {
    if (!session.viewKey) {
      return
    }
    accountEntries = mergeJournalEntries(accountEntries, guestEntries)
    recordGuestImportDecision(session.viewKey, 'imported')
    session = { ...session, pendingGuestImport: false }
    syncNotice = `Imported ${guestEntries.length} guest note(s) into this session. Click Save to Nimi PC to persist.`
  }

  function handleKeepGuestSeparate() {
    if (!session.viewKey) {
      return
    }
    recordGuestImportDecision(session.viewKey, 'kept-separate')
    session = { ...session, pendingGuestImport: false }
    syncNotice = 'Guest notes kept separate in local browser storage.'
  }

  async function handleSaveToNimiPc() {
    localSaves = collectLocalParchmentSaves()
    syncBusy = true
    syncNotice = ''
    syncError = ''

    const result = await saveBundleToNimiPc({
      journalEntries: session.connected ? accountEntries : guestEntries,
      savedFiles: localSaves,
    })

    syncBusy = false

    if (result.status === 'saved') {
      lastSyncMeta = result.meta
      const kindLabel =
        result.meta.storageKind === 'asset' || result.meta.spilledAssetCount > 0
          ? 'JSON + Assets'
          : 'JSON'
      syncNotice = `Confirmed backup to Nimi PC (${result.meta.journalCount} note(s), ${result.meta.saveFileCount} save file(s), ${kindLabel}).`
    }
    else if (result.status === 'connection-required') {
      syncNotice = describeBlockedResult(result.blocked, 'Nimi PC Journal & Save Sync')
    }
    else {
      syncError = result.message
    }
  }

  async function handleRestoreFromNimiPc() {
    syncBusy = true
    syncNotice = ''
    syncError = ''

    const result = await loadBundleFromNimiPc({
      includeSaveBlobs: restoreIncludeSaves,
    })

    syncBusy = false

    if (result.status === 'loaded') {
      accountEntries = result.journalEntries
      lastSyncMeta = result.meta
      let restoredSaves = 0
      if (restoreIncludeSaves && result.savedFiles.length > 0) {
        restoredSaves = applyParchmentSavesToLocalStorage(result.savedFiles)
        localSaves = collectLocalParchmentSaves()
      }
      syncNotice = `Restored ${result.journalEntries.length} note(s)${restoreIncludeSaves ? ` and ${restoredSaves} Parchment save file(s)` : ''} from Nimi PC.`
    }
    else if (result.status === 'empty') {
      syncNotice = 'No Parchment backup found on this Nimi PC yet.'
    }
    else if (result.status === 'connection-required') {
      syncNotice = describeBlockedResult(result.blocked, 'Nimi PC Journal & Save Restore')
    }
    else {
      syncError = result.message
    }
  }

  function formatBytes(bytes: number): string {
    if (bytes < 1024) {
      return `${bytes} B`
    }
    if (bytes < 1024 * 1024) {
      return `${(bytes / 1024).toFixed(1)} KiB`
    }
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
  }

  onMount(() => {
    syncThemeFromDocument()
    refreshTranscript()

    // Passive lifecycle bridge for <nimi-shell> (never calls requireNimiRuntime({ silent: false }))
    stopObserver = startPassiveNimiShellObserver({
      onStateChange: (nextState) => {
        const pendingGuestImport =
          nextState.connected &&
          nextState.viewKey !== null &&
          guestEntries.length > 0 &&
          !hasGuestImportDecision(nextState.viewKey)
        session = {
          ...nextState,
          pendingGuestImport,
        }
      },
      onAccountConnected: (viewKey) => {
        if (hydratedViewKey === viewKey) {
          return
        }
        hydratedViewKey = viewKey
        accountEntries = []
        lastSyncMeta = null

        // Passively hydrate account journal metadata & notes into isolated memory.
        // Never overwrites guest localStorage or local Parchment save files automatically!
        void loadBundleFromNimiPc({ silent: true, includeSaveBlobs: false }).then((result) => {
          if (hydratedViewKey !== viewKey) {
            return
          }
          if (result.status === 'loaded') {
            accountEntries = result.journalEntries
            lastSyncMeta = result.meta
          }
        })
      },
      onScopeCleared: () => {
        hydratedViewKey = null
        cancelCompanionStream()
        cancelArtJob()
        stopNarration()
        revokeArtUrl()
        accountEntries = []
        lastSyncMeta = null
        streamOutput = ''
        suggestedCommands = []
        streamNotice = ''
        artNotice = ''
        voiceNotice = ''
        syncNotice = ''
        syncError = ''
      },
    })

    const windowport = document.getElementById('windowport')
    if (windowport && typeof MutationObserver !== 'undefined') {
      transcriptObserver = new MutationObserver(() => {
        scheduleTranscriptRefresh()
      })
      transcriptObserver.observe(windowport, {
        childList: true,
        subtree: true,
        characterData: true,
      })
    }
  })

  onDestroy(() => {
    stopObserver?.()
    transcriptObserver?.disconnect()
    if (refreshTimer) {
      clearTimeout(refreshTimer)
    }
    abortAllActiveNimiOperations()
    stopActiveNarrationPlayback()
    revokeArtUrl()
    if (typeof document !== 'undefined') {
      document.body.classList.remove('nimi-companion-open')
    }
  })
</script>

<!-- Floating top-right controls (no duplicate Nimi connection status badge; <nimi-shell> owns that) -->
<div class="nimi-top-controls" class:hidden={drawerOpen}>
  <button
    type="button"
    class="nimi-icon-pill"
    aria-label={darkTheme ? 'Switch to light reading theme' : 'Switch to dark reading theme'}
    title={darkTheme ? 'Light theme' : 'Dark theme'}
    on:click={toggleTheme}
  >
    {darkTheme ? '☀' : '☾'}
  </button>
  <button
    type="button"
    class="nimi-companion-toggle"
    aria-expanded={drawerOpen}
    aria-controls="nimi-companion-drawer"
    on:click={() => {
      drawerOpen = true
      refreshTranscript()
    }}
  >
    <span class="nimi-sparkle" aria-hidden="true">✦</span>
    <span>Companion</span>
  </button>
</div>

<!-- Collapsible Nimi Story Companion side drawer -->
{#if drawerOpen}
  <aside
    id="nimi-companion-drawer"
    class="nimi-drawer"
    aria-label="Nimi Story Companion"
  >
    <header class="nimi-drawer-header">
      <div class="nimi-drawer-title-group">
        <span class="nimi-sparkle" aria-hidden="true">✦</span>
        <div>
          <h2>Story Companion</h2>
          <p class="nimi-subtitle" title={snapshot.storyTitle}>
            {#if snapshot.source === 'live'}
              Live · {snapshot.storyTitle}
            {:else if snapshot.source === 'custom'}
              Preview excerpt · {snapshot.storyTitle}
            {:else}
              No story loaded yet
            {/if}
          </p>
        </div>
      </div>
      <div class="nimi-header-actions">
        <button
          type="button"
          class="nimi-ghost-btn"
          title={darkTheme ? 'Switch to light theme' : 'Switch to dark theme'}
          aria-label={darkTheme ? 'Switch to light theme' : 'Switch to dark theme'}
          on:click={toggleTheme}
        >
          {darkTheme ? '☀' : '☾'}
        </button>
        <button
          type="button"
          class="nimi-ghost-btn"
          title="Refresh transcript from Parchment"
          aria-label="Refresh transcript"
          on:click={refreshTranscript}
        >
          ↻
        </button>
        <button
          type="button"
          class="nimi-ghost-btn"
          title="Close Companion"
          aria-label="Close Companion"
          on:click={() => {
            drawerOpen = false
          }}
        >
          ✕
        </button>
      </div>
    </header>

    {#if session.pendingGuestImport}
      <div class="nimi-import-banner" role="region" aria-label="Guest journal import">
        <p>
          You have <strong>{guestEntries.length}</strong> local guest journal note(s). Import them into your connected Nimi account?
        </p>
        <div class="nimi-inline-actions">
          <button type="button" class="nimi-primary-btn small" on:click={handleImportGuestJournal}>
            Import to Account
          </button>
          <button type="button" class="nimi-secondary-btn small" on:click={handleKeepGuestSeparate}>
            Keep Separate
          </button>
        </div>
      </div>
    {/if}

    <div class="nimi-tabs" role="tablist" aria-label="Companion sections">
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === 'guide'}
        class:active={activeTab === 'guide'}
        on:click={() => (activeTab = 'guide')}
      >
        Guide
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === 'media'}
        class:active={activeTab === 'media'}
        on:click={() => {
          activeTab = 'media'
          refreshTranscript()
        }}
      >
        Scene &amp; Voice
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === 'journal'}
        class:active={activeTab === 'journal'}
        on:click={() => {
          activeTab = 'journal'
          refreshTranscript()
        }}
      >
        Journal &amp; Sync
      </button>
    </div>

    <div class="nimi-drawer-body">
      {#if activeTab === 'guide'}
        <section class="nimi-card">
          <div class="nimi-slot-row">
            <span class="nimi-label">Companion Model</span>
            <nimi-model-pill slot-id="companion"></nimi-model-pill>
          </div>

          <div class="nimi-context-bar">
            <span class="nimi-muted">
              {#if snapshot.source === 'live'}
                Grounded on {snapshot.lineCount} visible line(s)
              {:else if snapshot.source === 'custom'}
                Using custom / sample preview excerpt
              {:else}
                Open a storyfile on the left, or load a sample excerpt to try AI tools.
              {/if}
            </span>
            {#if snapshot.source !== 'live'}
              <div class="nimi-inline-actions">
                <button type="button" class="nimi-link-btn" on:click={loadSampleExcerpt}>
                  Load sample excerpt
                </button>
                <button
                  type="button"
                  class="nimi-link-btn"
                  on:click={() => (showCustomPassageBox = !showCustomPassageBox)}
                >
                  {showCustomPassageBox ? 'Hide excerpt' : 'Edit excerpt'}
                </button>
              </div>
            {/if}
          </div>

          {#if showCustomPassageBox && snapshot.source !== 'live'}
            <div class="nimi-field">
              <textarea
                rows="4"
                placeholder="Paste any interactive fiction room description here to preview hints, translation, commands, illustration, or narration…"
                bind:value={customPassage}
                on:input={() => {
                  artPromptDirty = false
                  voiceTextDirty = false
                  refreshTranscript()
                }}
              ></textarea>
              {#if customPassage}
                <button type="button" class="nimi-link-btn" on:click={clearCustomExcerpt}>Clear excerpt</button>
              {/if}
            </div>
          {/if}
        </section>

        <section class="nimi-card">
          <div class="nimi-section-head">
            <h3>Spoiler-Free Reading Tools</h3>
            <div class="nimi-pill-group" role="group" aria-label="Hint depth">
              <button
                type="button"
                class:selected={hintLevel === 'gentle'}
                on:click={() => (hintLevel = 'gentle')}
              >
                Gentle
              </button>
              <button
                type="button"
                class:selected={hintLevel === 'clue'}
                on:click={() => (hintLevel = 'clue')}
              >
                Clue
              </button>
              <button
                type="button"
                class:selected={hintLevel === 'step'}
                on:click={() => (hintLevel = 'step')}
              >
                Next Steps
              </button>
            </div>
          </div>

          <div class="nimi-action-grid">
            <button
              type="button"
              class="nimi-primary-btn"
              disabled={streaming}
              on:click={() => triggerCompanion('hint', freeformQuestion)}
            >
              Spoiler-Free Hint
            </button>
            <button
              type="button"
              class="nimi-secondary-btn"
              disabled={streaming}
              on:click={() => triggerCompanion('translate')}
            >
              Translate &amp; Glossary
            </button>
            <button
              type="button"
              class="nimi-secondary-btn"
              disabled={streaming}
              on:click={() => triggerCompanion('recap')}
            >
              Journal &amp; Map Recap
            </button>
            {#if streaming}
              <button type="button" class="nimi-danger-btn" on:click={cancelCompanionStream}>
                Stop Streaming
              </button>
            {/if}
          </div>
        </section>

        <section class="nimi-card">
          <h3>Natural Language → Parser Command</h3>
          <p class="nimi-muted">
            Describe what you want to do in Chinese or English (e.g. "看看桌子上有什么") to get runnable classic IF commands.
          </p>
          <form
            class="nimi-input-row"
            on:submit|preventDefault={() => triggerCompanion('command', commandIntent)}
          >
            <input
              type="text"
              placeholder="e.g. 看看桌子上有什么 / open the iron door"
              bind:value={commandIntent}
            />
            <button type="submit" class="nimi-primary-btn" disabled={streaming}>
              Suggest
            </button>
          </form>
        </section>

        <section class="nimi-card">
          <h3>Ask Companion</h3>
          <form
            class="nimi-input-row"
            on:submit|preventDefault={() => triggerCompanion('ask', freeformQuestion)}
          >
            <input
              type="text"
              placeholder="Ask about clues, vocabulary, or room details…"
              bind:value={freeformQuestion}
            />
            <button type="submit" class="nimi-secondary-btn" disabled={streaming}>
              Ask
            </button>
          </form>
        </section>

        {#if streamNotice}
          <div class="nimi-notice" role="status">{streamNotice}</div>
        {/if}
        {#if streamError}
          <div class="nimi-error" role="alert">{streamError}</div>
        {/if}

        {#if streamOutput || streaming}
          <section class="nimi-card nimi-output-card" aria-live="polite">
            <div class="nimi-section-head">
              <h3>{streaming ? 'Companion is thinking…' : 'Companion Response'}</h3>
              {#if streamOutput && !streaming}
                <button type="button" class="nimi-link-btn" on:click={saveStreamToJournal}>
                  + Save to Journal
                </button>
              {/if}
            </div>
            <pre class="nimi-stream-text">{streamOutput}</pre>

            {#if suggestedCommands.length > 0}
              <div class="nimi-cmd-list">
                <span class="nimi-label">Suggested Parser Commands</span>
                {#each suggestedCommands as cmd}
                  <div class="nimi-cmd-chip">
                    <code>{cmd}</code>
                    <div class="nimi-cmd-actions">
                      <button type="button" on:click={() => copyCommand(cmd)}>Copy</button>
                      {#if snapshot.hasLineInput}
                        <button type="button" on:click={() => fillCommand(cmd)}>Fill</button>
                        <button type="button" class="send" on:click={() => sendCommand(cmd)}>Send</button>
                      {/if}
                    </div>
                  </div>
                {/each}
                {#if commandFeedback}
                  <p class="nimi-muted">{commandFeedback}</p>
                {/if}
              </div>
            {/if}
          </section>
        {/if}
      {:else if activeTab === 'media'}
        <section class="nimi-card">
          <div class="nimi-slot-row">
            <span class="nimi-label">Scene Illustrator (Optional)</span>
            <nimi-model-pill slot-id="art"></nimi-model-pill>
          </div>
          <p class="nimi-muted">
            Paint an atmospheric illustration of the current room grounded on the visible story passage.
          </p>

          <div class="nimi-two-col">
            <label class="nimi-field">
              <span>Style</span>
              <select bind:value={artStyle} on:change={handleStyleChange}>
                <option value="bookplate">Engraved Bookplate</option>
                <option value="painterly">Painterly Fantasy</option>
                <option value="woodcut">Gothic Woodcut</option>
                <option value="watercolor">Ink &amp; Watercolor</option>
              </select>
            </label>
            <label class="nimi-field">
              <span>Aspect Ratio</span>
              <select bind:value={artAspectRatio}>
                <option value="16:9">16:9 Wide</option>
                <option value="4:3">4:3 Bookplate</option>
                <option value="1:1">1:1 Square</option>
              </select>
            </label>
          </div>

          <label class="nimi-field">
            <span>Scene Prompt</span>
            <textarea
              rows="4"
              placeholder="Room description prompt (auto-filled from current passage)…"
              bind:value={artPrompt}
              on:input={() => (artPromptDirty = true)}
            ></textarea>
          </label>

          <div class="nimi-inline-actions">
            <button
              type="button"
              class="nimi-primary-btn"
              disabled={artGenerating}
              on:click={runSceneIllustration}
            >
              {artGenerating ? 'Illustrating…' : 'Illustrate Current Scene'}
            </button>
            <button
              type="button"
              class="nimi-secondary-btn"
              disabled={artGenerating}
              on:click={() => {
                artPromptDirty = false
                refreshTranscript()
                artPrompt = buildSceneArtPrompt(snapshot, artStyle)
              }}
            >
              Sync from Room
            </button>
            {#if artGenerating}
              <button type="button" class="nimi-danger-btn" on:click={cancelArtJob}>
                Cancel
              </button>
            {/if}
          </div>

          {#if artProgressText}
            <p class="nimi-muted" role="status">{artProgressText}</p>
          {/if}
          {#if artNotice}
            <div class="nimi-notice" role="status">{artNotice}</div>
          {/if}
          {#if artError}
            <div class="nimi-error" role="alert">{artError}</div>
          {/if}

          {#if artImageUrl}
            <div class="nimi-art-preview">
              <img src={artImageUrl} alt="Generated scene illustration for {snapshot.storyTitle}" />
              <div class="nimi-inline-actions">
                <button type="button" class="nimi-secondary-btn small" on:click={downloadIllustration}>
                  Download Image
                </button>
              </div>
            </div>
          {/if}
        </section>

        <section class="nimi-card">
          <div class="nimi-slot-row">
            <span class="nimi-label">Narrator Voice (Optional)</span>
            <nimi-model-pill slot-id="voice"></nimi-model-pill>
          </div>
          <p class="nimi-muted">
            Synthesize spoken narration of the latest story passage via Nimi Runtime TTS.
          </p>

          <label class="nimi-field">
            <span>Language</span>
            <select bind:value={voiceLanguage}>
              <option value="en-US">English (US)</option>
              <option value="en-GB">English (UK)</option>
              <option value="zh-CN">中文 (普通话)</option>
            </select>
          </label>

          <label class="nimi-field">
            <span>Passage to Read Aloud</span>
            <textarea
              rows="4"
              placeholder="Latest story passage will appear here automatically…"
              bind:value={voiceText}
              on:input={() => (voiceTextDirty = true)}
            ></textarea>
          </label>

          <div class="nimi-inline-actions">
            {#if voicePlaying}
              <button type="button" class="nimi-danger-btn" on:click={stopNarration}>
                Stop Narration
              </button>
            {:else}
              <button type="button" class="nimi-primary-btn" on:click={playNarration}>
                Read Latest Passage
              </button>
            {/if}
            <button
              type="button"
              class="nimi-secondary-btn"
              disabled={voicePlaying}
              on:click={() => {
                voiceTextDirty = false
                refreshTranscript()
                voiceText = snapshot.latestPassage
              }}
            >
              Use Latest Passage
            </button>
          </div>

          {#if voiceNotice}
            <div class="nimi-notice" role="status">{voiceNotice}</div>
          {/if}
          {#if voiceError}
            <div class="nimi-error" role="alert">{voiceError}</div>
          {/if}
        </section>
      {:else}
        <section class="nimi-card">
          <h3>Nimi PC Journal &amp; Save Sync</h3>
          <p class="nimi-muted">
            {#if session.connected}
              Connected workspace ({session.displayName ?? 'Nimi PC'}). Use explicit Save / Restore below; large save blobs spill automatically to Nimi Runtime Assets.
            {:else}
              Guest Preview mode: notes and Parchment saves stay strictly in local browser storage and are <strong>not</strong> synced to Nimi PC until you connect and save explicitly.
            {/if}
          </p>

          <div class="nimi-stats-row">
            <div class="nimi-stat">
              <span class="nimi-stat-value">{activeJournalEntries.length}</span>
              <span class="nimi-stat-label">{session.connected ? 'Account Notes' : 'Guest Notes'}</span>
            </div>
            <div class="nimi-stat">
              <span class="nimi-stat-value">{localSaves.length}</span>
              <span class="nimi-stat-label">Local Saves</span>
            </div>
          </div>

          <label class="nimi-checkbox-row">
            <input type="checkbox" bind:checked={restoreIncludeSaves} />
            <span>Also restore Parchment save files into local browser dialog storage</span>
          </label>

          <div class="nimi-inline-actions">
            <button
              type="button"
              class="nimi-primary-btn"
              disabled={syncBusy}
              on:click={handleSaveToNimiPc}
            >
              {syncBusy ? 'Syncing…' : 'Save to Nimi PC'}
            </button>
            <button
              type="button"
              class="nimi-secondary-btn"
              disabled={syncBusy}
              on:click={handleRestoreFromNimiPc}
            >
              Restore from Nimi PC
            </button>
          </div>

          {#if lastSyncMeta}
            <p class="nimi-muted sync-meta">
              Confirmed on Nimi PC: {new Date(lastSyncMeta.updatedAt).toLocaleString()} ·
              {lastSyncMeta.journalCount} note(s), {lastSyncMeta.saveFileCount} save(s) ·
              {formatBytes(lastSyncMeta.sizeBytes)}
              ({lastSyncMeta.storageKind === 'asset' || lastSyncMeta.spilledAssetCount > 0 ? 'JSON + Assets' : 'JSON'})
            </p>
          {/if}
          {#if syncNotice}
            <div class="nimi-notice" role="status">{syncNotice}</div>
          {/if}
          {#if syncError}
            <div class="nimi-error" role="alert">{syncError}</div>
          {/if}
        </section>

        <section class="nimi-card">
          <h3>Adventure Journal · {snapshot.storyTitle}</h3>
          <form class="nimi-journal-form" on:submit|preventDefault={handleAddManualNote}>
            <input type="text" placeholder="Room / Location (e.g. Lantern Keep)" bind:value={draftLocation} />
            <input type="text" placeholder="Known exits (e.g. N: Cellar, E: Courtyard)" bind:value={draftExits} />
            <textarea rows="3" placeholder="Clues, items, puzzle hypotheses…" bind:value={draftNotes}></textarea>
            <button type="submit" class="nimi-secondary-btn">Add Journal Entry</button>
          </form>

          {#if storyJournalEntries.length === 0}
            <p class="nimi-muted">No notes for this story yet. Add a note above or save an AI recap from the Guide tab.</p>
          {:else}
            <div class="nimi-entry-list">
              {#each storyJournalEntries as entry (entry.id)}
                <article class="nimi-entry-item">
                  <div class="nimi-entry-head">
                    <strong>{entry.location || entry.storyTitle}</strong>
                    <button
                      type="button"
                      class="nimi-link-btn danger"
                      aria-label="Delete note"
                      on:click={() => deleteJournalEntry(entry.id)}
                    >
                      Delete
                    </button>
                  </div>
                  {#if entry.exits}
                    <p class="nimi-entry-exits">Exits: {entry.exits}</p>
                  {/if}
                  {#if entry.notes}
                    <pre class="nimi-entry-notes">{entry.notes}</pre>
                  {/if}
                </article>
              {/each}
            </div>
          {/if}

          {#if otherJournalEntries.length > 0}
            <details class="nimi-other-entries">
              <summary>Other stories ({otherJournalEntries.length} note(s))</summary>
              <div class="nimi-entry-list">
                {#each otherJournalEntries as entry (entry.id)}
                  <article class="nimi-entry-item">
                    <div class="nimi-entry-head">
                      <strong>{entry.storyTitle}{entry.location ? ` · ${entry.location}` : ''}</strong>
                      <button
                        type="button"
                        class="nimi-link-btn danger"
                        on:click={() => deleteJournalEntry(entry.id)}
                      >
                        Delete
                      </button>
                    </div>
                    {#if entry.notes}
                      <pre class="nimi-entry-notes">{entry.notes}</pre>
                    {/if}
                  </article>
                {/each}
              </div>
            </details>
          {/if}
        </section>

        {#if localSaves.length > 0}
          <section class="nimi-card">
            <h3>Local Parchment Save Files ({localSaves.length})</h3>
            <ul class="nimi-save-list">
              {#each localSaves as save}
                <li>
                  <code>{save.path}</code>
                  <span class="nimi-muted">{formatBytes(save.approxBytes)}</span>
                </li>
              {/each}
            </ul>
          </section>
        {/if}
      {/if}
    </div>
  </aside>
{/if}

<style>
  .nimi-top-controls {
    align-items: center;
    display: flex;
    gap: 8px;
    position: fixed;
    right: 16px;
    top: 12px;
    z-index: 900;
  }

  .nimi-top-controls.hidden {
    display: none;
  }

  .nimi-icon-pill,
  .nimi-companion-toggle {
    align-items: center;
    background: var(--nimi-parch-surface);
    border: 1px solid var(--nimi-parch-border);
    border-radius: 999px;
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.08);
    color: var(--nimi-parch-ink);
    cursor: pointer;
    display: inline-flex;
    font-family: inherit;
    font-size: 13px;
    font-weight: 600;
    gap: 6px;
    padding: 6px 12px;
    transition: border-color 0.15s ease, background 0.15s ease;
  }

  .nimi-icon-pill {
    justify-content: center;
    padding: 6px 10px;
  }

  .nimi-icon-pill:hover,
  .nimi-companion-toggle:hover {
    background: var(--nimi-parch-accent-soft);
    border-color: var(--nimi-parch-accent);
  }

  .nimi-sparkle {
    color: var(--nimi-parch-warm);
    font-size: 14px;
    line-height: 1;
  }

  .nimi-drawer {
    background: var(--nimi-parch-surface);
    border-left: 1px solid var(--nimi-parch-border);
    bottom: 0;
    box-shadow: var(--nimi-parch-shadow);
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    max-width: 100vw;
    position: fixed;
    right: 0;
    top: 0;
    width: 396px;
    z-index: 950;
  }

  .nimi-drawer-header {
    align-items: center;
    background: var(--nimi-parch-surface-alt);
    border-bottom: 1px solid var(--nimi-parch-border);
    display: flex;
    justify-content: space-between;
    padding: 12px 14px;
  }

  .nimi-drawer-title-group {
    align-items: center;
    display: flex;
    gap: 9px;
    min-width: 0;
  }

  .nimi-drawer-title-group h2 {
    font-family: Georgia, serif;
    font-size: 15.5px;
    font-weight: 600;
    margin: 0;
  }

  .nimi-subtitle {
    color: var(--nimi-parch-muted);
    font-size: 12px;
    margin: 2px 0 0;
    max-width: 225px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .nimi-header-actions {
    display: flex;
    gap: 4px;
  }

  .nimi-ghost-btn {
    background: transparent;
    border: 1px solid transparent;
    border-radius: 6px;
    color: var(--nimi-parch-ink);
    cursor: pointer;
    font-size: 14px;
    padding: 4px 8px;
  }

  .nimi-ghost-btn:hover {
    background: var(--nimi-parch-surface);
    border-color: var(--nimi-parch-border);
  }

  .nimi-import-banner {
    background: var(--nimi-parch-warm-soft);
    border-bottom: 1px solid var(--nimi-parch-border);
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 14px;
  }

  .nimi-import-banner p {
    font-size: 12.5px;
    margin: 0;
  }

  .nimi-tabs {
    background: var(--nimi-parch-surface-alt);
    border-bottom: 1px solid var(--nimi-parch-border);
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    padding: 0 8px;
  }

  .nimi-tabs button {
    background: transparent;
    border: none;
    border-bottom: 2px solid transparent;
    color: var(--nimi-parch-muted);
    cursor: pointer;
    font-family: inherit;
    font-size: 12.5px;
    font-weight: 600;
    padding: 10px 6px;
  }

  .nimi-tabs button.active {
    border-bottom-color: var(--nimi-parch-accent);
    color: var(--nimi-parch-accent);
  }

  .nimi-drawer-body {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 12px;
    overflow-y: auto;
    padding: 12px 14px 28px;
  }

  .nimi-card {
    background: var(--nimi-parch-surface-alt);
    border: 1px solid var(--nimi-parch-border);
    border-radius: 10px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px;
  }

  .nimi-card h3 {
    font-size: 13.5px;
    font-weight: 600;
    margin: 0;
  }

  .nimi-slot-row,
  .nimi-section-head {
    align-items: center;
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    justify-content: space-between;
  }

  .nimi-label {
    color: var(--nimi-parch-muted);
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.02em;
    text-transform: uppercase;
  }

  .nimi-context-bar {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .nimi-muted {
    color: var(--nimi-parch-muted);
    font-size: 12.5px;
    margin: 0;
  }

  .nimi-pill-group {
    display: inline-flex;
    gap: 4px;
  }

  .nimi-pill-group button {
    background: var(--nimi-parch-surface);
    border: 1px solid var(--nimi-parch-border);
    border-radius: 999px;
    color: var(--nimi-parch-muted);
    cursor: pointer;
    font-size: 11.5px;
    font-weight: 600;
    padding: 3px 9px;
  }

  .nimi-pill-group button.selected {
    background: var(--nimi-parch-accent-soft);
    border-color: var(--nimi-parch-accent);
    color: var(--nimi-parch-accent);
  }

  .nimi-action-grid {
    display: grid;
    gap: 8px;
    grid-template-columns: 1fr 1fr;
  }

  .nimi-inline-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .nimi-input-row {
    display: flex;
    gap: 6px;
  }

  .nimi-input-row input {
    flex: 1;
    min-width: 0;
  }

  .nimi-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .nimi-field span {
    color: var(--nimi-parch-muted);
    font-size: 12px;
    font-weight: 500;
  }

  .nimi-two-col {
    display: grid;
    gap: 8px;
    grid-template-columns: 1fr 1fr;
  }

  input[type="text"],
  textarea,
  select {
    background: var(--nimi-parch-surface);
    border: 1px solid var(--nimi-parch-border);
    border-radius: 7px;
    box-sizing: border-box;
    color: var(--nimi-parch-ink);
    font-family: inherit;
    font-size: 13px;
    padding: 7px 9px;
    width: 100%;
  }

  textarea {
    resize: vertical;
  }

  .nimi-primary-btn,
  .nimi-secondary-btn,
  .nimi-danger-btn {
    border-radius: 7px;
    cursor: pointer;
    font-family: inherit;
    font-size: 12.5px;
    font-weight: 600;
    padding: 7px 11px;
  }

  .nimi-primary-btn {
    background: var(--nimi-parch-accent);
    border: 1px solid var(--nimi-parch-accent);
    color: var(--nimi-parch-accent-fg);
  }

  .nimi-secondary-btn {
    background: var(--nimi-parch-surface);
    border: 1px solid var(--nimi-parch-border);
    color: var(--nimi-parch-ink);
  }

  .nimi-danger-btn {
    background: var(--nimi-parch-danger-soft);
    border: 1px solid var(--nimi-parch-danger);
    color: var(--nimi-parch-danger);
  }

  .nimi-primary-btn.small,
  .nimi-secondary-btn.small {
    font-size: 12px;
    padding: 5px 10px;
  }

  button:disabled {
    cursor: not-allowed;
    opacity: 0.6;
  }

  .nimi-link-btn {
    background: transparent;
    border: none;
    color: var(--nimi-parch-accent);
    cursor: pointer;
    font-family: inherit;
    font-size: 12px;
    font-weight: 600;
    padding: 0;
    text-align: left;
    text-decoration: underline;
  }

  .nimi-link-btn.danger {
    color: var(--nimi-parch-danger);
  }

  .nimi-notice {
    background: var(--nimi-parch-accent-soft);
    border: 1px solid var(--nimi-parch-accent);
    border-radius: 8px;
    color: var(--nimi-parch-ink);
    font-size: 12.5px;
    padding: 8px 10px;
  }

  .nimi-error {
    background: var(--nimi-parch-danger-soft);
    border: 1px solid var(--nimi-parch-danger);
    border-radius: 8px;
    color: var(--nimi-parch-danger);
    font-size: 12.5px;
    padding: 8px 10px;
  }

  .nimi-output-card {
    background: var(--nimi-parch-surface);
  }

  .nimi-stream-text,
  .nimi-entry-notes {
    font-family: inherit;
    font-size: 13px;
    line-height: 1.55;
    margin: 0;
    white-space: pre-wrap;
    word-break: break-word;
  }

  .nimi-cmd-list {
    border-top: 1px solid var(--nimi-parch-border);
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-top: 8px;
  }

  .nimi-cmd-chip {
    align-items: center;
    background: var(--nimi-parch-surface-alt);
    border: 1px solid var(--nimi-parch-border);
    border-radius: 7px;
    display: flex;
    gap: 8px;
    justify-content: space-between;
    padding: 6px 8px;
  }

  .nimi-cmd-chip code {
    font-family: var(--glkote-mono-family, monospace);
    font-size: 12.5px;
    font-weight: 600;
  }

  .nimi-cmd-actions {
    display: flex;
    gap: 4px;
  }

  .nimi-cmd-actions button {
    background: var(--nimi-parch-surface);
    border: 1px solid var(--nimi-parch-border);
    border-radius: 5px;
    color: var(--nimi-parch-ink);
    cursor: pointer;
    font-size: 11.5px;
    font-weight: 600;
    padding: 3px 7px;
  }

  .nimi-cmd-actions button.send {
    background: var(--nimi-parch-accent);
    border-color: var(--nimi-parch-accent);
    color: var(--nimi-parch-accent-fg);
  }

  .nimi-art-preview {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .nimi-art-preview img {
    border: 1px solid var(--nimi-parch-border);
    border-radius: 8px;
    display: block;
    max-width: 100%;
  }

  .nimi-stats-row {
    display: grid;
    gap: 8px;
    grid-template-columns: 1fr 1fr;
  }

  .nimi-stat {
    background: var(--nimi-parch-surface);
    border: 1px solid var(--nimi-parch-border);
    border-radius: 8px;
    display: flex;
    flex-direction: column;
    padding: 8px 10px;
  }

  .nimi-stat-value {
    font-size: 18px;
    font-weight: 700;
  }

  .nimi-stat-label {
    color: var(--nimi-parch-muted);
    font-size: 11.5px;
  }

  .nimi-checkbox-row {
    align-items: center;
    display: flex;
    font-size: 12.5px;
    gap: 8px;
  }

  .nimi-journal-form {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .nimi-entry-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .nimi-entry-item {
    background: var(--nimi-parch-surface);
    border: 1px solid var(--nimi-parch-border);
    border-radius: 8px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 9px 10px;
  }

  .nimi-entry-head {
    align-items: center;
    display: flex;
    gap: 8px;
    justify-content: space-between;
  }

  .nimi-entry-exits {
    color: var(--nimi-parch-warm);
    font-size: 12px;
    font-weight: 600;
    margin: 0;
  }

  .nimi-save-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .nimi-save-list li {
    align-items: center;
    background: var(--nimi-parch-surface);
    border: 1px solid var(--nimi-parch-border);
    border-radius: 6px;
    display: flex;
    font-size: 12px;
    justify-content: space-between;
    padding: 6px 8px;
  }

  .nimi-other-entries summary {
    color: var(--nimi-parch-muted);
    cursor: pointer;
    font-size: 12.5px;
    font-weight: 600;
    margin-bottom: 6px;
  }

  .sync-meta {
    border-top: 1px solid var(--nimi-parch-border);
    padding-top: 8px;
  }
</style>
