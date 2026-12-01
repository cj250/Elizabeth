$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$root = Split-Path -Parent $PSScriptRoot
$modelDirectory = Join-Path $root '.whisper'
$modelPath = Join-Path $modelDirectory 'ggml-base.en.bin'
$modelUrl = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin'
$expectedSha1 = '137c40403d78fd54d454da0f9bd998f78703390c'

New-Item -ItemType Directory -Force -Path $modelDirectory | Out-Null
if (Test-Path -LiteralPath $modelPath) {
  $existingHash = (Get-FileHash -LiteralPath $modelPath -Algorithm SHA1).Hash.ToLowerInvariant()
  if ($existingHash -ne $expectedSha1) {
    throw "The existing Whisper model has an unexpected checksum: $modelPath"
  }
  Write-Host "Whisper model is already installed: $modelPath"
  exit 0
}

$downloadPath = Join-Path $modelDirectory ('.ggml-base.en-' + [guid]::NewGuid().ToString('N') + '.download')
try {
  Write-Host 'Downloading the English Whisper base model (about 142 MiB)...'
  Invoke-WebRequest -Uri $modelUrl -OutFile $downloadPath -UseBasicParsing
  $downloadHash = (Get-FileHash -LiteralPath $downloadPath -Algorithm SHA1).Hash.ToLowerInvariant()
  if ($downloadHash -ne $expectedSha1) {
    throw 'The downloaded Whisper model failed its checksum verification.'
  }
  Move-Item -LiteralPath $downloadPath -Destination $modelPath
} finally {
  if (Test-Path -LiteralPath $downloadPath) {
    Remove-Item -LiteralPath $downloadPath -Force
  }
}

Write-Host 'Whisper is ready. Restart Elizabeth to use it for local transcription.'
