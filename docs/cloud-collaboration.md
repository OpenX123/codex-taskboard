# Cloud collaboration (deferred)

Cloud collaboration is not a supported or reachable feature in Codex Taskboard `2.0.0-beta.1`.

The signed beta companion always uses local SQLite as its business-data authority. It ignores any pre-existing `cloud-companion.json`, rejects `/api/local/cloud-session`, and the `taskctl cloud login`, `cloud status`, and `cloud logout` commands fail before reading a secret or making a network request. The public plugin exposes no cloud tool.

The fork retains upstream Cloudflare Worker, D1, R2, and migration source only as reference material for the later M5 design. Those sources use an older shared-password and path model and must not be treated as the future security or synchronization contract. They are not copied into the signed companion's formal feature surface.

Before a future cloud milestone can be enabled, it must provide per-device identity, remove device paths and local thread mappings from every cloud payload, migrate existing D1/R2 data through a separately verified process, and pass the privacy and multi-device conflict gates described in the project plan. Until then, do not deploy the retained worker as a Codex Taskboard beta service.
