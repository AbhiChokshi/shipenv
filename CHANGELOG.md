# Changelog

## 0.1.7
- **Config Validation (`loadRepoConfig`):** Validates `shipenv.config.json` keys and sanitizes profile names, logging clear warnings to the ShipEnv output channel for invalid JSON, unknown keys, or unsafe profile names instead of silently ignoring them.

## 0.1.6
- **Cross-OS Opt-In Build Tool Preflight & Installer (`src/deps.js`):** Checks **only** the tools required by detected project services (`mvn`, `gradle`, `java`, `node`/`npm`, `python` + `python -m build`, `dotnet`, `go`, `docker`, plus Linux/macOS `+x` bit on `./mvnw`/`./gradlew`) both on workspace load (once per session) and right before building — preventing cryptic `ENOENT` failures when `mvn` or another CLI is missing.
- **Never Silent, Sudo-Safe:** Prompts the user first with **`Install in Terminal`**, **`Copy Command`**, or **`Not Now`**. Opens a visible **ShipEnv Setup** terminal so Ubuntu/Debian/Kali/Fedora/Arch users enter their `sudo` password naturally, and supports macOS (`brew`) and Windows (`winget` / `choco` / `scoop`).
- **New Command & Setting:** Added **`ShipEnv: Check & Install Missing Build Tools`** (`shipEnv.checkDependencies`) and `shipEnv.checkDependenciesOnLoad` (default `true`).

## 0.1.5
- **Default to Folder View Highlighting the Built Artifact:** Restored the status bar button (`$(folder-opened)`) to open the build folder (`target/`, `build/libs/`, `dist/`, etc.) with the built file highlighted instead of launching Archive Manager. Kept **`Show in Folder`**, **`Open File`**, and **`Inspect Artifact`** together on the post-build popup.

## 0.1.4
- **Direct Open Artifact:** Post-build popup now offers **`Open File`** (opens the `.war`/`.jar`/`.zip` directly with your OS Archive Manager via `xdg-open` / `open` / `openExternal`), **`Show in Folder`** (reveals highlighted in file manager), and **`Inspect Artifact`**. Status bar quick-open button now opens the last built artifact directly (`shipEnv.openLastArtifact`), while **`Reveal Artifact Folder`** remains in the Sidebar toolbar.

## 0.1.3
- **Cross-Framework Audit Fixes:**
  - **Gradle:** Detects Spring Boot plugin (`bootWar`/`bootJar`) vs plain Java (`war`/`jar`) so non-Boot Gradle builds never fail with `Task 'bootJar' not found`.
  - **Vite:** Falls back to `npx vite build --mode <profile>` when `scripts.build` chains a non-Vite post-build command after `&&`.
  - **Next.js:** Excludes massive `.next/cache` directories when zipping frontend output.
  - **Clean Zip Staging:** Saves frontend/publish `.zip` archives into `shipEnv.outputDir` (or `shipenv-artifacts/`) instead of cluttering repo root.
  - **Output Folder Resolution:** Reuses `planBuildCommand().outputDir` so **Open Build Folder** opens `publish/<profile>` for .NET, `.next` for Next.js, `target/` for Maven, `build/libs/` for Gradle, and `dist/` for Vite/Python/Go.
  - **Python Error Hint:** Shows `python3 -m pip install build` if PyPA `build` isn't installed in the active Python environment.

## 0.1.2
- **Zero Runtime Status Warnings:** Declared `shipEnv.treeActivateProfile`, `shipEnv.treeBuildService`, and `shipEnv.treeInspectArtifact` in `contributes.commands` (kept hidden from Command Palette via `"when": "false"`), clearing all 12 Runtime Status messages.
- **1-Click Open Build Folder Button:** Added **`$(folder-opened)`** directly on the status bar group (right next to `Build .war`/`.jar`), promoted **Reveal Artifact Folder** to the Sidebar toolbar (`navigation@3`), and added **Open Build Output Folder** under **Build & Guardrails** — highlighting the exact last-built artifact in your file manager.

## 0.1.1
- **Fixed Spring Boot `.war` / `.jar` Profile Baking (`src/baker.js`):** Maven/Gradle ignore `-Dspring.profiles.active` for the packaged `WEB-INF/classes/application.properties`. ShipEnv now temporarily bakes `spring.profiles.active=<profile>` into `application.{properties,yml}` for the build, verifies the embedded profile inside the resulting `.war`/`.jar` right after packaging (`active=<profile> ✓`), and restores your original source file byte-for-byte immediately (with crash-safe recovery in `globalState`).
- **Grouped Status Bar Buttons:** Prefixed the profile switcher with `ShipEnv:` (`ShipEnv: PROD ▾`), placed `Build .war`/`.jar` immediately adjacent (`12.1` / `12.0` priority), and matched the `PROD` warning highlight + `ShipEnv` tooltips so both buttons clearly belong to the same extension in Minimal and Full modes.

## 0.1.0
- Initial release of **ShipEnv — Profile & Artifact Builder**:
  - Auto-detection across Spring Boot (Maven/Gradle `.war`/`.jar`), Vite, Angular, Next.js, React/Node, Python (`.whl`/`.tar.gz`), .NET (`publish`), Go binaries, and Docker images.
  - 3 switchable UI modes (`full`, `sidebar`, `minimal`) with Status Bar warning highlight on `PROD`.
  - Pre-build & post-build prod guardrail scanner (secret-redacting), archive internal config inspector (`.war`/`.jar`/`.zip`/`.whl`), SHA-256 checksums, timestamped artifact staging, and secret-masked profile diffing.
