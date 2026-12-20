# Contributing

## Local setup

Node.js 24 or newer:

```shell
npm install
npm test     # builds and runs node --test; every event is validated against ai-api-schema
```

## From pull request to release

Every change reaches npm the same way, as in the framework packages (`WebArtWork/ngx-packages`). Developers who
use the package find each change in `CHANGELOG.md` and in its GitHub release, with a link to the pull request.

1. **Branch** from `master` (`fix/<topic>`, `feat/<topic>`, `docs/<topic>`, `chore/<topic>`).
2. **Change and test:** `npm test`.
3. **Add a changeset:** `npm run changeset`, pick `patch` (fix) or `minor` (feature), write one or two sentences
   for apps and agents built on ai-orchestrator, and commit the file in `.changeset/` with the change. Without a terminal, write it by hand as
   `.changeset/<topic>.md`:

   ```md
   ---
   '@wawjs/ai-orchestrator': patch
   ---

   Describe what changed for the people who use the package.
   ```

   `src/`, `package.json`, `README.md`, `AI.md`, `BREAKING.md`, and `LICENSE` ship in the package, so a change to them needs a changeset. A change that ships nothing
   for users (a dev dependency, a script) gets an empty one: `npx changeset --empty`. CI, tests and repository
   docs need none.
4. **Open the pull request** and fill in the template. The title is a conventional commit (`fix: ...`).
5. **CI** builds, runs the tests, checks that a changeset is there and shows it in the run summary, and lists the
   files the release would publish. pkg.pr.new publishes a preview build of the pull request.
6. **Review and merge** (squash). The changesets wait on `master`.
7. **Release pull request.** The Release workflow opens or updates "chore(release): publish": it bumps the version
   and writes `CHANGELOG.md`, every entry with its pull request link and author.
8. **Release.** Merging the release pull request publishes to npm (`scripts/release.mjs`: trusted publishing over
   OIDC with provenance, no npm token in the repository), tags `@wawjs/ai-orchestrator@<version>` and creates the GitHub
   release.

Nobody publishes, tags or creates a GitHub release by hand. `npm run release:dry-run` shows what would ship.

## Versions

Until 1.0 the package uses `0.x.y`: `minor` for features, `patch` for fixes. A breaking change is listed in
`BREAKING.md` with what to change.
