<#
.SYNOPSIS
Translates the assistant locale files, in one command, for every supported locale.

.DESCRIPTION
Runs packages/assistant/scripts/translate-locales.mjs for each locale in turn and
prints a coverage report at the end. A failure stops the run; locales that already
finished keep their translations, and -StartLocale resumes from there. By default
it covers all 29 supported locales except the source. Point CLOVER_LOCALE_DIR at
another i18n directory to run the same workflow there.

Modes:
  Incremental  Align the key order with the source locale, translate only the
               strings the locale is missing, then report coverage. This is the
               cheap everyday mode: a locale that is already complete sends no
               translation request at all.
  Reorder      Align the key order only. Never contacts the translation API.
  Full         Translate every string and overwrite existing values. Use this for
               a locale whose strings are still the English source text.

.PARAMETER Mode
Incremental (default), Reorder, or Full.

.PARAMETER Locale
Run these locales instead of every supported one. Useful for a single locale, or
for an i18n directory that does not hold the full set.

.PARAMETER StartLocale
Resume at this locale instead of the first one in the list.

.PARAMETER Source
Locale to translate from. Defaults to en-US.

.PARAMETER DryRun
Report what would change and never write a locale file. A dry run sends no
translation request either, so it is safe to run at any time.

.PARAMETER MaxChars
Character budget per request, passed through as --max-chars (default 12000).

.PARAMETER Concurrency
Concurrent requests per locale, passed through as --concurrency (default 2).
Lower it to 1 when the provider rate-limits or queues one of two parallel
requests.

.PARAMETER TimeoutMs
Per-request timeout in milliseconds, applied as CLOVER_TRANSLATION_TIMEOUT_MS
(default 120000). Raise it when a large batch is aborted with "the operation was
aborted due to timeout"; lower --max-chars has the same effect from the other
side.

.EXAMPLE
.\translate-locales.ps1

Aligns every locale and fills in only the strings each one is missing.

.EXAMPLE
.\translate-locales.ps1 -DryRun

Shows the drift and the missing string count per locale without touching a file.

.EXAMPLE
.\translate-locales.ps1 -Locale ja-JP,ko-KR -StartLocale ko-KR

Aligns and completes just the two locales, starting at ko-KR.

.EXAMPLE
.\translate-locales.ps1 -Mode Full

Retranslates every string of every locale and overwrites existing values.
#>
[CmdletBinding()]
param(
  [ValidateSet('Incremental', 'Reorder', 'Full')]
  [string]$Mode = 'Incremental',

  [string[]]$Locale,

  [string]$StartLocale,

  [string]$Source = 'en-US',

  [switch]$DryRun,

  [int]$MaxChars,

  [int]$Concurrency,

  [int]$TimeoutMs
)

$ErrorActionPreference = 'Stop'

$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$translatorScript = Join-Path $PSScriptRoot 'translate-locales.mjs'
# Mirrors the CLOVER_LOCALE_DIR override in translate-locales.mjs so a test
# fixture checks the directory the translation ran against.
$localeDirectory = if ($env:CLOVER_LOCALE_DIR) {
  (Resolve-Path $env:CLOVER_LOCALE_DIR).Path
}
else {
  Join-Path $repositoryRoot 'packages\assistant\public\i18n'
}

# Every supported locale except the source, in the order used by
# packages/assistant/src/app/shared/i18n/locale.util.ts. Restrict a run with
# -Locale instead of editing this list.
$defaultLocales = @(
  'en-GB',
  'zh-CN',
  'zh-TW',
  'ko-KR',
  'de-DE',
  'es-ES',
  'es-MX',
  'fr-FR',
  'fr-CA',
  'it-IT',
  'pt-BR',
  'pt-PT',
  'ja-JP',
  'hi-IN',
  'ar-SA',
  'ru-RU',
  'nl-NL',
  'tr-TR',
  'id-ID',
  'th-TH',
  'vi-VN',
  'pl-PL',
  'uk-UA',
  'sv-SE',
  'da-DK',
  'nb-NO',
  'fi-FI',
  'he-IL',
  'bn-BD'
)

function Get-LocaleLeafIds {
  param([Parameter(Mandatory)][string]$Path)

  $ids = New-Object System.Collections.Generic.List[string]
  $root = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
  $stack = New-Object System.Collections.Stack
  $stack.Push([pscustomobject]@{ Node = $root; Prefix = '' })

  while ($stack.Count -gt 0) {
    $entry = $stack.Pop()
    foreach ($property in $entry.Node.PSObject.Properties) {
      $id = '{0}/{1}' -f $entry.Prefix, $property.Name
      if ($property.Value -is [System.Management.Automation.PSCustomObject]) {
        $stack.Push([pscustomobject]@{ Node = $property.Value; Prefix = $id })
      }
      else {
        $ids.Add($id)
      }
    }
  }

  return $ids
}

function Test-LocaleCoverage {
  param(
    [Parameter(Mandatory)][string]$Locale,
    [Parameter(Mandatory)][System.Collections.Generic.HashSet[string]]$SourceIds
  )

  $targetPath = Join-Path $localeDirectory "$Locale.json"
  if (-not (Test-Path -LiteralPath $targetPath -PathType Leaf)) {
    return [pscustomobject]@{ Locale = $Locale; Missing = $null; Extra = $null }
  }

  $targetIds = [System.Collections.Generic.HashSet[string]]::new([string[]](Get-LocaleLeafIds -Path $targetPath))
  $missing = 0
  foreach ($id in $SourceIds) {
    if (-not $targetIds.Contains($id)) {
      $missing += 1
    }
  }

  $extra = 0
  foreach ($id in $targetIds) {
    if (-not $SourceIds.Contains($id)) {
      $extra += 1
    }
  }

  return [pscustomobject]@{ Locale = $Locale; Missing = $missing; Extra = $extra }
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw 'Node.js was not found on PATH.'
}
if (-not (Test-Path -LiteralPath $translatorScript -PathType Leaf)) {
  throw "Translation script not found: $translatorScript"
}

$sourcePath = Join-Path $localeDirectory "$Source.json"
if (-not (Test-Path -LiteralPath $sourcePath -PathType Leaf)) {
  throw "Source locale file not found: $sourcePath"
}
$sourceIds = [System.Collections.Generic.HashSet[string]]::new([string[]](Get-LocaleLeafIds -Path $sourcePath))

$availableLocales = @(Get-ChildItem -LiteralPath $localeDirectory -Filter '*.json' -File |
  ForEach-Object { $_.BaseName } |
  Where-Object { $_ -ne $Source } |
  Sort-Object)

$selected = @($defaultLocales)
if ($Locale) {
  $selected = @($Locale)
  foreach ($name in $selected) {
    if (-not (Test-Path -LiteralPath (Join-Path $localeDirectory "$name.json") -PathType Leaf)) {
      throw "Unknown locale '$name'. No such file: $localeDirectory\$name.json"
    }
  }
}
else {
  # The default list is a fixed copy of the supported locales. Fail loudly when a
  # file is missing, and warn when a file exists that the list does not cover, so
  # a newly added locale is never skipped without a trace.
  $absent = @($selected | Where-Object { $availableLocales -notcontains $_ })
  if ($absent.Count -gt 0) {
    throw "No locale file for: $($absent -join ', '). Directory: $localeDirectory. Add the locales with -Locale if this directory does not hold them."
  }
  $uncovered = @($availableLocales | Where-Object { $selected -notcontains $_ })
  if ($uncovered.Count -gt 0) {
    Write-Warning "Not covered by the default locale list, so skipped: $($uncovered -join ', '). Pass -Locale to include them."
  }
}
if ($selected -contains $Source) {
  throw "The source locale '$Source' cannot also be a target; pass -Locale without it."
}

$startIndex = 0
if ($StartLocale) {
  $startIndex = [Array]::IndexOf($selected, $StartLocale)
  if ($startIndex -lt 0) {
    throw "Unknown StartLocale '$StartLocale'. Locales in this run: $($selected -join ', ')"
  }
}

if ($Mode -ne 'Reorder' -and -not $DryRun) {
  if (-not $env:CLOVER_TRANSLATION_API_URL -or -not $env:CLOVER_TRANSLATION_MODEL) {
    Write-Warning 'CLOVER_TRANSLATION_API_URL and CLOVER_TRANSLATION_MODEL are not set; locales that need translation will fail. Use -Mode Reorder or -DryRun for an offline run.'
  }
}

# Captured here because $PSBoundParameters inside Get-LocaleSteps would only see
# that function's own parameters.
$maxCharsOverride = if ($PSBoundParameters.ContainsKey('MaxChars')) { $MaxChars } else { $null }
$concurrencyOverride = if ($PSBoundParameters.ContainsKey('Concurrency')) { $Concurrency } else { $null }

function Get-LocaleSteps {
  param([Parameter(Mandatory)][string]$Locale)

  $steps = New-Object System.Collections.Generic.List[object]
  $write = -not $DryRun

  if ($Mode -ne 'Full') {
    $cliArgs = @('reorder', '--locale', $Locale, '--source', $Source)
    if ($write) {
      $cliArgs += '--write'
    }
    $steps.Add([pscustomobject]@{ Label = 'align key order'; Arguments = $cliArgs })
  }

  # A dry run stays offline: it reports drift and coverage but never translates.
  if ($Mode -ne 'Reorder' -and $write) {
    $cliArgs = @('run', '--locale', $Locale, '--source', $Source)
    if ($Mode -eq 'Incremental') {
      $cliArgs += '--missing'
    }
    $cliArgs += '--write'
    if ($null -ne $maxCharsOverride) {
      $cliArgs += @('--max-chars', "$maxCharsOverride")
    }
    if ($null -ne $concurrencyOverride) {
      $cliArgs += @('--concurrency', "$concurrencyOverride")
    }
    $label = if ($Mode -eq 'Incremental') { 'translate missing strings' } else { 'translate all strings' }
    $steps.Add([pscustomobject]@{ Label = $label; Arguments = $cliArgs })
  }

  return $steps
}

$report = New-Object System.Collections.Generic.List[object]
$completed = 0

# The translator reads the timeout from the environment, so set it for the loop
# and restore the previous value afterwards.
$previousTimeout = $env:CLOVER_TRANSLATION_TIMEOUT_MS
if ($PSBoundParameters.ContainsKey('TimeoutMs')) {
  $env:CLOVER_TRANSLATION_TIMEOUT_MS = "$TimeoutMs"
}

Push-Location $repositoryRoot
try {
  for ($index = $startIndex; $index -lt $selected.Count; $index += 1) {
    $name = $selected[$index]
    Write-Output "`n=== $name ($($index + 1)/$($selected.Count)) - $Mode$(if ($DryRun) { ' (dry run)' }) ==="

    foreach ($step in (Get-LocaleSteps -Locale $name)) {
      Write-Verbose "${name}: $($step.Label) -> node $translatorScript $($step.Arguments -join ' ')"
      & node $translatorScript @($step.Arguments)
      $exitCode = $LASTEXITCODE
      if ($exitCode -ne 0) {
        throw "Failed to $($step.Label) for $name (exit code $exitCode). Stopping; finished locales keep their changes. Resume with -StartLocale $name."
      }
    }

    $coverage = Test-LocaleCoverage -Locale $name -SourceIds $sourceIds
    $report.Add($coverage)
    $completed += 1
  }
}
finally {
  Pop-Location
  if ($PSBoundParameters.ContainsKey('TimeoutMs')) {
    $env:CLOVER_TRANSLATION_TIMEOUT_MS = $previousTimeout
  }
}

Write-Output "`n=== Coverage ($Source) ==="
Write-Output ('{0,-8} {1,7} {2,6}' -f 'Locale', 'Missing', 'Extra')
$incomplete = 0
foreach ($row in $report) {
  if ($null -eq $row.Missing) {
    Write-Output ('{0,-8} {1,7} {2,6}' -f $row.Locale, 'n/a', 'n/a')
    continue
  }
  Write-Output ('{0,-8} {1,7} {2,6}' -f $row.Locale, $row.Missing, $row.Extra)
  if ($row.Missing -gt 0 -or $row.Extra -gt 0) {
    $incomplete += 1
  }
}

Write-Output ''
if ($DryRun) {
  Write-Output "Dry run: $completed locale(s) inspected, starting from $($selected[$startIndex]); no file was written and no request was sent."
}
else {
  Write-Output "Processed $completed locale(s) in $Mode mode, starting from $($selected[$startIndex])."
}

if ($incomplete -gt 0) {
  if ($DryRun) {
    Write-Warning "$incomplete locale(s) still differ from $Source."
  }
  else {
    Write-Warning "$incomplete locale(s) still differ from $Source after the run."
    exit 1
  }
}
