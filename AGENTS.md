# Repository Guidelines

## Project Structure

- `src/` contains the React and TypeScript workbench. Put UI in `src/components/`, React state and effects in `src/hooks/`, and shared logic and API types in `src/lib/` and `src/types/`.
- `electron/main/` contains desktop services shared with the Tauri workbench. `electron/preload/` exposes the Electron renderer bridge.
- `research/tauri-spike/` contains the AIO Tauri desktop app, the Rust host in `src-tauri/`, and the bundled Node workbench service. Update the matching bridge when a renderer API changes.
- `assets/` and `public/` contain packaged and web assets. Tests live in `tests/backend/`, `tests/frontend/`, `tests/unit/`, and `tests/e2e/`.

## Develop, Build, and Test

Use Node.js 24.15.0 or newer and npm 12.0.2 or newer. Install dependencies with `npm ci`.

- `npm run dev` starts the Electron development app. `npm run build` type-checks and bundles it.
- `npm run check` runs Biome lint and formatting checks.
- `npm test` runs Vitest. Run a focused suite with `npm test -- tests/frontend/app-shortcuts.test.ts`. Use `npm run test:coverage` to check the V8 coverage thresholds in `vitest.config.ts`.
- `npm run test:e2e` builds the app and runs Playwright. For AIO Windows packaging and WebView2 smoke tests, follow the `verify-windows.ps1` instructions in `research/tauri-spike/README.md`.

### Windows Tauri Delivery

- Every final Windows Tauri delivery goes directly under `D:\Github\Ancoder\AIO\release`. Do not create timestamped or per-run delivery subdirectories.
- After validating and copying the final artifacts, remove temporary files and build outputs created by that packaging run. Preserve pre-existing user files, dependencies, and shared caches; never treat them as run-owned cleanup targets.

## Coding Style and Tests

Use two spaces, single quotes, and minimal semicolons in TypeScript. Use PascalCase for React components, camelCase for hooks and functions, and `*.test.ts` or `*.test.tsx` for Vitest files. Follow nearby code and run `cargo fmt` for Rust changes. Add regression coverage for changed behavior and test the desktop bridge when changing terminal or agent interactions.

## Commits and Pull Requests

Use imperative subjects prefixed with `feat:`, `fix:`, or `perf:`. Keep commits focused. In pull requests, describe the user-visible change and validation results, link related issues, and include screenshots for visible UI changes.

## Before Every Push

Save a Markdown summary of the current work and validation under `docs/record/`. Save the user's original input verbatim in a separate Markdown archive under `docs/user/`. Keep both archives local and verify that Git ignores them before pushing.
