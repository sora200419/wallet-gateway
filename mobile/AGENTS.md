# mobile/: notes for coding agents

The phone app of a self-custody wallet (see `../docs/ROADMAP.md`, phase 1). Expo SDK 58, React Native 0.88,
dev client (not Expo Go: react-native-quick-crypto and react-native-nitro-modules are native).
Repo-wide rules are in `../CLAUDE.md`; this file adds only what is specific to Expo.

## Expo changes every SDK: check the docs, not memory
Before writing code that touches an Expo, EAS or React Native API, read the docs for the `expo` major version
in `package.json` (`https://docs.expo.dev/versions/v58.0.0/`), or the index `https://docs.expo.dev/llms.txt`.

## Commands (pnpm, inside `mobile/`)
- Add a package: `npx expo install <package>` (picks the SDK-compatible version), then make its version exact
  in `package.json`: every version here is pinned.
- `pnpm typecheck` (tsc; TypeScript 6 lists type packages in `tsconfig.json` `types`)
- `pnpm test` (jest-expo)
- `npx expo-doctor`
- JS bundle check: `CI=1 npx expo export --platform android --output-dir <temp dir>`. It covers only modules
  the entry imports: code no screen uses yet is not in the bundle.
- Native dev build: `pnpm android` / `pnpm ios` (needs the Android SDK or Xcode), or `npx eas-cli@latest build --profile development`

No linter and no router are set up yet. The entry is `index.ts` → `App.tsx` via `registerRootComponent`.

## Rules
- `index.ts` imports `./src/polyfills` first. It sets `global.crypto` (quick-crypto) before any module loads;
  @noble/hashes reads `globalThis.crypto` once, when it is first imported, so it must stay first.
- `ios/` and `android/` are generated (Continuous Native Generation) and git-ignored. Configure native
  behaviour in `app.json` and config plugins, never by editing those folders.
- A mnemonic or private key never leaves the device: no logs, analytics, crash reports or network calls.
- OTA updates (EAS Update) stay off until code signing is set up (ROADMAP phase 1, supply chain).
