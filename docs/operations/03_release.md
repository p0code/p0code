# Release Runbook

Everything ships from `.github/workflows/release.yml` to [GitHub Releases](https://github.com/p0code/p0code/releases). There are two channels:

| Channel             | Version                        | Trigger                                                                   | GitHub release           |
| ------------------- | ------------------------------ | ------------------------------------------------------------------------- | ------------------------ |
| **Prod** (`stable`) | `X.Y.Z`                        | push a `vX.Y.Z` tag, or dispatch `channel=stable`                         | published, marked latest |
| **Nightly**         | `X.Y.Z-nightly.YYYYMMDD.<run>` | dispatch `channel=nightly`, or the daily 18:00 UTC schedule (from `main`) | prerelease, never latest |

Both channels publish the macOS arm64 DMG and zip, Linux x64/arm64 AppImage, deb and rpm, Windows x64/arm64 NSIS installers, updater manifests (`latest*.yml` or `nightly*.yml`) and blockmaps. CLI archives are `p0-<version>-<platform>.tar.gz` for darwin-arm64, linux-x64 and linux-arm64, and `p0-<version>-win32-<arch>.zip` on Windows.

Releases also include the `p0s-linux-{amd64,arm64}.tar.gz` deploy-box archives and their `.sha256` files, the standalone `p0s-install.sh` installer, `SHA256SUMS`, and `release.json` (the server's database migration head, read before a track switch). When enabled, the signed Android APK is included in SHA256SUMS. There is no macOS x64, iOS or npm build. The `p0` package on npm is unrelated, so never install, publish or look up `p0` there.

Prod installs only ever see Prod: the desktop updaters and `scripts/install.sh` select by version format, and GitHub's "latest" is set only for plain `X.Y.Z` releases.

## Android signing

Until the repository variable `ANDROID_SIGNING_CERT_SHA256` is set, releases skip Android. To enable Android, first configure these GitHub Actions secrets.

- `ANDROID_KEYSTORE_BASE64` holds a base64-encoded, single-key PKCS12 keystore for `dev.p0code.mobile`.
- `ANDROID_KEYSTORE_PASSWORD` is the shared password for the store and key.

Set `ANDROID_SIGNING_CERT_SHA256` to the permanent release certificate’s SHA-256 digest (64 hexadecimal characters without colons). Once enabled, builds must pass Android tests and match that fingerprint before publication. Never pin a debug certificate.

Keep a protected backup outside the repository. Stable and nightly APKs must retain the same signing identity so installed copies can upgrade in place. Signing happens after Gradle exits. Verify the downloaded APK using `apksigner verify --print-certs` and compare its certificate fingerprint with the original.

## Cut a Nightly

```sh
gh workflow run release.yml -R p0code/p0code --ref main -f channel=nightly
```

The schedule does the same once a day, and skips when `main` has no commits since the last nightly or one was published in the last six hours. Nightly versions are one patch above the version in `apps/desktop/package.json`, so after Prod `0.2.5` nightlies are `0.2.6-nightly.*`.

## Cut Prod

Either promote the newest nightly (builds that nightly's commit as its `X.Y.Z`):

```sh
gh workflow run release.yml -R p0code/p0code --ref main -f channel=stable
```

or tag the commit you want:

```sh
git tag v0.2.6 && git push origin v0.2.6
```

After a Prod release, `finalize` commits the version bump to `main` as `github-actions[bot]` (or the Release App when `RELEASE_APP_ID` / `RELEASE_APP_PRIVATE_KEY` are set).

## Runners

Every release job runs on GitHub-hosted runners, which are free for this public repo. Blacksmith
was dropped once its free minutes ran out.

## Signing

Windows builds use Azure Trusted Signing for both channels. Configure `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`, `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME` and `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME` as Actions secrets. A partial configuration fails the build. With none configured, the Windows artifacts are unsigned.

Before promoting a nightly, check both Windows verification jobs and confirm that `nightly.yml` lists both `p0code-<version>-{x64,arm64}.exe` files. Prod uses `latest.yml`. Check the downloaded installer against `SHA256SUMS` and verify the expected publisher with `Get-AuthenticodeSignature` for signed builds.

Without Apple secrets, macOS CLI archives are signed ad hoc. For desktop releases, keep the same self-signed app identity in `P0CODE_MAC_SELF_SIGNED_P12` (base64 `.p12`) and `P0CODE_MAC_SELF_SIGNED_PASSWORD`. The GitHub-release updater checks the DMG against `SHA256SUMS` and requires matching signing certificates. An ad hoc app has no certificate, so it cannot receive an automatic update. Changing the certificate also requires a one-time manual install.

To sign and notarize, set the secrets `CSC_LINK` (base64 `.p12`), `CSC_KEY_PASSWORD`, `APPLE_API_KEY` (raw `.p8`), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `MACOS_PROVISIONING_PROFILE`, and the variable `APPLE_TEAM_ID`. `OPENAI_API_KEY` is optional and only summarizes release notes.

## Put a Linux server on the updatable service

The desktop's **Update machines** can update a remote server only when the `p0 service` launcher runs it. Anything else (a hand-written systemd unit, `p0d`, `p0 serve` in tmux) reports "needs a manual update".

As the user that should own the server (not root):

```sh
curl -fsSL https://raw.githubusercontent.com/p0code/p0code/main/scripts/install.sh | sh
# Nightly instead: ... | T3CODE_CHANNEL=nightly sh
sudo loginctl enable-linger "$(id -un)"   # keep the user service running after logout and at boot
~/.local/bin/p0 service install
~/.local/bin/p0 service status
```

The service uses `~/.p0code` (or `P0CODE_HOME`), the same data directory as other installs. Moving from a hand-made unit: stop and disable that unit first (`systemctl stop`/`disable` it, and remove it so it cannot start again), then run the commands above against the same home; pair again if the client asks.

`p0d` cannot be updated this way yet: `p0d service` is not implemented, and the Node server it starts as a sidecar has no launcher, so it reports no self-update capability.

## Critical release invariants

- **Server self-update ordering:** Connected servers update to the exact client version by downloading the release's CLI archive. The `release` job publishes a prerelease only after every asset is attached.
- **Standalone CLI archives & Node pin:** `engines.node` in root `package.json` must stay exact (Node SEA builds reject mismatches). There is no macOS x64 CLI archive (SEA is unsupported there).
- **Smoke fixture:** `scripts/fixtures/desktop-launch` is intentionally an old SQLite snapshot to verify forward migrations on packaged builds—never regenerate it on schema changes.

## Update feed

Nightly installs check `releases.atom` (the 10 newest git tags), then the `update-feed` release's `nightly.json` pointer, then the GitHub API as fallback. **Never delete the `update-feed` release.**

- If `Check the update feed` fails because stray tags pushed the newest nightly out of `releases.atom`, delete the unneeded tags (`git push origin :refs/tags/<tag>`—converting a release to draft keeps its tag).
- **To pull a bad nightly:** delete its release and tag, and run `gh release delete-asset update-feed nightly.json` so installs fall back until the next nightly rewrites it.

## Relay

There is no managed relay in this fork: operators stand up their own
[self-hosted relay](./02_relay-setup.md) (`apps/relay`) and hand environments an
enrollment token. Nothing in the release pipeline deploys or configures a
relay.

## Mobile releases

The release workflow builds the APK from the shared Expo project in `apps/mobile`. The production package uses the workflow run number as its Android version code. If replacing the workflow, preserve the counter or add an offset so each new version code exceeds the last published one. Store publishing stays separate.

- **Store binaries:** this fork keeps the development and preview mobile tooling (preview builds, OTA updates and native client installs) but does not publish builds to the App Store, TestFlight or Google Play.
