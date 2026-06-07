# Repository Guidelines

## Project Structure & Module Organization

This is a VS Code/Cursor extension for managing code-agent terminal sessions. Source code lives in `src/`, with the extension entry point in `src/extension.ts`. Core logic is grouped under `src/services/`, domain types under `src/domain/`, and webview rendering/provider code under `src/views/`. Tests live in `test/` and follow the source module names, such as `statusDetector.test.ts`. Static extension assets and icons are in `resources/`. Build output is written to `dist/` and should not be edited by hand.

## Build, Test, and Development Commands

- `npm install`: install dependencies from `package-lock.json`.
- `npm run typecheck`: run TypeScript checks with `tsc --noEmit`.
- `npm run bundle`: build `src/extension.ts` into `dist/extension.js` using esbuild.
- `npm run compile`: run type checking, then bundle the extension.
- `npm test`: run the Vitest test suite once.

Use `npm run compile` before packaging or testing the extension in VS Code.

## Coding Style & Naming Conventions

Write TypeScript using strict mode conventions. Use two-space indentation, single quotes, semicolons, and explicit exported types where helpful. Keep filenames descriptive and camelCase, for example `terminalManager.ts` or `sessionWebviewProvider.ts`. Test files should use the same module name plus `.test.ts`. Prefer small service functions over adding unrelated behavior to the extension entry point.

## Testing Guidelines

Tests use Vitest with globals enabled and are discovered from `test/**/*.test.ts`. Add focused tests for status parsing, terminal lifecycle behavior, registry updates, and webview output when changing those areas. Run `npm test` for the full suite and `npm run typecheck` to catch type regressions.

## Commit & Pull Request Guidelines

Recent commits use short Conventional Commit-style subjects, especially `fix: ...`, plus version-only release commits like `0.0.17`. Keep commit subjects concise and action-oriented. Pull requests should describe the user-visible change, list verification commands run, link any related issue, and include screenshots or GIFs for webview UI changes.

## Security & Configuration Tips

Do not commit local secrets, custom agent tokens, or machine-specific settings. Configuration examples should use `multiAgentSessions.profiles` and placeholder command lines. Keep generated `.vsix` packages and build artifacts out of normal source edits unless the release process explicitly requires them.
