# Code signing policy

macOS beta releases are signed with the OpenX123 maintainer's Apple Developer
ID identity, notarized by Apple, and stapled before publication. Windows
continuous-integration artifacts remain unsigned and are not stable releases.

## Scope

This policy applies to official macOS applications, DMGs, updater archives,
and future Windows installers published by the Codex Taskboard project.
Development builds, pull-request artifacts, and local builds are not release
artifacts.

## Team roles

- Maintainer and release approver: [@OpenX123](https://github.com/OpenX123).
- Changes from other contributors are reviewed through pull requests before
  merge. Every public signing request requires environment approval.

## Build and approval

- Signing inputs must come from the public repository and a GitHub-hosted
  Actions workflow. Artifacts built on a developer computer are not eligible.
- The source revision and workflow run must be recorded for each signed
  artifact.
- A project maintainer must review the release changes and manually approve
  every signing request.
- Signing roles must use individual accounts with multi-factor authentication.
  Signing credentials must not be stored in the repository or workflow logs.
- A signed artifact must be published without modification after signing.
- macOS release verification must confirm Developer ID Team `9Y3KFUUCJG`,
  hardened runtime, notarization tickets, updater signatures, and the fork's
  own GitHub release URLs.

## Privacy

Codex Taskboard's data handling and network activity are documented in the
[Privacy policy](../PRIVACY.md).

## Incident response

If a signing credential or signed artifact is suspected to be compromised,
maintainers stop signing and distribution, preserve the related workflow and
artifact records, notify the signing provider, and request certificate
revocation when required. A replacement release is built from a reviewed
source revision after the incident is resolved.

Security reports should use the repository's private vulnerability-reporting
channel. Non-sensitive signing questions can use the public issue tracker.
