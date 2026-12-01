param(
  [string]$StartLocale
)

$ErrorActionPreference = 'Stop'

$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$translatorScript = Join-Path $PSScriptRoot 'translate-locales.mjs'
$locales = @(
  'pt-PT',
  'ko-KR',
  'en-GB',
  'ru-RU',
  'nl-NL',
  'tr-TR',
  'id-ID',
  'vi-VN',
  'th-TH',
  'pl-PL',
  'uk-UA',
  'sv-SE',
  'da-DK',
  'nb-NO',
  'fi-FI',
  'hi-IN',
  'ar-SA',
  'he-IL',
  'bn-BD'
)

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw 'Node.js was not found on PATH.'
}
if (-not (Test-Path -LiteralPath $translatorScript -PathType Leaf)) {
  throw "Translation script not found: $translatorScript"
}

$startIndex = 0
if ($StartLocale) {
  $startIndex = [Array]::IndexOf($locales, $StartLocale)
  if ($startIndex -lt 0) {
    throw "Unknown StartLocale '$StartLocale'. Valid locales: $($locales -join ', ')"
  }
}

$completed = 0
Push-Location $repositoryRoot
try {
  for ($index = $startIndex; $index -lt $locales.Count; $index += 1) {
    $locale = $locales[$index]
    Write-Host "`n=== Translating $locale ($($index + 1)/$($locales.Count)) ==="
    & node $translatorScript run --locale $locale --write
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0) {
      throw "Translation failed for $locale with exit code $exitCode. Stopping; previously completed locales remain updated."
    }
    $completed += 1
  }
}
finally {
  Pop-Location
}

Write-Host "`nCompleted $completed locale translation(s), starting from $($locales[$startIndex])."
