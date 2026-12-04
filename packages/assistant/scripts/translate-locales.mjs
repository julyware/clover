#!/usr/bin/env node

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptDir, '..', '..', '..');
const defaultLocaleDirectory = path.join(repositoryRoot, 'packages', 'assistant', 'public', 'i18n');

function localeDirectory() {
  return process.env.CLOVER_LOCALE_DIR
    ? path.resolve(process.env.CLOVER_LOCALE_DIR)
    : defaultLocaleDirectory;
}
const placeholderPattern = /\{\{\s*[^{}]+\s*\}\}|\{[A-Za-z_][\w.-]*\}|%(?:\d+\$)?[sdif]/g;
const markupPattern = /<\/?[A-Za-z][^>]*>/g;
const inlineCodePattern = /`[^`]*`/g;
const urlPattern = /(?:https?|file):\/\/[\x21\x23-\x26\x28-\x3B\x3D-\x7E]*/g;
const protectedTokenPatterns = [
  ['placeholder', placeholderPattern],
  ['markup', markupPattern],
  ['inline-code', inlineCodePattern],
  ['URL', urlPattern],
];

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function normalizeEndpoint(endpoint) {
  const url = new URL(endpoint);
  url.pathname = url.pathname.replace(/\/+$/, '');
  if (!url.pathname.endsWith('/chat/completions')) {
    url.pathname = `${url.pathname}/chat/completions`;
  }
  return url.toString();
}

export function summarizeApiError(responseText, apiKey = '') {
  let detail = '';
  try {
    const body = JSON.parse(responseText);
    const candidate = body?.error?.message ?? body?.message ?? body?.msg;
    if (typeof candidate === 'string') {
      detail = candidate;
    }
  } catch {
    return '';
  }

  return redactSecrets(detail, apiKey).slice(0, 400);
}

export function redactSecrets(value, apiKey = '') {
  let result = value;
  if (apiKey) {
    result = result.replaceAll(apiKey, '[redacted]');
  }
  return result.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
}

export function jsonPointer(pathSegments) {
  return `/${pathSegments.map((segment) => String(segment).replace(/~/g, '~0').replace(/\//g, '~1')).join('/')}`;
}

export function collectStringLeaves(dictionary) {
  if (!isPlainObject(dictionary)) {
    throw new Error('Locale source must be a JSON object.');
  }

  const records = [];
  function visit(value, segments) {
    if (typeof value === 'string') {
      records.push({
        id: jsonPointer(segments),
        path: segments,
        source: value,
      });
      return;
    }

    if (!isPlainObject(value)) {
      throw new Error(`Unsupported non-string locale value at ${jsonPointer(segments)}.`);
    }

    for (const [key, child] of Object.entries(value)) {
      visit(child, [...segments, key]);
    }
  }

  for (const [key, value] of Object.entries(dictionary)) {
    visit(value, [key]);
  }

  return records;
}

export function assertTargetCompatible(source, target, targetLocale) {
  if (!isPlainObject(source) || !isPlainObject(target)) {
    throw new Error(`Locale ${targetLocale} must contain a JSON object.`);
  }

  function visit(sourceValue, targetValue, segments) {
    if (targetValue === undefined) {
      return;
    }

    if (isPlainObject(sourceValue)) {
      if (!isPlainObject(targetValue)) {
        throw new Error(`Locale structure mismatch in ${targetLocale} at ${jsonPointer(segments)}.`);
      }

      for (const key of Object.keys(targetValue)) {
        if (!Object.prototype.hasOwnProperty.call(sourceValue, key)) {
          throw new Error(`Unexpected key in ${targetLocale}: ${jsonPointer([...segments, key])}.`);
        }
      }

      for (const [key, child] of Object.entries(sourceValue)) {
        visit(child, targetValue[key], [...segments, key]);
      }
      return;
    }

    if (typeof sourceValue !== 'string' || typeof targetValue !== 'string') {
      throw new Error(`Locale value type mismatch in ${targetLocale} at ${jsonPointer(segments)}.`);
    }
  }

  visit(source, target, []);
}

function toRequestEntry({ id, source }) {
  return { id, text: source };
}

export function splitBatches(records, maxChars) {
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new Error('--max-chars must be a positive integer.');
  }

  const batches = [];
  let batch = [];
  let batchChars = 0;

  for (const record of records) {
    const entryChars = JSON.stringify(toRequestEntry(record)).length;
    const separatorChars = batch.length > 0 ? 1 : 0;
    if (batch.length > 0 && batchChars + separatorChars + entryChars > maxChars) {
      batches.push(batch);
      batch = [];
      batchChars = 0;
    }
    batchChars += (batch.length > 0 ? 1 : 0) + entryChars;
    batch.push(record);
  }

  if (batch.length > 0) {
    batches.push(batch);
  }
  return batches;
}

export function validateTranslationRows(records, translations, { allowPartial = false } = {}) {
  if (!Array.isArray(translations)) {
    throw new Error('Translation response must contain a translations array.');
  }

  const sourceById = new Map(records.map((record) => [record.id, record]));
  const translatedById = new Map();
  for (const entry of translations) {
    if (!entry || typeof entry.id !== 'string' || typeof entry.translation !== 'string') {
      throw new Error('Each translation must contain string id and translation fields.');
    }
    if (!sourceById.has(entry.id)) {
      throw new Error(`Translation response contains an unknown id: ${entry.id}`);
    }
    if (translatedById.has(entry.id)) {
      throw new Error(`Translation response contains a duplicate id: ${entry.id}`);
    }

    if (!entry.translation.trim()) {
      throw new Error(`Translation is empty for ${entry.id}.`);
    }

    assertProtectedTokens(recordForId(sourceById, entry.id).source, entry.translation, entry.id);
    translatedById.set(entry.id, entry.translation);
  }

  if (!allowPartial) {
    const missing = records.filter((record) => !translatedById.has(record.id));
    if (missing.length > 0) {
      throw new Error(`Translation response is missing ${missing.length} id(s), including ${missing[0].id}.`);
    }
  }

  return translatedById;
}

export function mergeKeyOrder(sourceKeys, targetKeys) {
  const result = [...targetKeys];
  sourceKeys.forEach((key, index) => {
    if (result.includes(key)) {
      return;
    }

    let insertAt = -1;
    for (let previous = index - 1; previous >= 0; previous -= 1) {
      const at = result.indexOf(sourceKeys[previous]);
      if (at >= 0) {
        insertAt = at + 1;
        break;
      }
    }
    if (insertAt < 0) {
      insertAt = result.length;
      for (let next = index + 1; next < sourceKeys.length; next += 1) {
        const at = result.indexOf(sourceKeys[next]);
        if (at >= 0) {
          insertAt = at;
          break;
        }
      }
    }
    result.splice(insertAt, 0, key);
  });
  return result;
}

export function missingAnchors(source, target, segments = [], anchors = []) {
  const sourceKeys = Object.keys(source);
  const targetKeys = isPlainObject(target) ? Object.keys(target) : [];
  const targetKeySet = new Set(targetKeys);

  sourceKeys.forEach((key, index) => {
    if (targetKeySet.has(key)) {
      const targetValue = target[key];
      if (isPlainObject(source[key]) && isPlainObject(targetValue)) {
        missingAnchors(source[key], targetValue, [...segments, key], anchors);
      }
      return;
    }

    let anchor = null;
    for (let previous = index - 1; previous >= 0; previous -= 1) {
      if (targetKeySet.has(sourceKeys[previous])) {
        anchor = jsonPointer([...segments, sourceKeys[previous]]);
        break;
      }
    }
    anchors.push({
      id: jsonPointer([...segments, key]),
      after: anchor,
      parent: segments.length > 0 ? jsonPointer(segments) : null,
      subtree: isPlainObject(source[key]),
    });
  });
  return anchors;
}

export function countMissingLeaves(source, target) {
  const targetIds = new Set(collectStringLeaves(target).map((record) => record.id));
  return collectStringLeaves(source).filter((record) => !targetIds.has(record.id)).length;
}

export function existingTranslations(dictionary, source) {
  const sourceById = new Map(source.map((record) => [record.id, record.source]));
  const existing = new Map();
  for (const record of collectStringLeaves(dictionary)) {
    if (!record.source.trim()) {
      continue;
    }

    const sourceText = sourceById.get(record.id);
    if (sourceText === undefined) {
      continue;
    }
    try {
      assertProtectedTokens(sourceText, record.source, record.id);
    } catch {
      continue;
    }
    existing.set(record.id, record.source);
  }
  return existing;
}

export function buildTranslatedDictionary(source, target, records, translatedById) {
  assertTargetCompatible(source, target, 'target');

  function merge(sourceValue, targetValue, segments) {
    if (typeof sourceValue === 'string') {
      const id = jsonPointer(segments);
      if (!translatedById.has(id)) {
        throw new Error(`No translation found for ${id}.`);
      }
      return translatedById.get(id);
    }

    const result = {};
    const targetKeys = isPlainObject(targetValue) ? Object.keys(targetValue) : [];
    const orderedKeys = mergeKeyOrder(Object.keys(sourceValue), targetKeys);
    for (const key of orderedKeys) {
      result[key] = merge(sourceValue[key], targetValue?.[key], [...segments, key]);
    }
    return result;
  }

  return merge(source, target, []);
}

export function reorderDictionary(source, target) {
  if (!isPlainObject(source) || !isPlainObject(target)) {
    throw new Error('Both locales must contain a JSON object.');
  }
  return reorderValue(source, target);
}

function reorderValue(sourceValue, targetValue) {
  if (!isPlainObject(sourceValue) || !isPlainObject(targetValue)) {
    return targetValue;
  }

  const result = {};
  for (const key of Object.keys(sourceValue)) {
    if (Object.prototype.hasOwnProperty.call(targetValue, key)) {
      result[key] = reorderValue(sourceValue[key], targetValue[key]);
    }
  }
  return result;
}

export function keyOrderOf(dictionary, segments = [], order = []) {
  for (const [key, value] of Object.entries(dictionary)) {
    const keyPath = [...segments, key];
    order.push(jsonPointer(keyPath));
    if (isPlainObject(value)) {
      keyOrderOf(value, keyPath, order);
    }
  }
  return order;
}

export function countMisorderedKeys(before, after) {
  const length = Math.min(before.length, after.length);
  let count = 0;
  for (let index = 0; index < length; index += 1) {
    if (before[index] !== after[index]) {
      count += 1;
    }
  }
  return count;
}

export function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

export function detectIndent(text) {
  const indents = text
    .split(/\r?\n/)
    .map((line) => line.match(/^( +)\S/)?.[1].length)
    .filter((indent) => Number.isInteger(indent) && indent > 0);
  return indents.length === 0 ? 2 : Math.min(...indents);
}

export function assertProtectedTokens(source, translation, id = '<unknown>') {
  for (const [tokenType, pattern] of protectedTokenPatterns.slice(0, 3)) {
    const expected = protectedTokens(source, pattern, tokenType);
    const actual = protectedTokens(translation, pattern, tokenType);
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      throw new Error(`Protected token mismatch (${tokenType}) for ${id}.`);
    }
  }

  const expectedUrls = protectedTokens(source, urlPattern, 'URL');
  const actualUrls = protectedTokens(translation, urlPattern, 'URL');
  const unmatchedUrls = [...actualUrls];
  for (const expectedUrl of expectedUrls) {
    const index = unmatchedUrls.findIndex((actualUrl) => (
      isBareUriScheme(expectedUrl)
        ? actualUrl.startsWith(expectedUrl)
        : actualUrl === expectedUrl
    ));
    if (index < 0) {
      throw new Error(`Protected token mismatch (URL) for ${id}.`);
    }
    unmatchedUrls.splice(index, 1);
  }
  if (unmatchedUrls.length > 0) {
    throw new Error(`Protected token mismatch (URL) for ${id}.`);
  }
}

function isBareUriScheme(value) {
  return /^(?:https?:\/\/|file:\/\/\/?)$/.test(value);
}

function protectedTokens(text, pattern, tokenType) {
  const tokens = [...text.matchAll(pattern)].map((match) => match[0]);
  return tokens
    .map((token) => tokenType === 'URL' ? token.replace(/[.,;:!?]+$/, '') : token)
    .sort();
}

function recordForId(recordsById, id) {
  return recordsById.get(id);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonFile(filePath, description) {
  const content = fs.readFileSync(filePath, 'utf8');
  try {
    return { value: JSON.parse(content), content };
  } catch (error) {
    throw new Error(`Could not parse ${description} at ${filePath}: ${error.message}`);
  }
}

function writeJsonAtomically(filePath, value, indent = 2, eol = '\n') {
  const absolutePath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  const temporaryPath = `${absolutePath}.${process.pid}.${randomUUID()}.tmp`;
  const serialized = `${JSON.stringify(value, null, indent)}\n`;
  try {
    fs.writeFileSync(temporaryPath, eol === '\n' ? serialized : serialized.replace(/\n/g, eol), {
      encoding: 'utf8',
      flag: 'wx',
    });
    fs.renameSync(temporaryPath, absolutePath);
  } finally {
    if (fs.existsSync(temporaryPath)) {
      fs.unlinkSync(temporaryPath);
    }
  }
}

function localeFilePath(locale) {
  if (!/^[a-z]{2}-[A-Z]{2}$/.test(locale)) {
    throw new Error(`Invalid locale name: ${locale}`);
  }
  const filePath = path.join(localeDirectory(), `${locale}.json`);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Locale file does not exist: ${filePath}`);
  }
  return filePath;
}

function assertOutputIsNotLocaleFile(outputPath) {
  const output = path.resolve(outputPath);
  const protectedLocaleFiles = fs.readdirSync(localeDirectory())
    .filter((name) => name.endsWith('.json'))
    .map((name) => path.resolve(localeDirectory(), name));
  if (protectedLocaleFiles.includes(output)) {
    throw new Error('Use --write with the apply command to modify a locale JSON file.');
  }
}

function readManifest(filePath) {
  const { value, content } = parseJsonFile(path.resolve(filePath), 'manifest');
  if (
    !isPlainObject(value)
    || value.version !== 1
    || typeof value.sourceLocale !== 'string'
    || typeof value.targetLocale !== 'string'
    || typeof value.sourceSha256 !== 'string'
    || typeof value.targetSha256 !== 'string'
    || !Array.isArray(value.records)
  ) {
    throw new Error('Invalid translation manifest.');
  }

  const seen = new Set();
  for (const record of value.records) {
    if (
      !record
      || typeof record.id !== 'string'
      || !Array.isArray(record.path)
      || !record.path.every((part) => typeof part === 'string')
      || typeof record.source !== 'string'
      || record.id !== jsonPointer(record.path)
      || seen.has(record.id)
    ) {
      throw new Error('Translation manifest contains an invalid or duplicate record.');
    }
    seen.add(record.id);
  }

  if (value.pendingIds !== undefined) {
    if (!Array.isArray(value.pendingIds) || !value.pendingIds.every((id) => typeof id === 'string')) {
      throw new Error('Translation manifest has an invalid pendingIds list.');
    }
    const pending = new Set(value.pendingIds);
    if (pending.size !== value.pendingIds.length || value.pendingIds.some((id) => !seen.has(id))) {
      throw new Error('Translation manifest pendingIds contains a duplicate or unknown id.');
    }
  }

  if (value.existing !== undefined) {
    if (!isPlainObject(value.existing)) {
      throw new Error('Translation manifest has an invalid existing map.');
    }
    for (const [id, translation] of Object.entries(value.existing)) {
      if (typeof translation !== 'string' || !seen.has(id)) {
        throw new Error(`Translation manifest existing map has an invalid entry: ${id}`);
      }
    }
  }

  return { manifest: value, content };
}

function verifyManifestFiles(manifest) {
  const sourcePath = localeFilePath(manifest.sourceLocale);
  const targetPath = localeFilePath(manifest.targetLocale);
  const sourceFile = parseJsonFile(sourcePath, 'source locale');
  const targetFile = parseJsonFile(targetPath, 'target locale');

  if (sha256(sourceFile.content) !== manifest.sourceSha256) {
    throw new Error('The source locale changed after extraction. Re-run extract before applying translations.');
  }
  if (sha256(targetFile.content) !== manifest.targetSha256) {
    throw new Error('The target locale changed after extraction. Re-run extract to avoid overwriting newer edits.');
  }
  assertTargetCompatible(sourceFile.value, targetFile.value, manifest.targetLocale);

  const currentRecords = collectStringLeaves(sourceFile.value);
  if (JSON.stringify(currentRecords) !== JSON.stringify(manifest.records)) {
    throw new Error('The manifest does not match the current source locale. Re-run extract.');
  }

  return { sourcePath, targetPath, sourceFile, targetFile };
}

function parseCliArguments(args) {
  const command = args[0];
  if (!command || command === '--help' || command === '-h') {
    return { command: 'help' };
  }
  if (!['extract', 'translate', 'apply', 'run', 'reorder'].includes(command)) {
    throw new Error(`Unknown command: ${command}`);
  }

  const options = { command };
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--write') {
      options.write = true;
      continue;
    }
    if (argument === '--verbose-http') {
      options.verboseHttp = true;
      continue;
    }
    if (argument === '--missing') {
      options.missing = true;
      continue;
    }
    if (!argument.startsWith('--')) {
      throw new Error(`Unexpected argument: ${argument}`);
    }
    const name = argument.slice(2);
    if (!['locale', 'source', 'out', 'manifest', 'translations', 'max-chars', 'concurrency', 'work-dir'].includes(name)) {
      throw new Error(`Unknown option: ${argument}`);
    }
    const value = args[index + 1];
    if (!value || value.startsWith('--')) {
      throw new Error(`Missing value for ${argument}.`);
    }
    options[name] = value;
    index += 1;
  }

  const allowedOptions = {
    extract: ['locale', 'source', 'out', 'missing'],
    translate: ['manifest', 'out', 'max-chars', 'concurrency', 'verboseHttp'],
    apply: ['manifest', 'translations', 'write'],
    reorder: ['locale', 'source', 'write'],
    run: ['locale', 'source', 'max-chars', 'concurrency', 'verboseHttp', 'write', 'work-dir', 'missing'],
  }[command];
  for (const name of Object.keys(options)) {
    if (name !== 'command' && !allowedOptions.includes(name)) {
      const optionName = name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
      throw new Error(`Option --${optionName} is not valid for ${command}.`);
    }
  }
  return options;
}

function positiveInteger(value, name, defaultValue, label = `--${name}`) {
  if (value === undefined) {
    return defaultValue;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return parsed;
}

function requiredOption(options, name) {
  if (!options[name]) {
    throw new Error(`Missing required option --${name}.`);
  }
  return options[name];
}

function printHelp() {
  console.log(`Batch locale translation

Commands:
  extract   Build a path-addressed manifest from a source locale and a target locale
  translate Send manifest batches to an OpenAI-compatible chat-completions API
  apply     Validate returned translations; add --write to update the locale
  reorder   Rewrite a target locale so its key order follows the source locale
  run       Extract, translate, validate, and optionally update a locale

Source locale:
  extract, reorder, and run accept --source <locale> to translate from a locale
  other than en-US. translate and apply reject it and read the manifest instead.

Incremental:
  Add --missing to extract or run to send only the strings the target locale
  lacks; existing translations and empty values are refreshed, not retranslated.

Examples:
  node packages/assistant/scripts/translate-locales.mjs run --locale ja-JP --write
  node packages/assistant/scripts/translate-locales.mjs run --locale ja-JP --write --missing
  node packages/assistant/scripts/translate-locales.mjs run --locale ja-JP --write --verbose-http
  node packages/assistant/scripts/translate-locales.mjs reorder --locale ja-JP --write
  node packages/assistant/scripts/translate-locales.mjs extract --locale ja-JP --out <manifest.json>
  node packages/assistant/scripts/translate-locales.mjs translate --manifest <manifest.json> --out <translations.json> --verbose-http
  node packages/assistant/scripts/translate-locales.mjs apply --manifest <manifest.json> --translations <translations.json>
  node packages/assistant/scripts/translate-locales.mjs apply --manifest <manifest.json> --translations <translations.json> --write

Translation requests require:
  CLOVER_TRANSLATION_API_URL   Service base URL or full chat-completions URL
  CLOVER_TRANSLATION_MODEL     Model identifier
  CLOVER_TRANSLATION_API_KEY   Optional for local services
`);
}

async function extractCommand(options) {
  const targetLocale = requiredOption(options, 'locale');
  const sourceLocale = options.source || 'en-US';
  if (sourceLocale === targetLocale) {
    throw new Error('Source and target locales must be different.');
  }

  const sourcePath = localeFilePath(sourceLocale);
  const targetPath = localeFilePath(targetLocale);
  const outputPath = path.resolve(requiredOption(options, 'out'));
  assertOutputIsNotLocaleFile(outputPath);
  const sourceFile = parseJsonFile(sourcePath, 'source locale');
  const targetFile = parseJsonFile(targetPath, 'target locale');
  assertTargetCompatible(sourceFile.value, targetFile.value, targetLocale);

  if (Object.keys(targetFile.value).length === 0 && !options.missing) {
    throw new Error(`Target locale ${targetLocale} is empty; refusing to build a translation manifest.`);
  }

  const records = collectStringLeaves(sourceFile.value);
  const manifest = {
    version: 1,
    sourceLocale,
    targetLocale,
    sourceSha256: sha256(sourceFile.content),
    targetSha256: sha256(targetFile.content),
    records,
  };

  if (options.missing) {
    const existing = existingTranslations(targetFile.value, records);
    manifest.existing = Object.fromEntries(existing);
    manifest.pendingIds = records.map((record) => record.id).filter((id) => !existing.has(id));
  }

  writeJsonAtomically(outputPath, manifest, 2);
  if (manifest.pendingIds) {
    const reused = records.length - manifest.pendingIds.length;
    console.log(
      `Extracted ${records.length} strings for ${targetLocale}: ${manifest.pendingIds.length} to translate, ${reused} already present. Manifest: ${outputPath}`,
    );
  } else {
    console.log(`Extracted ${records.length} strings for ${targetLocale} to ${outputPath}`);
  }
  return manifest;
}

function loadApiConfiguration() {
  const endpoint = process.env.CLOVER_TRANSLATION_API_URL;
  const model = process.env.CLOVER_TRANSLATION_MODEL;
  if (!endpoint || !model) {
    throw new Error('Set CLOVER_TRANSLATION_API_URL and CLOVER_TRANSLATION_MODEL before translating.');
  }

  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error('CLOVER_TRANSLATION_API_URL must be a valid URL.');
  }
  const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && localHosts.has(url.hostname))) {
    throw new Error('Translation API must use HTTPS; HTTP is allowed only for localhost.');
  }
  if (url.username || url.password) {
    throw new Error('Do not put credentials in CLOVER_TRANSLATION_API_URL; use CLOVER_TRANSLATION_API_KEY.');
  }

  const timeoutMs = positiveInteger(
    process.env.CLOVER_TRANSLATION_TIMEOUT_MS,
    'timeout',
    120000,
    'CLOVER_TRANSLATION_TIMEOUT_MS',
  );
  return {
    endpoint: normalizeEndpoint(url.toString()),
    model,
    apiKey: process.env.CLOVER_TRANSLATION_API_KEY,
    timeoutMs,
  };
}

function buildTranslationPrompt(manifest, batch) {
  const language = new Intl.DisplayNames([manifest.targetLocale], { type: 'language' })
    .of(manifest.targetLocale) || manifest.targetLocale;
  const system = [
    `Translate the supplied software UI strings into ${language} (${manifest.targetLocale}).`,
    'Use natural, concise UI language appropriate for this locale.',
    'Keep product names, programming terms, commands, URLs, file paths, and code unchanged when appropriate.',
    'Preserve every placeholder, HTML tag, inline-code span, and URL exactly.',
    'Do not translate ids. Return one translation for every input id, with no extras.',
    'Return only valid JSON in this exact shape: {"translations":[{"id":"<id>","translation":"<translated text>"}]}.',
  ].join(' ');
  const user = JSON.stringify({
    targetLocale: manifest.targetLocale,
    strings: batch.map((record) => toRequestEntry(record)),
  });
  return { system, user };
}

function parseTranslationResponse(responseBody) {
  let content = responseBody?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') {
    throw new Error('Translation API response must contain choices[0].message.content as a JSON string.');
  }
  content = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error(`Translation model returned invalid JSON: ${error.message}`);
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.translations)) {
    throw new Error('Translation model JSON must contain a translations array.');
  }
  return parsed.translations;
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isTimeoutError(error) {
  const message = error?.message ?? '';
  return error?.name === 'TimeoutError'
    || /aborted due to timeout|timed? ?out/i.test(message);
}

async function requestBatch(batch, manifest, api, batchNumber, verboseHttp) {
  const prompt = buildTranslationPrompt(manifest, batch);
  const request = {
    model: api.model,
    temperature: 0,
    messages: [
      { role: 'system', content: prompt.system },
      { role: 'user', content: prompt.user },
    ],
  };

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const requestBody = JSON.stringify(request);
    if (verboseHttp) {
      console.log(`[HTTP request batch ${batchNumber}, attempt ${attempt}]\n${JSON.stringify(request, null, 2)}`);
    }

    let responseReceived = false;
    try {
      const headers = { 'content-type': 'application/json' };
      if (api.apiKey) {
        headers.authorization = `Bearer ${api.apiKey}`;
      }
      const response = await fetch(api.endpoint, {
        method: 'POST',
        headers,
        body: requestBody,
        signal: AbortSignal.timeout(api.timeoutMs),
      });
      responseReceived = true;
      const responseText = await response.text();
      if (verboseHttp) {
        console.log(
          `[HTTP response batch ${batchNumber}, attempt ${attempt}]\nHTTP ${response.status} ${response.statusText}\n${redactSecrets(responseText, api.apiKey)}`,
        );
      }
      if (!response.ok) {
        const detail = summarizeApiError(responseText, api.apiKey);
        const error = new Error(
          `Translation API returned HTTP ${response.status} for batch ${batchNumber}.${detail ? ` ${detail}` : ''}`,
        );
        error.retryable = isRetryableStatus(response.status);
        throw error;
      }

      let responseBody;
      try {
        responseBody = JSON.parse(responseText);
      } catch (error) {
        const invalidResponse = new Error(`Translation API returned invalid JSON for batch ${batchNumber}: ${error.message}`);
        invalidResponse.retryable = true;
        throw invalidResponse;
      }
      const rows = parseTranslationResponse(responseBody);
      const translatedById = validateTranslationRows(batch, rows);
      return batch.map(({ id }) => ({ id, translation: translatedById.get(id) }));
    } catch (error) {
      if (verboseHttp && !responseReceived) {
        console.error(`[HTTP response batch ${batchNumber}, attempt ${attempt}]\nNo response: ${redactSecrets(error.message, api.apiKey)}`);
      }
      const retryable = error.retryable !== false;
      if (attempt === 3 || !retryable) {
        const hint = isTimeoutError(error)
          ? ` Raise CLOVER_TRANSLATION_TIMEOUT_MS (currently ${api.timeoutMs} ms) for a slow provider, or lower --max-chars to send smaller requests.`
          : '';
        throw new Error(
          `Batch ${batchNumber} failed after ${attempt} attempt(s): ${error.message}.${hint}`,
          { cause: error },
        );
      }
      await delay(500 * (2 ** (attempt - 1)));
    }
  }

  throw new Error(`Batch ${batchNumber} failed unexpectedly.`);
}

function readExistingResults(outputPath, manifest, manifestHash) {
  if (!fs.existsSync(outputPath)) {
    return new Map();
  }
  const { value } = parseJsonFile(outputPath, 'translation results');
  if (
    !isPlainObject(value)
    || value.version !== 1
    || value.targetLocale !== manifest.targetLocale
    || value.manifestSha256 !== manifestHash
    || !Array.isArray(value.translations)
  ) {
    throw new Error('Existing result file does not match this manifest.');
  }
  return validateTranslationRows(manifest.records, value.translations, { allowPartial: true });
}

function saveResults(outputPath, manifest, manifestHash, translatedById) {
  const rows = manifest.records
    .filter((record) => translatedById.has(record.id))
    .map(({ id }) => ({ id, translation: translatedById.get(id) }));
  writeJsonAtomically(outputPath, {
    version: 1,
    targetLocale: manifest.targetLocale,
    manifestSha256: manifestHash,
    translations: rows,
  }, 2);
}

async function translateCommand(options) {
  const manifestPath = path.resolve(requiredOption(options, 'manifest'));
  const outputPath = path.resolve(requiredOption(options, 'out'));
  assertOutputIsNotLocaleFile(outputPath);
  if (manifestPath === outputPath) {
    throw new Error('Manifest and translation result paths must be different.');
  }
  const { manifest, content } = readManifest(manifestPath);
  verifyManifestFiles(manifest);

  const maxChars = positiveInteger(options['max-chars'], 'max-chars', 12000);
  const concurrency = positiveInteger(options.concurrency, 'concurrency', 2);
  const api = loadApiConfiguration();
  const manifestHash = sha256(content);
  const translatedById = readExistingResults(outputPath, manifest, manifestHash);
  if (manifest.existing) {
    for (const [id, translation] of Object.entries(manifest.existing)) {
      if (!translatedById.has(id)) {
        translatedById.set(id, translation);
      }
    }
  }

  const remaining = manifest.records.filter((record) => !translatedById.has(record.id));
  const batches = splitBatches(remaining, maxChars);
  const reused = translatedById.size;
  console.log(`${manifest.targetLocale}: ${reused}/${manifest.records.length} translations reused; ${remaining.length} string(s) in ${batches.length} batch(es) to request.`);
  if (batches.length === 0) {
    saveResults(outputPath, manifest, manifestHash, translatedById);
    console.log(`All ${manifest.records.length} strings for ${manifest.targetLocale} are already translated.`);
    return;
  }
  let nextBatch = 0;
  async function worker() {
    while (nextBatch < batches.length) {
      const batch = batches[nextBatch];
      const batchNumber = nextBatch + 1;
      nextBatch += 1;
      const rows = await requestBatch(batch, manifest, api, batchNumber, Boolean(options.verboseHttp));
      for (const { id, translation } of rows) {
        translatedById.set(id, translation);
      }
      saveResults(outputPath, manifest, manifestHash, translatedById);
      console.log(`Completed batch ${batchNumber}/${batches.length} (${translatedById.size}/${manifest.records.length}).`);
    }
  }

  const workerCount = Math.min(concurrency, batches.length);
  const outcomes = await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
  const failures = outcomes.filter((outcome) => outcome.status === 'rejected');
  if (failures.length > 0) {
    throw new Error(`Translation stopped with ${failures.length} failed worker(s). Successful batches are saved in ${outputPath}. ${failures.map((failure) => failure.reason.message).join(' | ')}`);
  }

  validateTranslationRows(manifest.records, [...translatedById].map(([id, translation]) => ({ id, translation })));
  saveResults(outputPath, manifest, manifestHash, translatedById);
  console.log(`All ${manifest.records.length} strings translated to ${manifest.targetLocale}.`);
}

function applyCommand(options) {
  const { manifest, content: manifestContent } = readManifest(requiredOption(options, 'manifest'));
  const { sourcePath, targetPath, sourceFile, targetFile } = verifyManifestFiles(manifest);
  const resultFile = parseJsonFile(path.resolve(requiredOption(options, 'translations')), 'translation results');
  const result = resultFile.value;
  if (
    !isPlainObject(result)
    || result.version !== 1
    || result.targetLocale !== manifest.targetLocale
    || result.manifestSha256 !== sha256(manifestContent)
  ) {
    throw new Error('Translation result file does not match the manifest.');
  }

  const translatedById = validateTranslationRows(manifest.records, result.translations);
  const anchors = missingAnchors(sourceFile.value, targetFile.value);
  const inserted = countMissingLeaves(sourceFile.value, targetFile.value);
  const translatedDictionary = buildTranslatedDictionary(
    sourceFile.value,
    targetFile.value,
    manifest.records,
    translatedById,
  );
  const indent = detectIndent(targetFile.content);
  if (!options.write) {
    console.log(`Validated ${translatedById.size} translations for ${manifest.targetLocale}.${describeAnchors(anchors, inserted)} No locale file changed; re-run with --write to apply.`);
    return;
  }

  writeJsonAtomically(targetPath, translatedDictionary, indent, detectEol(targetFile.content));
  const untouched = translatedById.size - inserted;
  console.log(`Applied ${translatedById.size} translations to ${targetPath} (source: ${sourcePath}).${inserted > 0 ? ` Inserted ${inserted} new string(s) in ${anchors.length} place(s); ${untouched} existing value(s) left untouched.` : ''}`);
}

function describeAnchors(anchors, inserted) {
  if (anchors.length === 0) {
    return '';
  }
  const preview = anchors.slice(0, 5).map(({ id, after, parent, subtree }) => {
    const where = after
      ? `after ${after}`
      : parent ? `at the start of ${parent}` : 'at the top level';
    return `${id} (${subtree ? 'whole subtree ' : ''}${where})`;
  });
  const rest = anchors.length - preview.length;
  return ` ${inserted} new string(s) to insert in ${anchors.length} place(s): ${preview.join('; ')}${rest > 0 ? `; and ${rest} more` : ''}.`;
}

function reorderCommand(options) {
  const targetLocale = requiredOption(options, 'locale');
  const sourceLocale = options.source || 'en-US';
  if (sourceLocale === targetLocale) {
    throw new Error('Source and target locales must be different.');
  }

  const sourcePath = localeFilePath(sourceLocale);
  const targetPath = localeFilePath(targetLocale);
  const sourceFile = parseJsonFile(sourcePath, 'source locale');
  const targetFile = parseJsonFile(targetPath, 'target locale');
  assertTargetCompatible(sourceFile.value, targetFile.value, targetLocale);

  const reordered = reorderDictionary(sourceFile.value, targetFile.value);
  const misordered = countMisorderedKeys(keyOrderOf(targetFile.value), keyOrderOf(reordered));
  const missing = collectStringLeaves(sourceFile.value).length - collectStringLeaves(targetFile.value).length;
  const summary = `${targetLocale}: ${misordered} key position(s) differ from ${sourceLocale}`
    + `${missing > 0 ? `, ${missing} string(s) missing in the target` : ''}.`;

  if (misordered === 0) {
    console.log(`${summary} Nothing to reorder.`);
    return;
  }
  if (!options.write) {
    console.log(`${summary} No locale file changed; re-run with --write to apply.`);
    return;
  }

  writeJsonAtomically(targetPath, reordered, detectIndent(targetFile.content), detectEol(targetFile.content));
  console.log(`${summary} Reordered ${targetPath} to follow ${sourcePath}.`);
}

async function runCommand(options) {
  const targetLocale = requiredOption(options, 'locale');
  const sourceLocale = options.source || 'en-US';
  if (sourceLocale === targetLocale) {
    throw new Error('Source and target locales must be different.');
  }

  const sourcePath = localeFilePath(sourceLocale);
  const targetPath = localeFilePath(targetLocale);
  const sourceContent = fs.readFileSync(sourcePath, 'utf8');
  const targetContent = fs.readFileSync(targetPath, 'utf8');
  const workRoot = options['work-dir']
    ? path.resolve(options['work-dir'])
    : path.join(os.tmpdir(), 'clover-locale-translations');
  // The mode is part of the path because a --missing manifest carries the
  // existing-translation snapshot, so its hash never matches a full manifest and
  // the cached result file would be rejected on the next run.
  const modeSuffix = options.missing ? '-missing' : '';
  const workDir = path.join(
    workRoot,
    `${sourceLocale}-to-${targetLocale}`,
    `${sha256(sourceContent).slice(0, 12)}-${sha256(targetContent).slice(0, 12)}${modeSuffix}`,
  );
  const manifestPath = path.join(workDir, 'manifest.json');
  const resultPath = path.join(workDir, 'translations.json');

  const manifest = await extractCommand({
    locale: targetLocale,
    source: sourceLocale,
    out: manifestPath,
    missing: options.missing,
  });
  if (options.missing && manifest.pendingIds.length === 0) {
    console.log(`${targetLocale} already has every string from ${sourceLocale}; no request was sent.`);
    return;
  }
  await translateCommand({
    manifest: manifestPath,
    out: resultPath,
    'max-chars': options['max-chars'],
    concurrency: options.concurrency,
    verboseHttp: options.verboseHttp,
  });
  applyCommand({
    manifest: manifestPath,
    translations: resultPath,
    write: options.write,
  });
  console.log(`Intermediate files are in ${workDir}`);
}

export async function runCli(args = process.argv.slice(2)) {
  const options = parseCliArguments(args);
  if (options.command === 'help') {
    printHelp();
    return;
  }
  if (options.command === 'extract') {
    await extractCommand(options);
    return;
  }
  if (options.command === 'translate') {
    await translateCommand(options);
    return;
  }
  if (options.command === 'apply') {
    applyCommand(options);
    return;
  }
  if (options.command === 'reorder') {
    reorderCommand(options);
    return;
  }
  if (options.command === 'run') {
    await runCommand(options);
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runCli().catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}
