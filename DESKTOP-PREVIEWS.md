# Running stable, beta and development side by side

This is one codebase. A desktop **edition** owns its process identity, app-data folder, Electron storage, workspace, vault, settings and automatic port selection. An **update feed** controls what a particular public installer may download. The two are not interchangeable.

| Edition | Application / profile folder | How to update |
| --- | --- | --- |
| Existing public installation | Prometheus | Existing release workflow and Stable or opt-in Beta updater |
| Isolated beta preview | Prometheus Beta | Download a replacement Beta archive from the same trusted Actions workflow |
| Isolated development preview | Prometheus Dev | Download a replacement Dev archive or run the isolated source launcher |

A normal source launch keeps its historical profile so upgrading an existing developer checkout does not silently hide saved accounts. Do **not** launch that default alongside the public app. To test separately from the existing profile, use `PROMETHEUS_SOURCE_EDITION=dev ./node_modules/.bin/electron . --source-dev` on macOS or `$env:PROMETHEUS_SOURCE_EDITION='dev'; .\node_modules\.bin\electron.cmd . --source-dev` in a new PowerShell session. Substitute `beta` for an isolated beta. A source launch and a packaged preview of the *same* edition share that edition's profile; close one before starting the other. The edition is baked into packaged builds and cannot be redirected by the source flag.

## Build without compiling locally

1. After this workflow lands on the default branch, use **Actions → Desktop previews → Run workflow**. Choose the reviewed branch, `dev` or `beta`, and a single native target (Windows x64, Intel Mac or Apple Silicon Mac). Use `all` for a deliberate cross-platform check. Packaging defaults off. The checks do not install browsers or build the app in that mode.
2. Enable **Create internal test archives** to run the full native build on hosted runners. This uses runner minutes and storage. A PR affecting the desktop shell runs the smaller contracts only. Ordinary pushes and tags do not trigger preview packaging. Existing release signing and publication are separate.
3. Check the head SHA, the successful job and the target architecture. Download and extract the Actions artifact. Check the inner ZIP's SHA-256 against `build.json` (`shasum -a 256 file.zip` or `Get-FileHash file.zip`). The digest detects transfer damage, not an untrusted producer. Retention is seven days; keep a local known-good copy before updating a preview.
4. Extract each build to its own directory. Do not overwrite a working app. These are internal QA artifacts: Windows is unsigned; Mac is ad hoc signed, **not** Developer ID signed or notarized. Use a trusted development environment, never disable OS security to install one. If distribution signing is required, use the approved release process. No release credentials, publish permissions or public updater are needed by this workflow. Packaged previews retain the public distribution's restricted tool surface; they do not enable source editing.
5. Confirm the separate name in Settings, a fresh workspace, and a distinct loopback port. Check keyboard input, window controls, chat rendering and diagnostics. Quit and relaunch; the same preview should retain only its own test state. Never import live vault data to test this. The profile boundary prevents accidental state overlap, not access by malicious code running as the same OS user.

## Recovery

Close the preview and reopen the unchanged public application. No data migration, update-feed change, login item or reinstall of the public app is needed. For a preview downgrade, back up the preview profile first; an older build may not understand newer data. Do not share a profile across versions when storage is incompatible. Preview archives never update silently and are not candidates for public promotion.

## Lightweight checks

With dependencies installed, run `node --test electron/desktop-edition.test.cjs electron/update-channel.test.js electron/login-startup.test.cjs` and `node scripts/test-release-pipeline.mjs`. The edition suite validates builder config, the native target matrix, profile separation, and synthetic unpacked trees including corrupt and cross-edition inputs. It does not claim to run an installed app. The native packaging job additionally probes the packaged SQLite binding using the shipped Node executable before uploading an archive.
