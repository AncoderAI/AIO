# Repository Guidelines

## Desktop Platform

- AIO has migrated to Tauri. Use Tauri for desktop development, debugging, UI verification, builds, and packaging.
- Leave Electron-specific code, tests, and packaging untouched unless the user explicitly requests Electron work. Some modules under `electron/main/` are imported by the Tauri workbench service. Treat those modules as shared code and verify changes through Tauri.

## Project Bot

Before each Project Bot change, read both `docs/project-bot/ARCHITECTURE.md` and `docs/project-bot/FEATURES.md`. Prefer a Skill using existing tools for reusable workflows. Keep enforcement in the host. Update both local documents in the same iteration with validation and unchanged boundaries. Keep them out of Git. If missing, use the local AIO docs/project-bot archive or reconstruct from source. Keep runtime skills under research/tauri-spike/project-bot/skills/.

## Project Structure

- `src/` contains the React and TypeScript workbench. Put UI in `src/components/`, React state and effects in `src/hooks/`, and shared logic and API types in `src/lib/` and `src/types/`.
- `electron/main/` contains desktop services shared with the Tauri workbench. `electron/preload/` exposes the Electron renderer bridge.
- `research/tauri-spike/` contains the AIO Tauri desktop app, the Rust host in `src-tauri/`, and the bundled Node workbench service. Update the matching bridge when a renderer API changes.
- `assets/` and `public/` contain packaged and web assets. Tests live in `tests/backend/`, `tests/frontend/`, `tests/unit/`, and `tests/e2e/`.

## Develop, Build, and Test

Use Node.js 24.15.0 or newer and npm 12.0.2 or newer. Install dependencies with `npm ci`.

- Follow `research/tauri-spike/README.md` to build and run the Tauri app. Use `npm run typecheck` for the shared TypeScript checks.
- `npm run check` runs Biome lint and formatting checks.
- `npm test` runs Vitest. Run a focused suite with `npm test -- tests/frontend/app-shortcuts.test.ts`. Use `npm run test:coverage` to check the V8 coverage thresholds in `vitest.config.ts`.
- For AIO Windows packaging and WebView2 smoke tests, follow the `verify-windows.ps1` instructions in `research/tauri-spike/README.md`.

### Windows Tauri Delivery

- Every final Windows Tauri delivery goes directly under `D:\Github\Ancoder\AIO\release`. Do not create timestamped or per-run delivery subdirectories.
- As soon as a task's code changes are ready, start Windows Tauri packaging using `research/tauri-spike/windows-packaging.md`. Publish the trial installer, portable executable, and SHA-256 manifest to `release` as soon as they are available. Notify the user immediately with links so they can try the build while verification continues.
- After notifying the user, run the relevant verification and fix any issues it finds. Once verification passes, package the final version from the verified source, publish it to `release`, and report the final links and verification results.
- After final delivery, remove temporary files and build outputs this run created. Preserve pre-existing user files, dependencies, and shared caches.

## Coding Style and Tests

Use two spaces, single quotes, and minimal semicolons in TypeScript. Use PascalCase for React components, camelCase for hooks and functions, and `*.test.ts` or `*.test.tsx` for Vitest files. Follow nearby code and run `cargo fmt` for Rust changes. Add regression coverage for changed behavior and test the desktop bridge when changing terminal or agent interactions.

## Commits and Pull Requests

Use imperative subjects prefixed with `feat:`, `fix:`, or `perf:`. Keep commits focused. In pull requests, describe the user-visible change and validation results, link related issues, and include screenshots for visible UI changes.

## Before Every Push

Save a Markdown summary of the current work and validation under `docs/record/`. Save the user's original input verbatim in a separate Markdown archive under `docs/user/`. Keep both archives local and verify that Git ignores them before pushing.
