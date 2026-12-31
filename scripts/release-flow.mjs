#!/usr/bin/env node
// scripts/release-flow.mjs
//
// One-shot release for Clover: changeset -> version bump -> commit -> push ->
// npm libraries -> tags -> GitHub Actions watch -> artifact verification.
//
// The versions come from changesets: every `@julyware/*` package is one fixed
// group, so a single bump moves the Angular app, the Rust CLI
// (`@julyware/clover-cli`) and the private desktop package together.
//
// The binary artifacts are published by tag, not by this script:
//
//   clover-cli-vX.Y.Z       publish-clover-cli.yml  -> five npm binary packages
//   clover-desktop-vX.Y.Z   release-desktop.yml     -> four installers, draft release
//
// Pick them with --targets cli,desktop (default), --cli or --desktop.
//
// Usage:
//   pnpm release:flow                              # both tags, interactive changeset
//   pnpm release:flow --bump minor --summary "..."
//   pnpm release:flow --desktop                    # desktop installers only
//   pnpm release:flow --cli --skip-npm             # CLI binaries, no JS publish
//   pnpm release:flow --resume --yes               # retry after a failed step
//   pnpm release:flow --dry-run                    # preflight only, no writes
//
// Requirements: git on the release branch, `gh` authenticated, `pnpm login`
// done (unless --skip-npm), and push access to origin.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOWS = { cli: 'publish-clover-cli.yml', desktop: 'release-desktop.yml' };
const TAG_PREFIX = { cli: 'clover-cli-v', desktop: 'clover-desktop-v' };

// Published by `pnpm release` (scripts/release.mjs).
const NPM_LIBS = ['@julyware/clover-server', '@julyware/clover-ui'];
// Published by the clover-cli workflow (root package + five platform packages).
const NPM_CLI = [
  '@julyware/clover-cli',
  '@julyware/clover-cli-win32-x64',
  '@julyware/clover-cli-darwin-arm64',
  '@julyware/clover-cli-darwin-x64',
  '@julyware/clover-cli-linux-x64-gnu',
  '@julyware/clover-cli-linux-arm64-gnu',
];

const CLI_MANIFEST = join(ROOT, 'packages/server-rust/package.json');
const DESKTOP_MANIFEST = join(ROOT, 'packages/desktop/package.json');

// The repository's bot identity, used for the automated release commits.
const BOT_NAME = process.env.RELEASE_COMMIT_NAME || 'virtualagent-bot';
const BOT_EMAIL = process.env.RELEASE_COMMIT_EMAIL || 'bot@virtualagent.ai';

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

const log = (message) => console.log(`[release] ${message}`);
const warn = (message) => console.warn(`[release] warning: ${message}`);

function fail(message) {
  console.error(`[release] error: ${message}`);
  process.exit(1);
}

function step(index, total, title) {
  console.log(`\n[release] === ${index}/${total} ${title} ===`);
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const HELP = `Usage: pnpm release:flow [options]

Options:
  --targets <list>     Artifacts to release: cli, desktop or both (default: both)
  --cli                Shorthand for --targets cli
  --desktop            Shorthand for --targets desktop
  --bump <type>        Create the changeset non-interactively: patch|minor|major
  --summary <text>     Changeset summary (with --bump)
  --branch <name>      Branch to release from (default: main)
  --offline            Use the cached origin/<branch> instead of fetching
  --skip-npm           Do not publish @julyware/clover-server/-ui/clover
  --no-watch           Push the tags but do not run gh run watch
  --publish-desktop    Publish the desktop draft release after a green build
  --resume             Skip changeset/version/commit and continue from push
  --yes                Skip the confirmation prompt (unattended runs)
  --allow-dirty        Allow uncommitted tracked changes (not recommended)
  --npm-wait <seconds> How long to wait for npm to show the new version (default: 180)
  --dry-run            Run preflight and print the plan, then exit
  -h, --help           Show this help
`;

function parseArgs(argv) {
  const opts = {
    targets: [],
    bump: null,
    summary: null,
    branch: 'main',
    offline: false,
    skipNpm: false,
    noWatch: false,
    publishDesktop: false,
    resume: false,
    yes: false,
    dryRun: false,
    allowDirty: false,
    npmWait: 180,
  };

  const value = (name, inline, index) => {
    if (inline !== undefined) return inline;
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) fail(`${name} needs a value`);
    return next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.indexOf('=');
    const name = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);

    switch (name) {
      case '--targets': {
        const list = value(name, inline, i);
        if (inline === undefined) i += 1;
        opts.targets.push(...list.split(',').map((t) => t.trim()).filter(Boolean));
        break;
      }
      case '--cli':
        opts.targets.push('cli');
        break;
      case '--desktop':
        opts.targets.push('desktop');
        break;
      case '--bump':
        opts.bump = value(name, inline, i);
        if (inline === undefined) i += 1;
        break;
      case '--summary':
        opts.summary = value(name, inline, i);
        if (inline === undefined) i += 1;
        break;
      case '--branch':
        opts.branch = value(name, inline, i);
        if (inline === undefined) i += 1;
        break;
      case '--npm-wait':
        opts.npmWait = Number(value(name, inline, i));
        if (inline === undefined) i += 1;
        if (!Number.isFinite(opts.npmWait) || opts.npmWait < 0) fail('--npm-wait must be a positive number of seconds');
        break;
      case '--skip-npm':
        opts.skipNpm = true;
        break;
      case '--offline':
        opts.offline = true;
        break;
      case '--no-watch':
        opts.noWatch = true;
        break;
      case '--publish-desktop':
        opts.publishDesktop = true;
        break;
      case '--resume':
        opts.resume = true;
        break;
      case '--yes':
        opts.yes = true;
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--allow-dirty':
        opts.allowDirty = true;
        break;
      case '-h':
      case '--help':
        console.log(HELP);
        process.exit(0);
      default:
        fail(`unknown option "${raw}" (see --help)`);
    }
  }

  if (opts.bump && !['patch', 'minor', 'major'].includes(opts.bump)) {
    fail('--bump must be patch, minor or major');
  }

  const targets = new Set();
  for (const target of opts.targets.length ? opts.targets : ['cli', 'desktop']) {
    if (target === 'both') {
      targets.add('cli');
      targets.add('desktop');
    } else if (target in WORKFLOWS) {
      targets.add(target);
    } else {
      fail(`unknown target "${target}"; use cli, desktop or both`);
    }
  }
  if (targets.size === 0) fail('no target selected');

  return { ...opts, targets };
}

const opts = parseArgs(process.argv.slice(2));

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

function execCapture(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: ROOT, encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
    const error = new Error(`${command} ${args.join(' ')} exited with ${result.status}${output ? `\n${output}` : ''}`);
    error.status = result.status;
    throw error;
  }
  return result.stdout;
}

function execInherit(command, args) {
  const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited with ${result.status}`);
  }
}

function tryCapture(command, args) {
  const result = spawnSync(command, args, { cwd: ROOT, encoding: 'utf8' });
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: (result.stdout || '').trim(),
    stderr: (result.stderr || '').trim(),
  };
}

// pnpm is a .cmd shim on Windows, so it always goes through the shell.
function pnpmRun(commandLine) {
  const result = spawnSync(`pnpm ${commandLine}`, { cwd: ROOT, stdio: 'inherit', shell: true });
  if (result.status !== 0) throw new Error(`pnpm ${commandLine} exited with ${result.status}`);
}

function pnpmCapture(commandLine) {
  return spawnSync(`pnpm ${commandLine}`, { cwd: ROOT, encoding: 'utf8', shell: true });
}

// Captures output while still echoing it. A freshly published npm version can
// stay in npm's automated review (staged) state for minutes; a retry then gets
// a 409 "previously staged version" instead of the version showing up, so the
// retry path has to read pnpm's output to tell that apart from a real failure.
function pnpmRunCaptured(commandLine) {
  const result = spawnSync(`pnpm ${commandLine}`, {
    cwd: ROOT,
    shell: true,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  return result;
}

function isAlreadyOnNpm(result, expectedVersion) {
  const raw = `${result.stdout || ''}${result.stderr || ''}`;
  const text = raw
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/[│╭╮╰╯─┏┓┗┛━┃]/g, ' ')
    .replace(/\s+/g, ' ');
  return (
    /previously (?:staged|published) version|previously published versions/i.test(text) &&
    text.includes(expectedVersion)
  );
}

function gitHead() {
  return execCapture('git', ['rev-parse', 'HEAD']).trim();
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

async function fetchJson(url) {
  try {
    const response = await fetch(url, {
      headers: { 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function ask(question) {
  return new Promise((done) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      done(answer.trim());
    });
  });
}

function requireInteractive(what) {
  if (!process.stdin.isTTY) {
    fail(`${what} needs an interactive terminal; pass --yes (and --bump/--summary) for unattended runs`);
  }
}

async function confirm(question, defaultYes) {
  if (opts.yes) return true;
  requireInteractive('confirmation');
  const answer = (await ask(`${question} ${defaultYes ? '[Y/n]' : '[y/N]'} `)).toLowerCase();
  if (!answer) return defaultYes;
  return answer === 'y' || answer === 'yes';
}

// ---------------------------------------------------------------------------
// Repository facts
// ---------------------------------------------------------------------------

let repo = '';
let version = '';
let branch = '';
let runUrls = [];
let releaseUrl = '';
let headSha = '';

function julywarePackages() {
  const packages = [];
  for (const entry of readdirSync(join(ROOT, 'packages'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = join(ROOT, 'packages', entry.name, 'package.json');
    if (!existsSync(manifest)) continue;
    const json = readJson(manifest);
    if (json.name && json.name.startsWith('@julyware/')) {
      packages.push({ name: json.name, version: json.version, private: Boolean(json.private) });
    }
  }
  return packages;
}

function pendingChangesets() {
  const dir = join(ROOT, '.changeset');
  return readdirSync(dir).filter((file) => file.endsWith('.md') && file !== 'README.md');
}

const BUMP_RANK = { patch: 1, minor: 2, major: 3 };

// The bump changesets will apply: explicit --bump wins, otherwise the highest
// bump mentioned in the pending changeset files.
function pendingBump() {
  if (opts.bump) return opts.bump;

  let highest = null;
  for (const file of pendingChangesets()) {
    const text = readFileSync(join(ROOT, '.changeset', file), 'utf8');
    const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!frontmatter) continue;
    for (const line of frontmatter[1].split(/\r?\n/)) {
      const match = line.match(/:\s*(patch|minor|major)\s*$/);
      if (!match) continue;
      if (!highest || BUMP_RANK[match[1]] > BUMP_RANK[highest]) highest = match[1];
    }
  }
  return highest;
}

function applyBump(currentVersion, bump) {
  const [major, minor, patch] = currentVersion.split('.').map(Number);
  if ([major, minor, patch].some((part) => !Number.isInteger(part))) return null;
  if (bump === 'major') return `${major + 1}.0.0`;
  if (bump === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

function tagsFor(currentVersion) {
  return [...opts.targets].map((target) => `${TAG_PREFIX[target]}${currentVersion}`);
}

function aheadCount() {
  const result = tryCapture('git', ['rev-list', '--count', `origin/${branch}..HEAD`]);
  return result.ok ? Number(result.stdout) : null;
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

function preflight() {
  if (!existsSync(join(ROOT, 'pnpm-workspace.yaml'))) {
    fail('run this script from the repository root');
  }

  branch = execCapture('git', ['branch', '--show-current']).trim();
  if (!branch) fail('detached HEAD: check out the release branch first');
  if (branch !== opts.branch) {
    fail(`refusing to release from "${branch}"; expected "${opts.branch}" (override with --branch)`);
  }

  if (!opts.allowDirty) {
    const dirty = execCapture('git', ['status', '--porcelain', '--untracked-files=no']).trim();
    if (dirty) {
      fail(`working tree has uncommitted changes:\n${dirty}\ncommit or stash them first (or pass --allow-dirty)`);
    }
  }

  const ghAuth = tryCapture('gh', ['auth', 'status']);
  if (!ghAuth.ok) fail('gh is not authenticated; run `gh auth login`');

  repo = execCapture('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim();

  for (const target of opts.targets) {
    const workflow = WORKFLOWS[target];
    const present = spawnSync('git', ['cat-file', '-e', `HEAD:.github/workflows/${workflow}`], { cwd: ROOT }).status === 0;
    if (!present) {
      fail(`.github/workflows/${workflow} is missing from HEAD; a ${TAG_PREFIX[target]}* tag would not build anything`);
    }
  }

  // The fetch must succeed: a stale origin/<branch> makes the up-to-date check
  // and the later push unreliable (a release can otherwise fail as
  // non-fast-forward after the version commit already exists). Inherit the
  // terminal so an SSH key passphrase can be entered.
  if (opts.offline) {
    warn(`--offline: using the cached origin/${branch}; the remote may have moved`);
  } else {
    try {
      execInherit('git', ['fetch', 'origin', branch]);
    } catch {
      fail(
        `could not fetch origin/${branch}; run \`git fetch origin ${branch}\` manually ` +
          '(a passphrase-protected SSH key needs a terminal), then retry, or pass --offline to use the cached ref',
      );
    }
  }

  const remoteHead = tryCapture('git', ['rev-parse', `origin/${branch}`]);
  if (remoteHead.ok) {
    const behind = spawnSync('git', ['merge-base', '--is-ancestor', `origin/${branch}`, 'HEAD'], { cwd: ROOT }).status === 0;
    if (!behind) fail(`local ${branch} is behind origin/${branch}; pull before releasing`);
    const ahead = aheadCount();
    if (ahead > 0) log(`local ${branch} is ${ahead} commit(s) ahead of origin/${branch}; they will be pushed`);
  } else {
    warn(`cannot resolve origin/${branch}; skipping the up-to-date check`);
  }

  if (!opts.skipNpm) {
    const whoami = pnpmCapture('whoami');
    if (whoami.status !== 0) {
      const message = 'not logged in to npm; run `pnpm login` (npm login tokens break pnpm publish) or pass --skip-npm';
      if (opts.resume) warn(`${message}; resuming anyway in case the packages are already published`);
      else fail(message);
    } else {
      log(`npm user: ${(whoami.stdout || '').trim()}`);
    }
  }

  headSha = gitHead();
  log(`repository: ${repo}`);
  log(`branch: ${branch} @ ${headSha.slice(0, 7)}`);
  log(`targets: ${[...opts.targets].join(', ')}`);
}

async function ensureChangeset() {
  if (opts.resume) {
    if (pendingChangesets().length > 0) {
      fail('--resume expects no pending changesets; run without --resume to consume them');
    }
    log('resume: skipping the changeset and version steps');
    return;
  }

  const pending = pendingChangesets();
  if (pending.length > 0) {
    log(`using ${pending.length} pending changeset(s): ${pending.join(', ')}`);
    return;
  }

  if (opts.bump) {
    writeChangeset(opts.bump);
  } else {
    requireInteractive('`pnpm changeset`');
    log('no pending changeset; starting `pnpm changeset` (pick a bump type, then write the summary)');
    pnpmRun('changeset');
  }

  if (pendingChangesets().length === 0) fail('no changeset was created; aborting');

  const untracked = execCapture('git', ['ls-files', '--others', '--exclude-standard', '--', '.changeset'])
    .split(/\r?\n/)
    .filter((file) => file.endsWith('.md') && !file.endsWith('README.md'));
  if (untracked.length > 0) {
    execInherit('git', ['add', '--', ...untracked]);
    commit(
      '[virtualagent] chore: add the release changeset',
      'Created by scripts/release-flow.mjs; `pnpm version-packages` consumes it in the next commit.',
    );
    log(`committed ${untracked.length} changeset file(s)`);
  }
}

function writeChangeset(bump) {
  const packages = julywarePackages();
  if (packages.length === 0) fail('no @julyware/* packages found');

  const summary = opts.summary || `Release ${bump} changes.`;
  const file = join(ROOT, '.changeset', `release-${Date.now()}.md`);
  const frontmatter = packages.map((pkg) => `"${pkg.name}": ${bump}`).join('\n');
  writeFileSync(file, `---\n${frontmatter}\n---\n\n${summary}\n`);
  log(`wrote .changeset/${basename(file)} (${bump} for ${packages.length} packages)`);
}

function versionBump() {
  version = julywarePackages()[0]?.version ?? '';
  log(`current version: ${version}`);
  pnpmRun('version-packages');

  const packages = julywarePackages();
  const versions = [...new Set(packages.map((pkg) => pkg.version))];
  if (versions.length !== 1) {
    fail(`@julyware/* versions diverged after the bump: ${packages.map((p) => `${p.name}@${p.version}`).join(', ')}`);
  }
  version = versions[0];

  const cliVersion = readJson(CLI_MANIFEST).version;
  const desktopVersion = readJson(DESKTOP_MANIFEST).version;
  if (cliVersion !== version) fail(`packages/server-rust is ${cliVersion}, expected ${version}`);
  if (desktopVersion !== version) fail(`packages/desktop is ${desktopVersion}, expected ${version}`);

  // CI validates this on the tag; fail here instead of an hour later.
  execInherit(process.execPath, [join(ROOT, 'scripts/sync-cargo-version.mjs'), '--check']);
  log(`new version: ${version}`);
}

// Files a release commit may touch. Everything else under packages/ (build
// output, editor state, unrelated docs) stays out even with --allow-dirty.
function isReleaseFile(file) {
  if (file === 'Cargo.toml' || file === 'Cargo.lock') return true;
  if (/^packages\/[^/]+\/package\.json$/.test(file)) return true;
  if (/^packages\/[^/]+\/CHANGELOG\.md$/.test(file)) return true;
  if (/^\.changeset\/[^/]+\.md$/.test(file) && !file.endsWith('/README.md')) return true;
  return false;
}

function stageReleaseFiles() {
  const modified = execCapture('git', ['diff', '--name-only', '--', '.changeset', 'packages', 'Cargo.toml', 'Cargo.lock'])
    .split(/\r?\n/)
    .filter(Boolean);
  // `changeset version` creates new CHANGELOG.md files, which `git diff` misses.
  const untracked = execCapture('git', ['ls-files', '--others', '--exclude-standard', '--', '.changeset', 'packages'])
    .split(/\r?\n/)
    .filter(Boolean);

  const files = [...new Set([...modified, ...untracked])].filter(isReleaseFile).sort();
  if (files.length > 0) execInherit('git', ['add', '--', ...files]);

  const staged = execCapture('git', ['diff', '--cached', '--name-only'])
    .split(/\r?\n/)
    .filter(Boolean);

  for (const file of staged) {
    if (!isReleaseFile(file)) {
      fail(`refusing to commit "${file}"; stage only the release files (or commit it first)`);
    }
  }
  return staged;
}

function commit(subject, body) {
  execInherit('git', [
    '-c',
    `user.name=${BOT_NAME}`,
    '-c',
    `user.email=${BOT_EMAIL}`,
    'commit',
    '-m',
    subject,
    '-m',
    body,
  ]);
}

function commitRelease() {
  const staged = stageReleaseFiles();
  if (staged.length === 0) fail('nothing staged: did `pnpm version-packages` bump anything?');

  log(`staged ${staged.length} file(s):`);
  for (const file of staged) log(`  ${file}`);

  commit(
    `[virtualagent] chore: release ${version}`,
    [
      `Bump every @julyware/* package to ${version} (changesets fixed group)`,
      'and sync the Cargo workspace version.',
    ].join('\n'),
  );
  log(`committed ${version}`);
}

function printPlan({ planned = false } = {}) {
  const current = version || '<unknown>';
  let shown = current;
  let note = '';

  if (planned) {
    const bump = pendingBump();
    const next = bump ? applyBump(current, bump) : null;
    if (next) {
      shown = next;
      note = opts.bump ? ` (from --bump ${bump})` : ` (from the pending ${bump} changeset)`;
    } else {
      shown = '<next>';
      note = ' (bumped by the changeset created during the run)';
    }
  }

  const ahead = aheadCount();
  console.log('');
  console.log('[release] plan');
  console.log(`  version : ${shown}${note}`);
  console.log(`  branch  : ${branch}${ahead === null ? '' : ` (${ahead} commit(s) ahead of origin)`}`);
  console.log(`  targets : ${[...opts.targets].join(', ')}`);
  console.log(`  tags    : ${tagsFor(shown).join(', ')}`);
  console.log(`  npm     : ${opts.skipNpm ? 'skipped' : NPM_LIBS.join(', ')}`);
  if (opts.targets.has('desktop')) {
    console.log(`  desktop : ${opts.publishDesktop ? 'publish the draft release when green' : 'leave the draft release for manual publish'}`);
  }
}

async function confirmPlan() {
  printPlan();
  assertTagsAvailable();
  if (opts.yes) return;
  const action = opts.skipNpm ? 'Push and tag' : 'Push, publish npm packages and tag';
  const ok = await confirm(`${action} ${version}?`, false);
  if (!ok) {
    fail('aborted; the local release commits are kept (continue later with --resume)');
  }
}

function pushBranch() {
  log(`pushing ${branch} to origin ${repo}`);
  // Must inherit the terminal: git on Windows asks ssh for the key passphrase
  // through the console, so piping stdout/stderr makes the push fail with
  // "Permission denied (publickey)" without ever showing a prompt.
  try {
    execInherit('git', ['push', 'origin', branch]);
  } catch (error) {
    fail(
      `${error.message}\n` +
        'If the push was rejected because origin moved:\n' +
        '  git fetch origin\n' +
        `  git rebase origin/${branch}\n` +
        '  pnpm release:flow --resume --yes',
    );
  }
}

async function npmHasVersion(name, expected) {
  const doc = await fetchJson(
    `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(expected)}`,
  );
  return Boolean(doc && doc.version === expected);
}

async function publishNpm() {
  if (opts.skipNpm) {
    log('skipped (--skip-npm)');
    return;
  }

  if (opts.resume) {
    const missing = [];
    for (const name of NPM_LIBS) {
      if (await npmHasVersion(name, version)) log(`npm: ${name}@${version} already published`);
      else missing.push(name);
    }
    if (missing.length === 0) {
      log(`all JS packages already report ${version} on npm; skipping publish`);
      return;
    }
    // A half-finished publish cannot re-run `pnpm release` (npm rejects an
    // existing version), so resume publishes only what is still missing.
    log(`resume: publishing ${missing.join(', ')}`);
    for (const name of missing) {
      const result = pnpmRunCaptured(`-r publish --filter ${name} --no-git-checks`);
      if (result.status === 0) continue;
      if (isAlreadyOnNpm(result, version)) {
        warn(`${name}@${version} is already accepted by npm (staged/processing); not publishing it again`);
        continue;
      }
      throw new Error(`pnpm -r publish --filter ${name} --no-git-checks exited with ${result.status}`);
    }
    return;
  }

  // scripts/release.mjs: guard-publish + (no-op) changeset version + sync +
  // publish the three public packages. The CLI is published from CI instead.
  pnpmRun('release');
}

function remoteTagTarget(tag) {
  const result = spawnSync('gh', ['api', `repos/${repo}/commits/${tag}`, '--jq', '.sha'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  if (result.status === 0) return result.stdout.trim();

  const output = `${result.stderr || ''}${result.stdout || ''}`;
  if (/404|Not Found|No commit found/i.test(output)) return null;
  throw new Error(`could not look up tag ${tag}: ${output.trim()}`);
}

function assertTagsAvailable() {
  const head = gitHead();
  for (const tag of tagsFor(version)) {
    const remote = remoteTagTarget(tag);
    if (remote && remote !== head) {
      fail(
        `tag ${tag} already exists on origin at ${remote.slice(0, 7)}; ` +
          `bump to a new version or delete the tag before releasing again`,
      );
    }
  }
}

function createTags() {
  const tags = tagsFor(version);
  const head = gitHead();
  const toPush = [];

  for (const tag of tags) {
    const remote = remoteTagTarget(tag);
    if (remote && remote === head) {
      log(`tag ${tag} already points at HEAD; skipping`);
      continue;
    }
    if (remote) {
      fail(
        `tag ${tag} already exists on origin at ${remote.slice(0, 7)}; ` +
          `bump to a new version or delete the tag before releasing again`,
      );
    }
    toPush.push(tag);
  }

  if (toPush.length === 0) {
    log('all tags already exist on origin; nothing to push');
    return tags;
  }

  for (const tag of toPush) execInherit('git', ['tag', '-f', tag, head]);
  log(`pushing ${toPush.join(', ')}`);
  execInherit('git', ['push', 'origin', ...toPush]);
  return tags;
}

async function findRun(workflow, tag, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const output = execCapture('gh', [
      'run',
      'list',
      '--workflow',
      workflow,
      '--limit',
      '30',
      '--json',
      'databaseId,headBranch,status,conclusion,url,createdAt',
    ]);
    const runs = JSON.parse(output);
    const match = runs.find((run) => run.headBranch === tag);
    if (match) return match;
    await sleep(5000);
  }
  return null;
}

function streamLines(stream, onLine) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    const parts = buffer.split(/\r\n|\r|\n/);
    buffer = parts.pop() ?? '';
    for (const line of parts) if (line) onLine(line);
  });
  stream.on('end', () => {
    if (buffer) onLine(buffer);
  });
}

function watchRun(label, run) {
  return new Promise((done) => {
    log(`${label}: watching ${run.url}`);
    const proc = spawn(
      'gh',
      ['run', 'watch', String(run.databaseId), '--exit-status', '--compact', '--interval', '10'],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    if (proc.stdout) streamLines(proc.stdout, (line) => console.log(`[${label}] ${line}`));
    if (proc.stderr) streamLines(proc.stderr, (line) => console.log(`[${label}] ${line}`));
    proc.on('error', (error) => {
      warn(`${label}: could not watch the run (${error.message})`);
      done(1);
    });
    proc.on('close', (code) => done(code ?? 1));
  });
}

async function watchRuns() {
  runUrls = [];
  const runs = [];

  for (const target of opts.targets) {
    const tag = `${TAG_PREFIX[target]}${version}`;
    const run = await findRun(WORKFLOWS[target], tag, 3 * 60 * 1000);
    if (!run) {
      fail(`no ${WORKFLOWS[target]} run appeared for ${tag}; check https://github.com/${repo}/actions`);
    }
    log(`${target}: run ${run.databaseId} (${run.status})`);
    runUrls.push(run.url);
    runs.push({ target, run });
  }

  const codes = await Promise.all(runs.map(({ target, run }) => watchRun(target, run)));
  const failed = runs.filter((_, index) => codes[index] !== 0);

  for (const { target, run } of runs) {
    const view = tryCapture('gh', ['run', 'view', String(run.databaseId), '--json', 'conclusion,url']);
    const conclusion = view.ok ? JSON.parse(view.stdout).conclusion : 'unknown';
    log(`${target}: ${conclusion}`);
  }

  if (failed.length > 0) {
    fail(`workflow failed: ${failed.map(({ run }) => run.url).join(', ')}`);
  }
}

async function waitForNpm(names, expected, timeoutSeconds) {
  const pending = new Set(names);
  const deadline = Date.now() + timeoutSeconds * 1000;

  while (pending.size > 0) {
    for (const name of [...pending]) {
      const tags = await fetchJson(`https://registry.npmjs.org/-/package/${encodeURIComponent(name)}/dist-tags`);
      if (tags?.latest === expected) {
        pending.delete(name);
        log(`npm: ${name}@${expected}`);
      }
    }
    if (pending.size === 0) break;
    if (Date.now() >= deadline) break;
    await sleep(10000);
  }

  return [...pending];
}

async function verifyArtifacts() {
  const npmNames = [];
  if (!opts.skipNpm) npmNames.push(...NPM_LIBS);
  if (opts.targets.has('cli')) npmNames.push(...NPM_CLI);

  if (npmNames.length > 0) {
    log(`waiting up to ${opts.npmWait}s for npm to report ${version}`);
    const missing = await waitForNpm(npmNames, version, opts.npmWait);
    if (missing.length > 0) {
      warn(`npm does not report ${version} for: ${missing.join(', ')}`);
      warn('the registry CDN can lag a few minutes; re-check with `npm view <pkg> version`');
    }
  }

  if (!opts.targets.has('desktop')) return;

  const tag = `${TAG_PREFIX.desktop}${version}`;
  const view = await (async () => {
    let attempt = { ok: false };
    for (let retry = 0; retry < 3; retry += 1) {
      attempt = tryCapture('gh', ['release', 'view', tag, '--json', 'isDraft,url,assets']);
      if (attempt.ok) break;
      await sleep(5000);
    }
    return attempt;
  })();

  if (!view.ok) {
    warn(`GitHub Release ${tag} not found: ${view.stderr || view.stdout}`);
    return;
  }

  const release = JSON.parse(view.stdout);
  releaseUrl = release.url;
  log(`release: ${release.url} (${release.assets.length} asset(s), ${release.isDraft ? 'draft' : 'published'})`);
  for (const asset of release.assets) log(`  ${asset.name}  ${(asset.size / 1024 / 1024).toFixed(2)} MB`);

  if (!release.isDraft) return;

  const shouldPublish = opts.publishDesktop || (!opts.yes && (await confirm(`Publish ${tag} now?`, false)));
  if (shouldPublish) {
    execInherit('gh', ['release', 'edit', tag, '--draft=false']);
    log(`published ${tag}`);
  } else {
    log(`left as draft; publish later with: gh release edit ${tag} --draft=false`);
  }
}

function printSummary() {
  console.log('\n[release] summary');
  console.log(`  version : ${version}`);
  console.log(`  commit  : ${headSha.slice(0, 7) || gitHead().slice(0, 7)}`);
  console.log(`  tags    : ${tagsFor(version).join(', ')}`);
  if (opts.skipNpm) console.log('  npm libs: skipped');
  if (runUrls.length > 0) {
    for (const url of runUrls) console.log(`  run     : ${url}`);
  }
  if (releaseUrl) console.log(`  release : ${releaseUrl}`);
}

async function dryRun() {
  preflight();
  printPlan({ planned: true });
  console.log('\n[release] dry run: no changeset, commit, publish or tag was made');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  version = julywarePackages()[0]?.version ?? '';

  if (opts.dryRun) {
    await dryRun();
    return;
  }

  const plan = [['Preflight', preflight]];
  if (!opts.resume) {
    plan.push(['Changeset', ensureChangeset]);
    plan.push(['Version bump', versionBump]);
    plan.push(['Release commit', commitRelease]);
  }
  plan.push(['Confirm', confirmPlan]);
  plan.push(['Push', pushBranch]);
  if (!opts.skipNpm) plan.push(['npm publish', publishNpm]);
  plan.push(['Tags', createTags]);
  if (!opts.noWatch) {
    plan.push(['CI', watchRuns]);
    plan.push(['Verify', verifyArtifacts]);
  }

  for (let index = 0; index < plan.length; index += 1) {
    const [title, run] = plan[index];
    step(index + 1, plan.length, title);
    await run();
  }

  headSha = gitHead();

  if (!opts.noWatch) printSummary();
  else log('tags pushed; CI was not watched (--no-watch)');
}

main().catch((error) => {
  fail(error.message);
});