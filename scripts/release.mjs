// Publishes @wawjs/ai-orchestrator when its version is not on npm yet. Run by .github/workflows/release.yml when the
// Changesets release pull request is merged; never by hand.
//
// `changeset publish` would tag a single-package repository as `v<version>`; the framework packages are
// tagged `<name>@<version>` (as in WebArtWork/ngx-packages), so this script:
// 1. builds dist/ (`npm run build`);
// 2. runs `npm publish ./ --provenance --access public` (trusted publishing: npm takes the identity from the
//    workflow's OIDC token, so there is no npm token in the repository);
// 3. creates the git tag `@wawjs/ai-orchestrator@<version>` and appends a `git-tag` event to the file in
//    CHANGESETS_OUTPUT, which changesets/action reads to push the tag and create the GitHub release.
//
// `--dry-run` checks what would be published (and lists the files) without publishing or tagging;
// `--skip-build` uses dist/ from an earlier build (CI builds first).
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const _rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const _dryRun = process.argv.includes('--dry-run');
const _skipBuild = process.argv.includes('--skip-build');
const _isWindows = process.platform === 'win32';
const _npm = _isWindows ? 'npm.cmd' : 'npm';

const _run = (command, args, options = {}) => {
	const result = spawnSync(
		_isWindows ? 'cmd.exe' : command,
		_isWindows ? ['/d', '/s', '/c', command, ...args] : args,
		{ cwd: _rootDir, encoding: 'utf8', ...options },
	);

	if (result.error) throw result.error;

	return result;
};

const { name, version } = JSON.parse(
	readFileSync(path.join(_rootDir, 'package.json'), 'utf8').replace(/^﻿/, ''),
);
const tag = `${name}@${version}`;

if (!_skipBuild) {
	const build = _run(_npm, ['run', 'build'], { stdio: 'inherit' });
	if (build.status !== 0) process.exit(build.status ?? 1);
}

if (!existsSync(path.join(_rootDir, 'dist', 'index.js'))) {
	console.error('dist/index.js is missing; the build did not produce the package.');
	process.exit(1);
}

const published = _run(_npm, ['view', `${name}@${version}`, 'version']);
const isPublished = published.status === 0 && published.stdout.trim() === version;

if (_dryRun) {
	console.log(
		isPublished
			? `${tag} is already on npm; the next version would ship these files:`
			: `Would publish ${tag} from ./ with these files:`,
	);
	const pack = _run(_npm, ['pack', '--dry-run'], { stdio: 'inherit' });
	process.exit(pack.status ?? 1);
}

if (isPublished) {
	console.log(`${tag} is already on npm. Nothing to publish.`);
	process.exit(0);
}

console.log(`\n=== Publishing ${tag} ===`);
const publish = _run(_npm, ['publish', './', '--provenance', '--access', 'public'], {
	stdio: 'inherit',
});
if (publish.status !== 0) {
	console.error(`Publishing ${tag} failed.`);
	process.exit(publish.status ?? 1);
}

if (_run('git', ['tag', '--list', tag]).stdout.trim() !== tag) _run('git', ['tag', tag]);

if (process.env.CHANGESETS_OUTPUT) {
	appendFileSync(
		process.env.CHANGESETS_OUTPUT,
		JSON.stringify({ type: 'git-tag', tag, packageName: name }) + '\n',
	);
}

console.log(`Published ${tag}.`);
