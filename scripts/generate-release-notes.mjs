#!/usr/bin/env node
// Generate a user-facing GitHub Release body for a Clover release.
//
// The generated changelog is intentionally limited to conventional commits that
// can affect users. Release/version-only, documentation, test, CI, refactor and
// other internal commits are omitted. Summaries from the current version's
// package changelogs are merged in, then duplicates are removed.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TAG_PREFIX = 'clover-desktop-v';
const INTRO = 'Clover desktop installers.';
const SECTIONS = ['Core', 'CLI', 'Assistant', 'Desktop', 'SDK', 'Extensions'];
const INTERNAL_TYPES = new Set(['chore', 'ci', 'docs', 'test', 'build', 'style', 'refactor', 'revert']);
const IMPROVEMENT_TYPES = new Set(['feat', 'perf', 'other']);
const INCLUDE_TYPES = new Set(['feat', 'fix', 'perf', 'other']);

const DOWNLOADS = [
  'Download the package for your platform below:',
  '- Windows: `.msi` or `-setup.exe`',
  '- macOS: `.dmg` (Apple Silicon / Intel)',
  '- Linux: `.AppImage`, `.deb` or `.rpm`',
].join('\n');

const CONVENTIONAL_COMMIT = /^(feat|fix|perf|refactor|docs|test|chore|ci|build|style|revert)(?:\(([^)]+)\))?(!)?\s*:\s*(.+)$/i;

function cleanDescription(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function stripAutomationPrefix(value) {
  return String(value ?? '').replace(/^\[virtualagent\]\s*/i, '').trim();
}

function firstLine(value) {
  return String(value ?? '').split(/\r?\n/, 1)[0];
}

function formatDescription(value) {
  const cleaned = cleanDescription(value);
  if (!cleaned) return '';
  const sentence = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

function titleCase(value) {
  const smallWords = new Set(['a', 'an', 'and', 'as', 'at', 'by', 'for', 'in', 'of', 'on', 'or', 'the', 'to', 'with']);
  const words = cleanDescription(value)
    .replace(/[.!?]+$/, '')
    .replace(/\s+\(#\d+\)$/, '')
    .split(/\s+/)
    .filter(Boolean);

  return words
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (word === word.toUpperCase() || /[A-Z].*[A-Z]/.test(word)) return word;
      if (index > 0 && index < words.length - 1 && smallWords.has(lower)) return lower;
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(' ');
}

export function parseConventionalCommit(input) {
  const commit = typeof input === 'string' ? { subject: input } : (input ?? {});
  const rawSubject = stripAutomationPrefix(firstLine(commit.subject ?? commit.title ?? commit.message ?? ''));
  const match = rawSubject.match(CONVENTIONAL_COMMIT);

  if (!match) {
    return {
      type: 'other',
      scope: '',
      description: cleanDescription(rawSubject),
      breaking: false,
      rawSubject,
    };
  }

  return {
    type: match[1].toLowerCase(),
    scope: (match[2] || '').trim().toLowerCase(),
    description: cleanDescription(match[4]),
    breaking: match[3] === '!' || /BREAKING[ -]CHANGE/.test(String(commit.message ?? '')),
    rawSubject,
  };
}

function hasScope(scope, names) {
  return names.some((name) => scope === name || scope.includes(name));
}

export function sectionForCommit(input) {
  return sectionForParsedCommit(parseConventionalCommit(input));
}

function sectionForParsedCommit(commit) {
  const scope = commit.scope;
  const haystack = `${scope} ${commit.description}`.toLowerCase();

  if (hasScope(scope, ['desktop', 'tauri', 'clover64'])) return 'Desktop';
  if (hasScope(scope, ['assistant', 'ui', 'i18n', 'menu', 'layout', 'welcome', 'titlebar', 'community-widget'])) return 'Assistant';
  if (hasScope(scope, ['cli', 'clover-cli', 'server-rust', 'command', 'commands', 'run', 'serve', 'pty'])) return 'CLI';
  if (hasScope(scope, ['sdk', 'client'])) return 'SDK';
  // Only match API explicitly; broad API-related product changes still belong to Core.
  if (scope === 'api') return 'SDK';
  if (hasScope(scope, ['mcp', 'plugin', 'plugins', 'skill', 'skills', 'extension', 'extensions', 'agents'])) return 'Extensions';
  if (hasScope(scope, ['core', 'server', 'server-legacy', 'clover-server', 'common', 'acp', 'clover'])) return 'Core';

  if (!scope) {
    if (/\bdesktop\b|\btauri\b/.test(haystack)) return 'Desktop';
    if (/\bassistant\b|\bclover-ui\b|\bi18n\b/.test(haystack)) return 'Assistant';
    if (/\bcli\b|\bclover-cli\b|\bclover run\b|\bclover serve\b/.test(haystack)) return 'CLI';
    if (/\bsdk\b|\bclient\b/.test(haystack)) return 'SDK';
    if (/\bmcp\b|\bplugins?\b|\bskills?\b/.test(haystack)) return 'Extensions';
  }

  return 'Core';
}

function shouldInclude(commit) {
  if (!commit.description) return false;
  if (!INCLUDE_TYPES.has(commit.type)) return false;
  if (INTERNAL_TYPES.has(commit.type)) return false;

  const raw = commit.rawSubject.toLowerCase();
  if (/^(release|chore|docs|test|ci|build)\b/.test(raw)) return false;
  if (/\b(release checkpoint|release changeset|version bump)\b/.test(raw)) return false;
  return true;
}

function renderBullet(commit) {
  return `- ${formatDescription(commit.description)}`;
}

function renderHighlight(commit) {
  const title = titleCase(commit.description);
  return `- **${title || formatDescription(commit.description)}**: ${formatDescription(commit.description)}`;
}

function sectionForRendering(commit) {
  const section = sectionForParsedCommit(commit);
  return SECTIONS.includes(section) ? section : 'Core';
}

function renderSection(name, improvements, bugFixes) {
  const blocks = [`### ${name}`];
  if (improvements.length > 0) blocks.push(`#### Improvements\n\n${improvements.join('\n')}`);
  if (bugFixes.length > 0) blocks.push(`#### Bug fixes\n\n${bugFixes.join('\n')}`);
  return blocks.join('\n\n');
}

export function renderReleaseNotes(inputCommits) {
  const commits = (Array.isArray(inputCommits) ? inputCommits : [])
    .map((commit) => parseConventionalCommit(commit))
    .filter(shouldInclude);

  const highlights = [
    ...commits.filter((commit) => IMPROVEMENT_TYPES.has(commit.type)),
    ...commits.filter((commit) => commit.type === 'fix'),
  ].slice(0, 5);

  const sections = new Map(SECTIONS.map((name) => [name, { improvements: [], bugFixes: [] }]));
  for (const commit of commits) {
    const section = sections.get(sectionForRendering(commit));
    if (commit.type === 'fix') section.bugFixes.push(renderBullet(commit));
    else section.improvements.push(renderBullet(commit));
  }

  const blocks = [];
  if (highlights.length > 0) {
    blocks.push(`### Highlights\n\n${highlights.map(renderHighlight).join('\n')}`);
  }

  for (const name of SECTIONS) {
    const section = sections.get(name);
    if (section.improvements.length === 0 && section.bugFixes.length === 0) continue;
    blocks.push(renderSection(name, section.improvements, section.bugFixes));
  }

  return blocks.join('\n\n');
}

function commitKey(input) {
  return parseConventionalCommit(input)
    .description.toLowerCase()
    .replace(/[.!?]+$/, '')
    .replace(/\s+\(#\d+\)$/, '')
    .trim();
}

export function mergeUniqueCommits(inputCommits) {
  const seen = new Set();
  const merged = [];
  for (const commit of Array.isArray(inputCommits) ? inputCommits : []) {
    const key = commitKey(commit);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(commit);
  }
  return merged;
}

export function renderReleaseBody(inputCommits, options = {}) {
  const intro = options.intro ?? INTRO;
  const downloads = options.downloads ?? DOWNLOADS;
  const releaseNotes = renderReleaseNotes(mergeUniqueCommits(inputCommits));
  const blocks = [intro];
  if (releaseNotes) blocks.push(releaseNotes);
  if (downloads) blocks.push(`### Downloads\n\n${downloads}`);
  return `${blocks.filter(Boolean).join('\n\n').trimEnd()}\n`;
}

function execCapture(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
    throw new Error(`${command} ${args.join(' ')} exited with ${result.status}${output ? `\n${output}` : ''}`);
  }
  return result.stdout || '';
}

function tryCapture(command, args) {
  const result = spawnSync(command, args, { cwd: ROOT, encoding: 'utf8' });
  return {
    ok: !result.error && result.status === 0,
    stdout: (result.stdout || '').trim(),
    stderr: (result.stderr || '').trim(),
  };
}

function listReleaseTags() {
  const result = tryCapture('git', ['tag', '--list', `${TAG_PREFIX}*`, '--sort=-version:refname']);
  return result.ok ? result.stdout.split(/\r?\n/).filter(Boolean) : [];
}

function tagVersion(tag) {
  const match = tag.match(/^clover-desktop-v(\d+)\.(\d+)\.(\d+)$/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compareVersions(a, b) {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

export function selectPreviousTag(tags, currentTag) {
  const currentVersion = tagVersion(currentTag);
  return (
    tags
      .filter((tag) => {
        if (tag === currentTag) return false;
        const version = tagVersion(tag);
        if (!version) return false;
        if (!currentVersion) return true;
        return compareVersions(version, currentVersion) < 0;
      })
      .sort((a, b) => compareVersions(tagVersion(b), tagVersion(a)))[0] ?? null
  );
}

function readCommits(base, head) {
  const range = base ? `${base}..${head}` : head;
  const args = [
    'log',
    '--no-merges',
    '--format=%h%x1f%s',
    range,
    '--',
    '.',
    ':(exclude)pnpm-lock.yaml',
    ':(exclude)pnpm-workspace.yaml',
  ];
  const output = execCapture('git', args);
  return output
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [hash, subject] = line.split('\x1f');
      return { hash, subject: subject || '' };
    });
}

export function extractCurrentVersionChanges(changelog, version) {
  const lines = String(changelog ?? '').split(/\r?\n/);
  const wanted = `## ${version}`;
  let inSection = false;
  const sectionLines = [];

  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      if (inSection) break;
      inSection = line.trim() === wanted || line.trim().startsWith(`${wanted} `);
      continue;
    }
    if (inSection) sectionLines.push(line);
  }

  return sectionLines
    .filter((line) => /^\s*-\s+/.test(line))
    .map((line) =>
      line
        .replace(/^\s*-\s+/, '')
        .replace(/^[0-9a-f]{5,40}:\s*/i, '')
        .trim(),
    )
    .filter((line) => line && !/^No changes in this release\.$/i.test(line) && !/^Updated dependencies\b/i.test(line))
    .filter((line) => !/^@?[^@\s]+@\d+\.\d+\.\d+$/.test(line));
}

function readCurrentVersionChanges(version) {
  const packagesRoot = join(ROOT, 'packages');
  if (!existsSync(packagesRoot)) return [];

  const summaries = [];
  for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const changelogPath = join(packagesRoot, entry.name, 'CHANGELOG.md');
    if (!existsSync(changelogPath)) continue;
    summaries.push(...extractCurrentVersionChanges(readFileSync(changelogPath, 'utf8'), version));
  }

  return [...new Set(summaries)];
}

function readCurrentVersion() {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'packages', 'desktop', 'package.json'), 'utf8'));
  return manifest.version;
}

function parseArgs(argv) {
  const opts = {
    version: null,
    tag: null,
    from: null,
    to: 'HEAD',
    output: null,
    print: false,
  };

  const value = (name, inline, index) => {
    if (inline !== undefined) return inline;
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`${name} needs a value`);
    return next;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    const eq = raw.indexOf('=');
    const name = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);

    switch (name) {
      case '--version':
        opts.version = value(name, inline, index);
        if (inline === undefined) index += 1;
        break;
      case '--tag':
        opts.tag = value(name, inline, index);
        if (inline === undefined) index += 1;
        break;
      case '--from':
        opts.from = value(name, inline, index);
        if (inline === undefined) index += 1;
        break;
      case '--to':
        opts.to = value(name, inline, index);
        if (inline === undefined) index += 1;
        break;
      case '--output':
        opts.output = value(name, inline, index);
        if (inline === undefined) index += 1;
        break;
      case '--print':
        opts.print = true;
        break;
      case '-h':
      case '--help':
        console.log(`Usage: node scripts/generate-release-notes.mjs [options]

Options:
  --version <version>  Release version (default: packages/desktop/package.json)
  --tag <tag>          Release tag (default: clover-desktop-vX.Y.Z)
  --from <tag>         Previous release tag (default: latest earlier clover-desktop-v* tag)
  --to <ref>           Ending ref (default: HEAD)
  --output <file>      Write generated Markdown to a file
  --print              Print generated Markdown to stdout
  -h, --help           Show this help`);
        process.exit(0);
        break;
      default:
        throw new Error(`unknown option "${raw}"`);
    }
  }

  return opts;
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const version = opts.version || readCurrentVersion();
  const tag = opts.tag || `${TAG_PREFIX}${version}`;
  const base = opts.from || selectPreviousTag(listReleaseTags(), tag);
  const commits = readCommits(base, opts.to);
  const currentVersionChanges = readCurrentVersionChanges(version).map((summary) => ({
    subject: `${/^fix\b/i.test(summary) ? 'fix' : 'feat'}: ${summary}`,
  }));

  const body = renderReleaseBody([...currentVersionChanges, ...commits], { intro: INTRO });

  if (opts.output) {
    const outputPath = resolve(ROOT, opts.output);
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, body);
  }

  if (opts.print || !opts.output) process.stdout.write(body);
  return body;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(`[release-notes] error: ${error.message}`);
    process.exitCode = 1;
  });
}
