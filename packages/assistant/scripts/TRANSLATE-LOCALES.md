# Batch locale translation

The script extracts string leaves from the source locale (`en-US.json` by default),
identifies each value by its JSON Pointer path, sends configurable batches to an
OpenAI-compatible `/chat/completions` endpoint, validates the response, and can
write the translations back into the target locale while preserving its
indentation and the source key order.

The `extract` and `apply` commands run locally. Only `translate` sends source
strings together with their JSON Pointer ids to the configured endpoint. Do not
use an endpoint unless its data-handling policy is acceptable for the strings
being translated.

## Configure the translation endpoint

Set the endpoint to the service base URL or the full chat-completions URL and configure the model.
The API key is optional for local services.

PowerShell:

```powershell
$env:CLOVER_TRANSLATION_API_URL = 'https://your-provider.example/v1/chat/completions'
$env:CLOVER_TRANSLATION_API_KEY = 'your-api-key'
$env:CLOVER_TRANSLATION_MODEL = 'your-model'
```

If the URL does not end in `/chat/completions`, the script appends that path.
The endpoint must use HTTPS; HTTP is accepted only for localhost. Credentials
must be supplied through `CLOVER_TRANSLATION_API_KEY`, not embedded in the URL.
The service must return an OpenAI-compatible response whose
`choices[0].message.content` is JSON in this shape:

```json
{
  "translations": [
    { "id": "/app/title", "translation": "Localized text" }
  ]
}
```

Every input ID must appear exactly once. Placeholders, markup, inline code, and
URLs must be preserved exactly.

## Workflow

For a single-command workflow, `run` extracts the strings, requests and validates
the translations, then previews the result. Add `--write` to update the locale
only after all batches pass validation:

```powershell
node packages/assistant/scripts/translate-locales.mjs run --locale ja-JP --write
```

Add `--verbose-http` to inspect every request and response. The intermediate
manifest and translations are kept under the system temporary directory so a
failed run can resume completed batches. Use `--work-dir <path>` to choose a
different location.

Without `--write`, the locale file is not changed:

```powershell
node packages/assistant/scripts/translate-locales.mjs run --locale ja-JP
```

## Realign the key order of a locale

Hand edits drift: a locale can hold the right keys in a different order than the
source. Keep every locale physically aligned with the source before adding new
strings, otherwise a new key lands next to a neighbour that only exists in one
file. `reorder` rewrites a locale so every object follows the source key order,
keeping values, missing keys, indentation, and line endings as they are:

```powershell
node packages/assistant/scripts/translate-locales.mjs reorder --locale ja-JP
node packages/assistant/scripts/translate-locales.mjs reorder --locale ja-JP --write
```

Without `--write` the command only reports how many key positions differ and how
many strings the target still misses. Keys the target does not have stay missing;
`reorder` never copies source text into a locale, so it complements translation
instead of replacing it.

## Translate from a different source locale

`extract`, `reorder`, and `run` accept `--source`, which defaults to `en-US`:

```powershell
node packages/assistant/scripts/translate-locales.mjs run --locale ja-JP --source de-DE --write
```

The source must be an existing file in `packages/assistant/public/i18n` and must
differ from `--locale`. Only the source locale is sent to the translation
endpoint; the target locale is read solely to check its structure and to record
its hash.

`translate` and `apply` reject `--source`; they read the source locale from the
manifest, so extract a fresh manifest to change the source language. The target
may omit keys the source contains, but it must not contain keys the source
lacks, which means the source structure has to be a superset of the target's.
Choose a source that already matches the key set of `en-US` to avoid a
structure mismatch.

## Translate all configured locales serially

The PowerShell runner processes its configured locales in order and stops at
the first non-zero exit code:

```powershell
& .\packages\assistant\scripts\translate-locales.ps1
```

If it stops at a locale, resume from that locale so earlier completed locales
are skipped. For example, to retry Korean and then continue through the rest:

```powershell
& .\packages\assistant\scripts\translate-locales.ps1 -StartLocale ko-KR
```

The locale's successfully translated batches are reused from the temporary work
directory. Starting from the beginning instead may retranslate already-written
locales.

Each locale is written as soon as its translation succeeds. If a later locale
fails, earlier locale files remain updated; rerun the script after resolving
the failure. Configure the translation endpoint and credentials in the local
environment before starting. The script does not read or print credentials.

## Manual workflow

Use temporary files outside the repository for the intermediate manifest and
translation result:

```powershell
$manifest = Join-Path $env:TEMP 'ja-JP.manifest.json'
$result = Join-Path $env:TEMP 'ja-JP.translations.json'

node packages/assistant/scripts/translate-locales.mjs extract --locale ja-JP --out $manifest
node packages/assistant/scripts/translate-locales.mjs translate --manifest $manifest --out $result
node packages/assistant/scripts/translate-locales.mjs apply --manifest $manifest --translations $result
```

The last command validates the full result without changing files. Review the
translation result and dry-run output, then apply it explicitly:

```powershell
node packages/assistant/scripts/translate-locales.mjs apply --manifest $manifest --translations $result --write
```

`translate` defaults to about 12,000 characters for the serialized `strings`
array of each request and two concurrent requests. Tune these limits for the
configured provider:

```powershell
node packages/assistant/scripts/translate-locales.mjs translate --manifest $manifest --out $result --max-chars 18000 --concurrency 3
```

Add `--verbose-http` to print each request body and response (including retries)
to the terminal. The authorization header is never printed, and known API-key
text is redacted from responses. These logs contain the source and translated
UI strings, so avoid saving or sharing them unless that is acceptable.

Successful batches are saved after each response. Re-running the same command
resumes from valid translations already present in the result file. If either
locale file changes after extraction, extract a fresh manifest before applying
to avoid overwriting newer edits.

## Tests

```powershell
node --test packages/assistant/scripts/translate-locales.test.mjs
```
