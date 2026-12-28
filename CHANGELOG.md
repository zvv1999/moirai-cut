# Changelog

All notable Moirai Cut changes are documented here. The repository is in developer
preview and follows semantic versioning for public release artifacts; project
schema and Agent surfaces may still change with migration notes.

## 0.13.0 — 2026-12-28

- Share shot boundaries, four-frame observations and catalog results across
  the library, moirai-audible 6.6.0 and automatic editing. Import a folder
  independently or start an edit with a folder and a reference project.
- Keep SKU evidence and time-range reviews separate from visual observations.
  Check revisions before reuse and preserve manually edited shots.
- Check the selected release IDs against packaged media and measure the timing
  of narration against the exported tracks. Preserve reviews when resuming a cut.
- Upgrade the app and Skill together. Keep older batch directories for reference
  and start new edits from the source folder.
- Explore the updated README with an eight-second camera sample, a shot search
  walkthrough, a Coding Video example and a timeline architecture diagram.

## 0.12.2 — 2026-12-27

- Connect source media, reviewed shot ranges, SKU evidence, reusable editing
  rules and production history to the existing Moirai library and timeline.
- Use the moirai-audible 6.5.2 Skill with a footage folder and a reference
  project to create a reference cut, a locked-shot variation and a new script.
- Screen actual shot ranges for overlays and near duplicates, check narration
  against product evidence, and split captions on spoken phrases.
- Keep timing, editable text, clip speeds and separate audio in Jianying
  handoffs. Preserve the original files and report gaps in usable footage.
- Refresh audited dependencies and document the macOS build inputs.

## 0.8.0 — 2026-10-26

Editable project bundles and evidence-based video Agent review.

### Added

- Jianying and CapCut draft bundles, Premiere/Resolve XML and Final Cut Pro
  FCPXML bundles with source media, subtitles and conversion reports.
- Local draft installation with independent directories and rewritten media
  paths. Existing revision-bound FCPXML export remains available.
- Rust-owned composite/source sampling, audio energy and onset analysis, and
  structured review decisions shared through MCP.
- Codex full review sends rendered evidence back to the model, allows one
  targeted repair, then checks a fresh project revision and new frames.

### Fixed

- Media display names no longer change the imported file extension or MIME type.
- Jianying portrait text sizing and mono audio gain match the tested timeline
  more closely; conversion reports explain remaining differences.
- Background frame inspection restores the preview to the current playhead.
- Native helper startup supports Cargo installed through PATH or CARGO_HOME,
  including Homebrew installations and Windows executable names.
- Footage labels and lineage remain available to the Agent media catalog.
- Upgrade Next.js, MCP SDK, Zod and vulnerable transitive dependencies; retire
  the archive-extraction audit exception and require an unfiltered clean audit.

### Compatibility and validation

- Existing projects require no schema migration. Unsupported target effects
  may become rendered media and are listed in the conversion report.
- Jianying 11.1.0 on macOS was tested with a real 12-second vertical project.
  Native import acceptance for other target editors remains outstanding.
- Claude shares the improved inspection/audio tools and instructions; the
  automatic host-driven review loop is currently Codex-only. Live model repair
  and multi-round creator acceptance remain outstanding.
- This source update includes prebuilt helper paths for production images;
  development can build the helpers with Rust/Cargo on first use.

## 0.7.0 — 2026-09-15

Shared NAS footage coordination with local Rust edge workers.

### Added

- NAS Docker deployment owns shared SQLite, media, labels, lineage and task state.
- Local Rust workers prepare proxies, analyze/tag footage and render reviewed clips.
  Video model input remains fixed at 720p; model credentials stay on each worker.
- Leases, heartbeats, expired-task reassignment, revision checks, resumable media
  transfer and idempotent completion receipts protect concurrent team processing.
- `setup:team`, configuration templates and a detailed Chinese onboarding guide:
  [Team setup](docs/team-onboarding.md).

### Fixed

- A library has one database owner; network-mounted SQLite and a second owner
  are rejected. Clients access the NAS API through an encrypted connection.
- Team workbench labels distinguish shared storage from local computation.

### Compatibility and limitations

- Standalone local mode remains available without NAS. Existing shared-library
  databases must be backed up and their old owner stopped before migration.
- Team mode requires an online coordinator and currently uses full-access team
  tokens, without individual roles. On-demand preview and probing still partly
  run on the NAS. Cache eviction and offline write reconciliation are not included.
- This release distributes source, not signed desktop installers. Rust, Bun,
  Node.js, FFmpeg/ffprobe and a compatible video model are needed as documented.

## 0.6.0 — 2026-09-14

Reviewed product-footage workflows and isolated local or NAS libraries.

### Added

- Multiple footage libraries with durable identities, directory isolation,
  snapshots and per-library records for local folders and NAS mounts.
- Product-reference matching, configurable category labels, per-label evidence
  and selectable suggestions from re-analysis.
- Live source preview controls for trim, rotation, mirroring, manual color,
  adaptive LUT and animated zoom.

### Changed

- Direct uploads stay as one full-length clip for tagging, while raw footage
  produces one continuous proposal for human review.
- Confirming labels queues preparation once, retains earlier published versions
  and preserves source, shot and release lineage when importing into the editor.
- Large previews stream from the source with source-time trim and scrub bounds
  instead of transcoding the selected segment into browser memory.

### Fixed

- Libraries with existing records now refuse an offline directory switch until
  their identity and snapshot can be persisted; empty legacy libraries can
  select their first directory normally.
- Atomic metadata and snapshot replacement now works safely on Windows and
  flushes writable file handles before replacement.
- Preview replay, trim boundaries and zoom timing now follow source time.

### Compatibility and migration

- Existing 0.5.0 footage records are associated with their configured directory
  when switching libraries for the first time. Reconnect an offline directory
  that already contains records before switching so its identity and snapshot
  can be persisted.
- Existing published versions and editor lineage remain available. Each library
  keeps its own local records and writes a marker and snapshot beneath its root.
- Adaptive LUT generation requires the optional Image-Adaptive-3DLUT runtime and
  its license; the remaining preview and color controls work without it.
- This remains a local-first Public Preview and source release. It does not add
  team authentication or multi-user hosting.

## 0.5.0 — 2026-09-10

Local product footage library and optional team synchronization.

### Added

- Drag-and-drop product video ingestion, fixed 720p model proxies, AI shot
  proposals and tags, human review, and verified local publication.
- Rust-owned durable processing queues and optional background NAS sync for
  original media, published clips, labels and immutable version metadata.
- Editor imports with source/shot/release lineage, versioned label snapshots,
  and reverse lookup of project and timeline references.
- First-start NAS and LLM configuration prompts, private endpoint storage,
  media-tool checks and automatic native service startup.

### Changed

- NAS is optional and cannot block local editing or publication. Sync retries
  preserve the exact approved media and metadata snapshot.
- Updated vulnerable dependency versions, including Next.js 16.3.3. One
  unpatched transitive adm-zip advisory has a documented, scoped exception in
  `docs/security-release-exceptions.md`; unfiltered audit evidence is retained.

### Compatibility and migration

- Run `bun run setup:local` with Bun, Rust and FFmpeg installed. Existing
  configuration is preserved; `bun run setup:footage` reopens configuration.
- Existing library records remain usable. NAS synchronization defaults off.
  Enable file-backed editor projects for persistent reverse lineage lookup;
  browser-private projects require export/migration before switching storage.
- Automatic analysis requires a video-capable Chat Completions endpoint.
  This release does not provide team authentication or multi-user hosting.

## 0.4.0 — 2026-08-14

Open-timeline handoff update for the public preview.

### Added

- A Rust-owned FCPXML 1.10 adapter that preserves supported timeline structure
  and emits a structured compatibility, omission and media-relink report.
- A revision-bound Web export panel and HTTP API, plus an MCP
  `export_fcpxml` tool that reuses the same Rust conversion path.
- A packaged `moirai-interchange` CLI in the production container and an Ubuntu
  HTTP smoke test that generates and downloads both handoff artifacts.

### Changed

- FCPXML publication now uses content-fingerprinted immutable names and, when a
  scene is explicitly selected, a scene identity suffix; identical retries are
  idempotent and changed output never overwrites an older XML/report pair.
- Project saves, deletes and interchange exports share the same per-project
  single-process lock, with revision revalidation immediately before publishing.
- Release metadata, the MCP handshake, public docs and tag verification are now
  locked to and automatically checked against `0.4.0`.

### Fixed

- Preserved Moirai's overlay z-order when mapping visible layers to FCPXML lanes.
- Removed false loss warnings for built-in default parameters and added explicit
  reporting for muted audio and omitted group/link relationships.
- Stopped inventing audio channel and sample-rate metadata that the media index
  does not know.
- Rejected compound clips and transitions instead of producing a successful but
  content-changing handoff; split compounds and remove transitions before export.
- Rejected invalid XML 1.0 characters, malformed native-runtime envelopes, stale
  saves and damaged project JSON with stable error codes.
- Wrapped projects in the standard FCPXML `library` hierarchy required by the
  locally verified Jianying 11.1.0 importer, and excluded hidden content from
  timing, media relinking, audio/solo semantics and sequence-length calculation.
- Made the timeline snapping switch consistent for playhead scrubbing, clip moves
  and trims; clip edits now snap to bookmarks, constrained edits clear stale snap
  guides, and drag previews reflect the timing that will actually be committed.

### Compatibility and migration

- Existing Moirai Cut project documents require no schema migration.
- This is a one-way FCPXML handoff, not a Jianying/CapCut private draft and not a
  lossless round trip. Text, effects, masks, animation, retime and other unsupported
  semantics remain listed in the sidecar report.
- A macOS Jianying 11.1.0 short-project import verified the main cuts and gap,
  overlay order, independent audio and media relinking; other versions remain a
  version-specific compatibility target rather than a blanket support promise.
- The export service requires a local or single-machine server with project-file
  access and the native interchange runtime; pure browser and serverless targets
  cannot run it.

## 0.1.2 — 2026-08-03

Agent interoperability and motion-design update for the developer preview.

### Added

- Configurable Codex and Claude providers with local-account reuse, custom
  compatible endpoints and dynamically discovered model choices.
- A readable, continuously updating Agent process feed that preserves native
  Provider reasoning, tool activity, retries and completion states.
- The built-in `moirai-cut-motion-design` Skill for editable cinematic captions,
  chapter cards and MG keyframe animation with representative-frame quality checks.

### Changed

- Provider conversations now remain continuous after initialization instead of
  starting a new runtime session for every message.
- Agent setup, model switching and endpoint configuration use one shared local
  settings flow across Codex and Claude.
- System and privacy documentation now explains custom endpoints, local credential
  storage and the project context sent to an Agent.

### Fixed

- Prevented unfinished IME composition from being submitted when Enter is pressed.
- Improved cancellation, retry visibility and cleanup for Claude browser streams.
- Refreshed custom Codex hosts after configuration changes and reduced repeated MCP
  startup work on the interactive path.

### Compatibility and migration

- Existing local Codex and Claude logins continue to work without re-authentication.
- Existing projects require no schema migration for this release.

## 0.1.1 — 2026-08-03

Public-source hygiene patch for the developer preview.

### Changed

- Removed private acceptance ledgers, one-time launch checklists, project-specific
  audit notes and unfinished experience reports from the public source tree.
- Moved public planning to GitHub Issues and kept reproducible verification in
  GitHub Actions and release artifacts instead of committing generated reports.
- Aligned repository, Web, MCP and experimental desktop version metadata for the
  patch release.

### Fixed

- Removed a README link to an acceptance report that is intentionally excluded
  from public source snapshots.
- Replaced the internal name-search record with the stable public trademark and
  non-affiliation policy.

## 0.1.0 — 2026-08-02

First Moirai Cut developer-preview release, derived from OpenCut Classic.

### Added

- Human-Agent editing workbench with timeline, media-library and range context.
- Shared Codex App Server task and event channel for browser/App continuation.
- Codex and Claude environment discovery, guided MCP installation and local
  account reuse.
- Moirai Cut MCP project read/write tools, scene-aware temporal frame inspection,
  media catalog JSON, revision guards and editor presence.
- Jianying-inspired Chinese editing UI, inspector, keyframes, speed,
  adjustments, audio, subtitles and export workflows.
- Runtime codec probing, proxy jobs, browser delivery and FFmpeg delivery
  presets with original-media final export.
- First-run consent before selected project context or sampled frames are sent
  to an external Agent provider.
- Reproducible public-source snapshot, checksum, CycloneDX SBOM, dependency
  audit and release-readiness workflow.

### Changed

- Public product identity is Moirai Cut with an original visual system and
  synthetic, privacy-safe campaign media.
- Local development is account-free and analytics is disabled unless a
  deployment operator explicitly configures it.
- Rust, Bun and major release tooling versions are pinned for repeatable CI.

### Compatibility and migration

- `OPENCUT_*` environment variables, `opencut://`, `.opencut`, the `opencut`
  MCP registration and `opencut-wasm` remain stable compatibility identifiers.
- New installs may use `MOIRAI_PROJECTS_DIR`; the transitional
  `HOLOCUT_PROJECTS_DIR` and `ONECUT_PROJECTS_DIR` aliases plus old project
  directories continue to be discovered.
- No automatic project rewrite is required for this preview. Back up projects
  before testing pre-release builds.

### Known limits

- Moirai Cut is the public project name but has not completed professional
  trademark clearance for commercial distribution; see
  [`TRADEMARKS.md`](TRADEMARKS.md).
- Browser release qualification currently targets Chromium-family browsers.
- HDR preview is tone-mapped to SDR; the editor is not yet an end-to-end HDR
  grading environment.
- The GPUI desktop shell remains experimental.
