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

`CLOVER_TRANSLATION_TIMEOUT_MS` sets the per-request timeout and defaults to
120000 ms. A batch that aborts with `The operation was aborted due to timeout`
means the provider needed longer than that; raise the timeout or lower
`--max-chars` so each request carries fewer strings:

```powershell
$env:CLOVER_TRANSLATION_TIMEOUT_MS = 300000
& .\packages\assistant\scripts\translate-locales.ps1 -TimeoutMs 300000
```

The PowerShell runner also exposes it as `-TimeoutMs`, which sets the variable
for the run and restores it afterwards. Successful batches are written to the
work directory as they complete, so a failed locale resumes from the batch that
failed rather than from the beginning.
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

## Translate only the missing strings

Adding keys to the source locale leaves every other locale behind. `--missing`
restricts the manifest to the strings a target locale lacks, so the endpoint sees
only the new keys instead of the whole file:

```powershell
node packages/assistant/scripts/translate-locales.mjs run --locale ja-JP --missing --write
```

Strings that the target holds as an empty or whitespace-only value, and strings
whose placeholders no longer match the source, count as missing and are
refreshed. Everything else is reused as is, so existing translations are never
sent again and cannot drift.

`apply` inserts a new key at the position it occupies in the source locale and
leaves the rest of the file, its key order, and its formatting untouched. A
missing object is reported once as a whole subtree instead of listing every leaf.
Without `--write` the command only describes the pending insertions:

```
Validated 953 translations for ja-JP. 23 new string(s) to insert in 5 place(s):
/app/menu/explorer (after /app/menu/community); /workspace/content/searchView
(whole subtree after /workspace/content/searchKeywords); and 3 more. No locale
file changed; re-run with --write to apply.
```

The flag is opt-in: without it `extract` and `run` still cover every string, which
retranslates existing translations. Run `reorder` first when a locale has drifted,
so new keys land next to the same neighbours as in the source.

## Translate every locale in one command

The PowerShell runner walks every supported locale in order: all 29 locales of
`SUPPORTED_LOCALES` except the source. By default it aligns each locale,
translates only the strings that locale is missing, and prints a coverage table
at the end:

```powershell
& .\packages\assistant\scripts\translate-locales.ps1
```

For each locale it runs `reorder --write` followed by `run --missing --write`, so
one command covers the whole workflow: key order is realigned first, and only the
difference is sent to the API. A locale that is already complete costs no request
at all.

```powershell
& .\packages\assistant\scripts\translate-locales.ps1 -DryRun
& .\packages\assistant\scripts\translate-locales.ps1 -Locale ja-JP,ko-KR
& .\packages\assistant\scripts\translate-locales.ps1 -Mode Reorder
& .\packages\assistant\scripts\translate-locales.ps1 -Mode Full
```

| Option | Effect |
| --- | --- |
| `-Mode Incremental` | Default. Align, then translate missing strings only. |
| `-Mode Reorder` | Align key order only; never contacts the API. |
| `-Mode Full` | Retranslate every string and overwrite existing values. |
| `-Locale` | Process these locales instead of all 29. |
| `-StartLocale` | Resume at this locale instead of the first one. |
| `-Source` | Translate from another locale; defaults to `en-US`. |
| `-DryRun` | Report drift and coverage without writing a file or sending a request. |
| `-MaxChars`, `-Concurrency` | Pass through to `--max-chars` and `--concurrency`. |

The closing report lists every processed locale with its remaining missing and
extra string counts:

```
=== Coverage (en-US) ===
Locale   Missing  Extra
ko-KR          0      0
ar-SA          0      0
```

If it stops at a locale, resume from that locale so earlier completed locales are
skipped. For example, to retry Korean and then continue through the rest:

```powershell
& .\packages\assistant\scripts\translate-locales.ps1 -StartLocale ko-KR
```

The locale's successfully translated batches are reused from the temporary work
directory, so a resumed run does not pay for completed batches again.

Each locale is written as soon as its translation succeeds. If a later locale
fails, earlier locale files remain updated; rerun the script after resolving the
failure. Configure the translation endpoint and credentials in the local
environment before starting. The script does not read or print credentials. A run
that leaves a locale with missing or extra strings warns and exits non-zero, which
makes it usable as a check; `-DryRun` only warns.

Set `CLOVER_LOCALE_DIR` to run the same workflow against another i18n directory,
for example a sibling repository that keeps one directory per package:

```powershell
$env:CLOVER_LOCALE_DIR = 'C:\path\to\packages\signin\public\i18n'
& .\packages\assistant\scripts\translate-locales.ps1 -Mode Full
```

The default list still covers all 29 supported locales; if the directory holds a
different set, pass `-Locale` with the locales it actually contains. A missing file
for a listed locale stops the run, and a file the list does not cover is reported
as skipped.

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

Tests that need a specific locale layout point `CLOVER_LOCALE_DIR` at a fixture
directory; the variable is only read when a command runs, so it never affects the
repository files.
