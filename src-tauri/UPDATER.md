# Updater signing policy

The `2.0.0-beta.1` companion trusts only the dedicated OpenX123 updater public
key embedded in `tauri.conf.json`. The former upstream public key is
intentionally not trusted.

Release automation signs updater artifacts with the private key provided only
through `TAURI_SIGNING_PRIVATE_KEY`. Because GitHub excludes prereleases from
the `releases/latest` alias, the protected release workflow promotes the exact
signed beta manifest together with the Homebrew Cask at:

`https://raw.githubusercontent.com/OpenX123/homebrew-tap/main/updater/codex-taskboard-beta.json`

The manifest itself points to the immutable, tag-specific assets in
`OpenX123/codex-taskboard`. If publishing that Release fails, the workflow
reverts the tap commit so the beta channel cannot advertise missing assets.

The private key must never be copied into this repository, application bundle,
logs, or release artifacts.
