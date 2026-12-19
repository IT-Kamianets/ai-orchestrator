# Changesets

Every pull request that changes what ships (`src/`, `package.json`, `README.md`, `AI.md`, `BREAKING.md`, `LICENSE`) adds a changeset: a file
`.changeset/<topic>.md` with the package, `patch` (fix) or `minor` (feature), and one or two sentences for
apps and agents built on ai-orchestrator. The Release workflow collects them into the pull request "chore(release): publish"; merging that pull
request publishes to npm. See `CONTRIBUTING.md`.
