# Parchment

Parchment is a classic Interactive Fiction player for Nimi Desktop and Hosted Web, supporting Z-Machine (`.z3`, `.z4`, `.z5`, `.z8`, `.zblorb`), Glulx (`.ulx`, `.gblorb`), TADS 2/3 (`.gam`, `.t3`), Hugo (`.hex`), and ADRIFT 4 (`.taf`) storyfiles. Open any local storyfile or story URL immediately in Guest Preview mode with local browser saves, or expand the collapsible **Nimi Story Companion** side panel for spoiler-free hints, bilingual translation and glossary notes, natural-language parser command help, optional scene illustrations, narrator voice playback, and explicit Nimi PC adventure journal and save sync.

## First steps

1. Open Parchment and immediately click **Play Colossal Cave Adventure (Bundled Story)** to try an offline classic Z-Machine story (`advent.z5`), or click **choose a story file on your device** (or drag and drop a storyfile onto the window, or enter a story URL) to play right away—no sign-in or Nimi PC connection is required for local story playback, light/dark reading themes, or built-in browser `SAVE` / `RESTORE` files.
2. Click **Companion** in the top-right corner whenever you want help while reading. The side panel reads your live story transcript without disturbing Parchment's classic prompt focus or keyboard input.
3. Inside the Companion drawer, use **Spoiler-Free Hint**, **Translate & Glossary**, **Command Helper** (turning natural-language ideas into runnable parser commands such as `examine table` with one-click Copy / Fill / Send), or **Journal & Map Recap**. Optionally generate an atmospheric illustration in **Scene & Voice**, listen to the latest passage read aloud, or back up your Adventure Journal and local saves to your Nimi PC in **Journal & Sync**.

## Models and configuration

All AI model selection and credentials are managed by Nimi Center on your Nimi PC. Parchment never asks for or stores third-party API keys.

- **AI Story Companion (`companion`, required for AI actions):** Streams spoiler-free puzzle nudges, bilingual translations and IF vocabulary glossaries, parser command suggestions, and live adventure journal/map recaps grounded on the visible transcript.
- **Scene Illustrator (`art`, optional):** Generates atmospheric illustrations of the current room or scene from the live transcript, with inline preview and PNG download.
- **Narrator Voice (`voice`, optional):** Synthesizes spoken narration of the latest story passage via Nimi Runtime TTS with play and stop controls.

## Data handling and storage

- **Guest Preview mode (before connecting Nimi):** Story playback, Parchment's built-in `SAVE` / `RESTORE` dialog files, and your local Adventure Journal notes remain strictly in your local browser storage and are **not** synced to your Nimi PC.
- **Connected Nimi PC mode:** Use explicit **Save to Nimi PC** and **Restore from Nimi PC** actions inside the **Journal & Sync** tab to back up your Adventure Journal notes and Parchment save files to Nimi Runtime managed storage (`storage.json`, automatically spilling larger save bundles to `storage.assets`).
- **Account isolation:** Local browser journal notes and restored Nimi PC journal snapshots are kept strictly separate. Connecting or transiently losing your Nimi PC connection never interrupts your active story or wipes local notes; use explicit **Save to Nimi PC** and **Restore from Nimi PC** actions whenever you want to back up or load from Nimi PC. Signing out or revoking authorization immediately cancels active AI streams/jobs, stops audio playback, and clears private Nimi PC in-memory caches.

## Known limitations

- **Storyfile CORS and offline URLs:** Local storyfiles uploaded from your device work completely offline. Loading remote story URLs depends on network availability and the remote host's CORS policy or proxy reachability.
- **Active-session AI operations:** Streaming companion responses, scene illustration jobs, and narrator voice synthesis run in the active window session; closing or reloading cancels in-flight operations cleanly.
- **Carrier storage partitions:** Nimi Desktop (`managed-web`) and Hosted Web (`web`) maintain separate Nimi Runtime app storage partitions. Parchment's built-in File Dialog also lets you download individual `.glksave` and `.txt` files directly.

## Help and source

- Nimi adaptation repository: https://github.com/nimiplatform/parchment
- Issue tracker and support: https://github.com/nimiplatform/parchment/issues
- Upstream project (MIT): https://github.com/curiousdannii/parchment
- Interactive Fiction Database (storyfiles): https://ifdb.org/
