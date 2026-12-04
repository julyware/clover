import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import {
  assertProtectedTokens,
  assertTargetCompatible,
  buildTranslatedDictionary,
  collectStringLeaves,
  countMisorderedKeys,
  countMissingLeaves,
  detectEol,
  detectIndent,
  existingTranslations,
  jsonPointer,
  keyOrderOf,
  mergeKeyOrder,
  missingAnchors,
  normalizeEndpoint,
  reorderDictionary,
  redactSecrets,
  runCli,
  sha256,
  splitBatches,
  summarizeApiError,
  validateTranslationRows,
} from './translate-locales.mjs';

test('collectStringLeaves emits stable JSON pointers for nested and escaped keys', () => {
  const records = collectStringLeaves({
    'root/key~': 'Top-level',
    settings: { title: 'Settings' },
  });

  assert.deepEqual(records, [
    { id: '/root~1key~0', path: ['root/key~'], source: 'Top-level' },
    { id: '/settings/title', path: ['settings', 'title'], source: 'Settings' },
  ]);
  assert.equal(jsonPointer(['a/b', '~key']), '/a~1b/~0key');
});

test('target compatibility allows missing keys but rejects extras and type mismatches', () => {
  assert.doesNotThrow(() => assertTargetCompatible(
    { app: { title: 'Title', description: 'Description' } },
    { app: { title: 'Titre' } },
    'fr-FR',
  ));
  assert.throws(
    () => assertTargetCompatible({ app: { title: 'Title' } }, { app: { extra: 'x' } }, 'fr-FR'),
    /Unexpected key/,
  );
  assert.throws(
    () => assertTargetCompatible({ app: { title: 'Title' } }, { app: 'Titre' }, 'fr-FR'),
    /structure mismatch/,
  );
});

test('splitBatches budgets the request entries instead of the manifest records', () => {
  const records = [
    { id: '/a', path: ['a'], source: 'one' },
    { id: '/b', path: ['b'], source: 'two' },
    { id: '/c', path: ['c'], source: 'three' },
  ];
  const entryChars = (record) => JSON.stringify({ id: record.id, text: record.source }).length;
  const recordChars = (record) => JSON.stringify(record).length;

  const tight = splitBatches(records, entryChars(records[0]) + 1);
  assert.deepEqual(tight.flat(), records);
  assert.equal(tight.length, 3);

  const roomForTwo = entryChars(records[0]) + 1 + entryChars(records[1]);
  assert.equal(splitBatches(records, roomForTwo).length, 2);
  assert.ok(roomForTwo < recordChars(records[0]) + recordChars(records[1]));
});

test('translation validation enforces exact IDs, non-empty values, and protected tokens', () => {
  const records = [{ id: '/message', path: ['message'], source: 'Hello {{name}} <b>world</b> `code`' }];
  const translated = validateTranslationRows(records, [{
    id: '/message',
    translation: 'こんにちは {{name}} <b>世界</b> `code`',
  }]);
  assert.equal(translated.get('/message'), 'こんにちは {{name}} <b>世界</b> `code`');

  assert.throws(
    () => validateTranslationRows(records, [{ id: '/message', translation: 'こんにちは <b>世界</b> `code`' }]),
    /Protected token mismatch/,
  );
  assert.throws(
    () => validateTranslationRows(records, [{ id: '/other', translation: 'translated' }]),
    /unknown id/,
  );
  assert.throws(
    () => validateTranslationRows(records, []),
    /missing 1 id/,
  );
  assert.throws(
    () => validateTranslationRows(records, [
      { id: '/message', translation: 'こんにちは {{name}} <b>世界</b> `code`' },
      { id: '/message', translation: 'こんにちは {{name}} <b>世界</b> `code`' },
    ]),
    /duplicate id/,
  );
  assert.throws(
    () => validateTranslationRows(records, [{ id: '/message', translation: '   ' }]),
    /empty/,
  );
});

test('translation output keeps the target order and inserts new keys in place', () => {
  const source = { first: 'First', nested: { second: 'Second' }, added: 'Added' };
  const target = { nested: { second: 'Deuxième' }, first: 'Premier' };
  const records = collectStringLeaves(source);
  const translated = validateTranslationRows(records, [
    { id: '/first', translation: 'Primero' },
    { id: '/nested/second', translation: 'Segundo' },
    { id: '/added', translation: 'Agregado' },
  ]);

  const result = buildTranslatedDictionary(source, target, records, translated);
  assert.deepEqual(result, {
    nested: { second: 'Segundo' },
    added: 'Agregado',
    first: 'Primero',
  });
  assert.deepEqual(Object.keys(result), ['nested', 'added', 'first']);
  assert.deepEqual(source, { first: 'First', nested: { second: 'Second' }, added: 'Added' });
});

test('protected token checks preserve URLs and markup as well as placeholders', () => {
  assert.doesNotThrow(() => assertProtectedTokens(
    'Open https://example.com/docs <b>{{name}}</b>',
    'Öffnen https://example.com/docs <b>{{name}}</b>',
  ));
  assert.throws(
    () => assertProtectedTokens('Open https://example.com/docs', 'Open https://example.com/help'),
    /Protected token mismatch/,
  );
  assert.doesNotThrow(() => assertProtectedTokens(
    'The address must start with http:// or https://',
    '주소는 http:// 또는 https://로 시작해야 합니다',
  ));
  assert.doesNotThrow(() => assertProtectedTokens(
    'Open https://example.com/docs.',
    'https://example.com/docs.를 엽니다.',
  ));
  assert.doesNotThrow(() => assertProtectedTokens(
    'file:/// or https:// URI',
    'file:/// 또는 https:// URI',
  ));
  assert.throws(
    () => assertProtectedTokens(
      'The address must start with http:// or https://',
      '주소는 http://로 시작해야 합니다',
    ),
    /Protected token mismatch \(URL\)/,
  );
  assert.doesNotThrow(() => assertProtectedTokens(
    'file:/// or https:// URI',
    'file:/// 또는 https://URI 형식',
  ));
  assert.throws(
    () => assertProtectedTokens('file:/// or https:// URI', 'file:// 또는 https:// URI'),
    /Protected token mismatch \(URL\)/,
  );
  assert.throws(
    () => assertProtectedTokens(
      'Visit https://example.com/docs',
      'https://example.com/other 페이지를 방문하세요',
    ),
    /Protected token mismatch \(URL\)/,
  );
});

test('indent detection retains two-space and four-space locale formatting', () => {
  assert.equal(detectIndent('{\n  "a": {\n    "b": "c"\n  }\n}'), 2);
  assert.equal(detectIndent('{\n    "a": {\n        "b": "c"\n    }\n}'), 4);
});

test('line ending detection keeps the locale file style', () => {
  assert.equal(detectEol('{\r\n  "a": "b"\r\n}\r\n'), '\r\n');
  assert.equal(detectEol('{\n  "a": "b"\n}\n'), '\n');
});

test('reorderDictionary aligns key order without adding or dropping keys', () => {
  const source = { app: { title: 'Title', hello: 'Hello', help: 'Help' }, tail: 'Tail' };
  const target = { app: { help: 'Aide', title: 'Titre' }, tail: 'Queue' };

  const reordered = reorderDictionary(source, target);
  assert.deepEqual(Object.keys(reordered.app), ['title', 'help']);
  assert.deepEqual(reordered, { app: { title: 'Titre', help: 'Aide' }, tail: 'Queue' });
  assert.deepEqual(target, { app: { help: 'Aide', title: 'Titre' }, tail: 'Queue' });
});

test('mergeKeyOrder places new keys next to their source neighbours', () => {
  assert.deepEqual(mergeKeyOrder(['a', 'b', 'c', 'd'], ['a', 'c', 'd']), ['a', 'b', 'c', 'd']);
  assert.deepEqual(mergeKeyOrder(['a', 'b', 'c'], ['a', 'c']), ['a', 'b', 'c']);
  assert.deepEqual(mergeKeyOrder(['a', 'b', 'c'], ['b', 'c']), ['a', 'b', 'c']);
  assert.deepEqual(mergeKeyOrder(['a', 'b', 'c'], []), ['a', 'b', 'c']);
  assert.deepEqual(mergeKeyOrder(['a', 'x', 'y', 'b'], ['a', 'b']), ['a', 'x', 'y', 'b']);
  assert.deepEqual(mergeKeyOrder(['a', 'b'], ['b', 'a']), ['b', 'a']);
});

test('missingAnchors collapses a missing subtree and reports its neighbour', () => {
  const source = {
    app: { title: 'Title', hello: 'Hello', help: 'Help' },
    search: { title: 'Search', placeholder: 'Search files' },
    tail: 'Tail',
    extra: 'Extra',
  };
  const target = { app: { title: 'Titre', help: 'Aide' }, tail: 'Queue' };

  assert.deepEqual(missingAnchors(source, target), [
    { id: '/app/hello', after: '/app/title', parent: '/app', subtree: false },
    { id: '/search', after: '/app', parent: null, subtree: true },
    { id: '/extra', after: '/tail', parent: null, subtree: false },
  ]);
  assert.equal(countMissingLeaves(source, target), 4);
});

test('existingTranslations skips blanks and broken placeholders', () => {
  const source = [
    { id: '/a', path: ['a'], source: 'Hello {{name}}' },
    { id: '/b', path: ['b'], source: 'Blank' },
    { id: '/c', path: ['c'], source: 'Broken {{name}}' },
  ];
  const target = { a: 'Bonjour {{name}}', b: '   ', c: 'Cassé' };

  assert.deepEqual([...existingTranslations(target, source)], [['/a', 'Bonjour {{name}}']]);
});

test('key order comparison spots moved keys at any depth', () => {
  const before = { app: { help: 'a', title: 'b' }, tail: 'c' };
  const after = { app: { title: 'b', help: 'a' }, tail: 'c' };

  assert.deepEqual(keyOrderOf(after), ['/app', '/app/title', '/app/help', '/tail']);
  assert.equal(countMisorderedKeys(keyOrderOf(before), keyOrderOf(after)), 2);
  assert.equal(countMisorderedKeys(keyOrderOf(after), keyOrderOf(after)), 0);
});

test('endpoint normalization accepts a base URL or a full chat-completions URL', () => {
  assert.equal(
    normalizeEndpoint('https://translation.example/compatible-mode/v1/'),
    'https://translation.example/compatible-mode/v1/chat/completions',
  );
  assert.equal(
    normalizeEndpoint('https://translation.example/v1/chat/completions'),
    'https://translation.example/v1/chat/completions',
  );
});

test('API error summaries provide useful details without exposing the API key', () => {
  assert.equal(
    summarizeApiError('{"error":{"message":"invalid token secret-value"}}', 'secret-value'),
    'invalid token [redacted]',
  );
  assert.equal(summarizeApiError('<html>bad gateway</html>'), '');
  assert.equal(redactSecrets('echo secret-value; Bearer another-secret', 'secret-value'), 'echo [redacted]; Bearer [redacted]');
});

test('one-command run translates, validates, and resumes without changing the locale by default', async () => {
  let requestCount = 0;
  let firstPayload = null;
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) {
      body += chunk;
    }

    const payload = JSON.parse(body);
    const prompt = JSON.parse(payload.messages[1].content);
    firstPayload ??= prompt;
    requestCount += 1;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            translations: prompt.strings.map(({ id, text }) => ({ id, translation: text })),
          }),
        },
      }],
    }));
  });

  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'clover-i18n-test-'));
  const workDirectory = path.join(temporaryDirectory, 'work');
  const targetLocalePath = path.resolve('packages/assistant/public/i18n/ar-SA.json');
  const targetLocaleBefore = fs.readFileSync(targetLocalePath, 'utf8');
  const previousEnvironment = {
    endpoint: process.env.CLOVER_TRANSLATION_API_URL,
    model: process.env.CLOVER_TRANSLATION_MODEL,
    key: process.env.CLOVER_TRANSLATION_API_KEY,
  };

  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    process.env.CLOVER_TRANSLATION_API_URL = `http://127.0.0.1:${address.port}/v1/chat/completions`;
    process.env.CLOVER_TRANSLATION_MODEL = 'local-test-model';
    delete process.env.CLOVER_TRANSLATION_API_KEY;

    await runCli([
      'run',
      '--locale', 'ar-SA',
      '--work-dir', workDirectory,
      '--max-chars', '12000',
      '--concurrency', '2',
    ]);

    const sourceContent = fs.readFileSync(path.resolve('packages/assistant/public/i18n/en-US.json'), 'utf8');
    const workDir = path.join(
      workDirectory,
      'en-US-to-ar-SA',
      `${sha256(sourceContent).slice(0, 12)}-${sha256(targetLocaleBefore).slice(0, 12)}`,
    );
    const manifestPath = path.join(workDir, 'manifest.json');
    const resultPath = path.join(workDir, 'translations.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const results = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.equal(results.translations.length, manifest.records.length);
    assert.ok(requestCount > 1);
    assert.ok(requestCount < manifest.records.length);
    assert.deepEqual(Object.keys(firstPayload.strings[0]), ['id', 'text']);

    const requestsAfterFirstRun = requestCount;
    await runCli(['run', '--locale', 'ar-SA', '--work-dir', workDirectory]);
    assert.equal(requestCount, requestsAfterFirstRun);
    assert.equal(fs.readFileSync(targetLocalePath, 'utf8'), targetLocaleBefore);
  } finally {
    if (server.listening) {
      server.close();
      await once(server, 'close');
    }
    if (previousEnvironment.endpoint === undefined) delete process.env.CLOVER_TRANSLATION_API_URL;
    else process.env.CLOVER_TRANSLATION_API_URL = previousEnvironment.endpoint;
    if (previousEnvironment.model === undefined) delete process.env.CLOVER_TRANSLATION_MODEL;
    else process.env.CLOVER_TRANSLATION_MODEL = previousEnvironment.model;
    if (previousEnvironment.key === undefined) delete process.env.CLOVER_TRANSLATION_API_KEY;
    else process.env.CLOVER_TRANSLATION_API_KEY = previousEnvironment.key;
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('incremental run translates only the strings the target is missing', async () => {
  const fixtureDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'clover-i18n-missing-'));
  const workDirectory = path.join(fixtureDirectory, 'work');
  fs.writeFileSync(path.join(fixtureDirectory, 'en-US.json'), `${JSON.stringify({
    app: { title: 'Title', hello: 'Hello {{name}}', help: 'Help', blank: 'Blank' },
    tail: 'Tail',
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(fixtureDirectory, 'xx-XX.json'), `${JSON.stringify({
    app: { title: 'Titre', help: 'Aide', blank: '  ' },
    tail: 'Queue',
  }, null, 2)}\n`);

  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) {
      body += chunk;
    }
    const payload = JSON.parse(body);
    const prompt = JSON.parse(payload.messages[1].content);
    requests.push(prompt.strings.map(({ id, text }) => ({ id, text })));
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            translations: prompt.strings.map(({ id, text }) => ({
              id,
              translation: text.replace('Hello', 'Bonjour').replace('Blank', 'Vide'),
            })),
          }),
        },
      }],
    }));
  });

  const previousDirectory = process.env.CLOVER_LOCALE_DIR;
  const previousEnvironment = {
    endpoint: process.env.CLOVER_TRANSLATION_API_URL,
    model: process.env.CLOVER_TRANSLATION_MODEL,
    key: process.env.CLOVER_TRANSLATION_API_KEY,
  };

  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    process.env.CLOVER_LOCALE_DIR = fixtureDirectory;
    process.env.CLOVER_TRANSLATION_API_URL = `http://127.0.0.1:${address.port}/v1/chat/completions`;
    process.env.CLOVER_TRANSLATION_MODEL = 'local-test-model';
    delete process.env.CLOVER_TRANSLATION_API_KEY;

    await runCli(['run', '--locale', 'xx-XX', '--work-dir', workDirectory, '--missing', '--write']);

    assert.deepEqual(requests, [[
      { id: '/app/hello', text: 'Hello {{name}}' },
      { id: '/app/blank', text: 'Blank' },
    ]]);

    const written = JSON.parse(fs.readFileSync(path.join(fixtureDirectory, 'xx-XX.json'), 'utf8'));
    assert.deepEqual(written, {
      app: { title: 'Titre', hello: 'Bonjour {{name}}', help: 'Aide', blank: 'Vide' },
      tail: 'Queue',
    });
    assert.deepEqual(Object.keys(written.app), ['title', 'hello', 'help', 'blank']);

    await runCli(['run', '--locale', 'xx-XX', '--work-dir', workDirectory, '--missing', '--write']);
    assert.equal(requests.length, 1);
  } finally {
    if (server.listening) {
      server.close();
      await once(server, 'close');
    }
    if (previousDirectory === undefined) delete process.env.CLOVER_LOCALE_DIR;
    else process.env.CLOVER_LOCALE_DIR = previousDirectory;
    if (previousEnvironment.endpoint === undefined) delete process.env.CLOVER_TRANSLATION_API_URL;
    else process.env.CLOVER_TRANSLATION_API_URL = previousEnvironment.endpoint;
    if (previousEnvironment.model === undefined) delete process.env.CLOVER_TRANSLATION_MODEL;
    else process.env.CLOVER_TRANSLATION_MODEL = previousEnvironment.model;
    if (previousEnvironment.key === undefined) delete process.env.CLOVER_TRANSLATION_API_KEY;
    else process.env.CLOVER_TRANSLATION_API_KEY = previousEnvironment.key;
    fs.rmSync(fixtureDirectory, { recursive: true, force: true });
  }
});
