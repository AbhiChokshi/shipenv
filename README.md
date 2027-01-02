<div align="center">

# ShipEnv — Profile & Artifact Builder

**One-click environment profile switcher (`dev`, `qa`, `staging`, `prod`) and deployment artifact builder (`.war`, `.jar`, `.whl`, `.zip`, `.NET publish`, Go binary, Docker image) across Spring Boot (Maven/Gradle), Vite, Angular, Next.js, React, Python, .NET, and Go — with pre-build & post-build prod guardrails, SHA-256 checksums, profile diffing, and 3 switchable UI modes.**

[![Version](https://img.shields.io/badge/version-0.1.5-38bdf8.svg)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e.svg)](LICENSE)
[![Deps](https://img.shields.io/badge/deps-0-brightgreen.svg)](package.json)
[![IDEs](https://img.shields.io/badge/IDEs-VS%20Code%20%7C%20Antigravity%20%7C%20Cursor%20%7C%20Windsurf%20%7C%20Kiro-a78bfa.svg)](#install)
[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/i/abofficial.shipenv?label=VS%20Code%20Marketplace&color=38bdf8)](https://marketplace.visualstudio.com/items?itemName=abofficial.shipenv)
[![Open VSX](https://img.shields.io/open-vsx/dt/abofficial/shipenv?label=Open%20VSX&color=a78bfa)](https://open-vsx.org/extension/abofficial/shipenv)
[![Sponsor](https://img.shields.io/badge/Sponsor-GitHub%20Sponsors-ea4aaa?logo=github)](https://github.com/sponsors/AbhiChokshi)

</div>

---


## Benchmarks

![ShipEnv Sandbox Benchmark Comparison](media/benchmark.svg)

## Core Features

- **3 Switchable UI Modes (`ShipEnv: Switch UI Mode`):**
  - **`full` *(default)*:** Status Bar Profile Switcher + Status Bar Build Button + Native Activity Bar Sidebar Tree View + Full Command Palette.
  - **`sidebar`:** Compact Status Bar Profile Switcher + Sidebar Tree View + Command Palette.
  - **`minimal`:** Status Bar + Command Palette only (hides Activity Bar icon completely).
- **Polyglot Auto-Detection (Root + Microservices):**
  - **Spring Boot / Maven (`pom.xml`):** Auto-detects `<packaging>` (`war` vs `jar`), `<profiles>`, `src/main/resources/application-*.{yml,yaml,properties}`, and `./mvnw` vs `mvn`.
  - **Spring Boot / Gradle (`build.gradle*`):** Auto-detects `bootWar` vs `bootJar`, profiles, and `./gradlew` vs `gradle`.
  - **Vite / Angular / Next.js / React / Node:** Auto-detects `.env.*`, `angular.json` configurations, and `build:*` scripts — optionally zips `dist/` / `build/` output.
  - **Python (`pyproject.toml` / `setup.py`):** Builds `.whl` and `.tar.gz` via `python3 -m build`.
  - **.NET (`*.csproj`):** Auto-detects `appsettings.*.json` and runs `dotnet publish -c Release/Debug`.
  - **Go (`go.mod`):** Builds profile-tagged binaries with `-ldflags`.
  - **Docker (`Dockerfile`):** Builds tagged images with `--build-arg APP_ENV=<profile>`.
- **Pre-Build & Post-Build Prod Guardrails:**
  - Blocks/warns before shipping `prod` if `localhost`/`127.0.0.1`, `spring.h2.console.enabled=true`, `show-sql=true`, `debug=true`, `NODE_ENV=development`, base profile mismatch, or hardcoded weak credentials/tokens are detected (secrets always redacted).
  - Opens `.war`, `.jar`, `.whl`, and `.zip` archives after build to confirm the active profile config is embedded and clean, with **SHA-256** checksums.
- **Profile Diffing (`dev` vs `prod`):** Side-by-side Markdown diff showing missing keys and differing values with secrets automatically masked.
- **Optional Artifact Staging (`shipEnv.outputDir`):** Copies built artifacts with clean `<name>-<profile>-<version>-<timestamp>.<ext>` naming + `.sha256` file.

## Security Guarantees

- **0 runtime dependencies**, 100% offline.
- Runs all builds via `vscode.ProcessExecution` argument arrays (zero shell string concatenation); profiles validated strictly against `/^[A-Za-z0-9._-]+$/`.
- Matched secrets are always redacted in guardrail and diff reports.

## Install

Search **`ShipEnv`** (or **`abofficial.shipenv`**) directly inside your IDE's **Extensions** tab (`Ctrl+Shift+X` / `Cmd+Shift+X`) — or install from the store:

- **VS Code:** [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=abofficial.shipenv)
- **Antigravity IDE, Cursor, Windsurf, Kiro & VSCodium:** [Open VSX Registry](https://open-vsx.org/extension/abofficial/shipenv)

Or build and install manually from source:

```bash
npm test          # runs detector, planner & guardrail tests
npm run package   # outputs shipenv-0.1.5.vsix (0 runtime deps)
```

Extensions → `...` → **Install from VSIX…** → `shipenv-0.1.5.vsix`.

## Support

ShipEnv is free and offline-first. If it saves you time packaging releases safely, optional support helps keep new adapters maintained:

[![Sponsor on GitHub](https://img.shields.io/badge/Sponsor-GitHub%20Sponsors-ea4aaa?logo=github)](https://github.com/sponsors/AbhiChokshi)

## License

MIT © 2026 Abhi Chokshi
