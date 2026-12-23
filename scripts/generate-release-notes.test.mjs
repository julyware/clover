import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractCurrentVersionChanges,
  parseConventionalCommit,
  renderReleaseBody,
  renderReleaseNotes,
  sectionForCommit,
  selectPreviousTag,
} from './generate-release-notes.mjs';

test('parses conventional commits and strips automation prefixes', () => {
  assert.deepEqual(parseConventionalCommit('[virtualagent] feat(assistant): add project workspace search'), {
    type: 'feat',
    scope: 'assistant',
    description: 'add project workspace search',
    breaking: false,
    rawSubject: 'feat(assistant): add project workspace search',
  });
  assert.equal(parseConventionalCommit('fix: keep X!').description, 'keep X!');
});

test('routes Clover scopes to user-facing release sections', () => {
  assert.equal(sectionForCommit('feat(assistant): add search'), 'Assistant');
  assert.equal(sectionForCommit('feat(desktop): add tray icon'), 'Desktop');
  assert.equal(sectionForCommit('feat(cli): add command'), 'CLI');
  assert.equal(sectionForCommit('feat(core): add protocol'), 'Core');
  assert.equal(sectionForCommit('feat(sdk): expose form'), 'SDK');
  assert.equal(sectionForCommit('feat(mcp): add server'), 'Extensions');
});

test('renders highlights, sections, improvements, and bug fixes while omitting internal commits', () => {
  const output = renderReleaseNotes([
    { subject: '[virtualagent] feat(assistant): add project workspace search' },
    { subject: '[virtualagent] fix(desktop): persist refresh tokens across restarts' },
    { subject: 'fix(core): reconnect stdio servers' },
    { subject: 'feat(sdk): expose session forms' },
    { subject: 'feat(mcp): add registry' },
    { subject: 'docs: update readme' },
    { subject: '[virtualagent] chore: release 3.1.0' },
    { subject: 'test: cover parser' },
    { subject: '[virtualagent] chore: add the release changeset' },
  ]);

  assert.match(output, /^### Highlights/m);
  assert.match(output, /\*\*Add Project Workspace Search\*\*/);
  assert.doesNotMatch(output, /\*\*Add Project Workspace Search\*\*: /);
  assert.match(output, /^### Assistant$/m);
  assert.match(output, /^### Desktop$/m);
  assert.match(output, /^### Core$/m);
  assert.match(output, /^### SDK$/m);
  assert.match(output, /^### Extensions$/m);
  assert.match(output, /^#### Improvements$/m);
  assert.match(output, /^#### Bug fixes$/m);
  assert.doesNotMatch(output, /update readme/i);
  assert.doesNotMatch(output, /release 3\.1\.0/i);
  assert.doesNotMatch(output, /release changeset/i);
  assert.doesNotMatch(output, /cover parser/i);
});

test('omits empty sections', () => {
  assert.equal(renderReleaseNotes([{ subject: 'docs: update readme' }]), '');
  const output = renderReleaseNotes([{ subject: 'fix(desktop): fix crash' }]);
  assert.doesNotMatch(output, /### Core/);
  assert.doesNotMatch(output, /### SDK/);
});

test('mergeUniqueCommits removes duplicate changeset and commit summaries', () => {
  const output = renderReleaseBody([
    { subject: 'feat: add project workspace search' },
    { subject: 'feat(assistant): add project workspace search' },
    { subject: 'feat: Add project workspace search.' },
  ]);
  const occurrences = output.match(/Add project workspace search\./gi) ?? [];
  assert.ok(occurrences.length >= 1);
  assert.doesNotMatch(output, /Add project workspace search\.\n- /i);
  assert.equal(output.match(/#### Improvements\n\n- Add project workspace search\./gi)?.length, 1);
});

test('renderReleaseBody preserves installer downloads', () => {
  const body = renderReleaseBody([{ subject: 'feat(desktop): add tray icon' }]);
  assert.match(body, /^Clover desktop installers\./);
  assert.match(body, /^### Downloads$/m);
  assert.match(body, /Windows: `.msi` or `-setup\.exe`/);
  assert.match(body, /macOS: `.dmg`/);
  assert.match(body, /Linux: `.AppImage`, `.deb` or `.rpm`/);
});

test('extractCurrentVersionChanges reads only the requested version', () => {
  const changelog = `# Changelog

## 3.1.0

### Minor Changes

- 0d3881f: fix some bugs
- add another thing
  continued

## 3.0.0

### Major Changes

- old change
`;
  assert.deepEqual(extractCurrentVersionChanges(changelog, '3.1.0'), ['fix some bugs', 'add another thing']);
  assert.deepEqual(extractCurrentVersionChanges(changelog, '3.0.0'), ['old change']);
});

test('selectPreviousTag chooses the latest earlier stable desktop tag', () => {
  assert.equal(
    selectPreviousTag(
      [
        'clover-desktop-v3.1.0',
        'clover-desktop-v3.0.0',
        'clover-desktop-v2.0.0',
        'clover-cli-v3.0.0',
        'clover-desktop-v3.0.0-beta.1',
      ],
      'clover-desktop-v3.1.0',
    ),
    'clover-desktop-v3.0.0',
  );
});
