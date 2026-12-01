# Downloads Piper (natural, offline text-to-speech) and voices for Elizabeth.
#
#   npm run setup:piper                                     # default British voice
#   npm run setup:piper -- en_GB-alan-medium en_US-amy-medium
#
# Voice list:    https://github.com/rhasspy/piper/blob/master/VOICES.md
# Hear samples:  https://rhasspy.github.io/piper-samples/
# Each voice has its own licence. Check its MODEL_CARD on the voices page.
param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Voices)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # the progress bar makes downloads very slow in Windows PowerShell
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$PiperRelease = '2023.11.14-2'   # last standalone Windows build of rhasspy/piper
$VoicesRelease = 'v1.0.0'        # pinned tag of huggingface.co/rhasspy/piper-voices
$DefaultVoice = 'en_GB-jenny_dioco-medium'

$root = Split-Path -Parent $PSScriptRoot
$piperDir = Join-Path $root 'piper'
$exe = Join-Path $piperDir 'piper\piper.exe'
$voicesDir = Join-Path $piperDir 'voices'

$requested = @($Voices | ForEach-Object { $_ -split '[,\s]+' } | Where-Object { $_ })
if ($requested.Count -eq 0) { $requested = @($DefaultVoice) }

New-Item -ItemType Directory -Force -Path $piperDir, $voicesDir | Out-Null

# 1. Piper itself
if (Test-Path $exe) {
  Write-Host "Piper is already installed: $exe"
} else {
  $zip = Join-Path ([IO.Path]::GetTempPath()) "piper_windows_amd64_$PiperRelease.zip"
  $url = "https://github.com/rhasspy/piper/releases/download/$PiperRelease/piper_windows_amd64.zip"
  Write-Host "Downloading Piper $PiperRelease (about 22 MB)..."
  Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
  Expand-Archive -Path $zip -DestinationPath $piperDir -Force
  Remove-Item $zip -Force
  if (-not (Test-Path $exe)) { throw "Piper was downloaded, but $exe was not found." }
}

# 2. Voices
foreach ($voice in $requested) {
  if ($voice -notmatch '^(?<lang>[a-z]{2,3})_(?<region>[A-Z]{2})-(?<name>[A-Za-z0-9_]+)-(?<quality>x_low|low|medium|high)$') {
    throw "'$voice' is not a Piper voice name. Use names like en_GB-alan-medium (see VOICES.md)."
  }
  $locale = "$($Matches.lang)_$($Matches.region)"
  $base = "https://huggingface.co/rhasspy/piper-voices/resolve/$VoicesRelease/$($Matches.lang)/$locale/$($Matches.name)/$($Matches.quality)/$voice"
  $model = Join-Path $voicesDir "$voice.onnx"
  if ((Test-Path $model) -and (Test-Path "$model.json")) {
    Write-Host "Voice $voice is already installed."
    continue
  }
  Write-Host "Downloading voice $voice (usually 20-120 MB)..."
  try {
    Invoke-WebRequest -Uri "$base.onnx.json" -OutFile "$model.json" -UseBasicParsing
    Invoke-WebRequest -Uri "$base.onnx" -OutFile $model -UseBasicParsing
  } catch {
    Remove-Item $model, "$model.json" -Force -ErrorAction SilentlyContinue
    throw "Could not download $voice. Check the name at https://github.com/rhasspy/piper/blob/master/VOICES.md ($($_.Exception.Message))"
  }
}

# 3. Self-test: make one short WAV with the first voice
$firstModel = Join-Path $voicesDir "$($requested[0]).onnx"
$testWav = Join-Path ([IO.Path]::GetTempPath()) 'elizabeth-piper-test.wav'
Remove-Item $testWav -Force -ErrorAction SilentlyContinue
$ErrorActionPreference = 'Continue'   # Piper logs to stderr; don't treat that as a failure
'Hello, I am Elizabeth.' | & $exe --model $firstModel --output_file $testWav --quiet 2>&1 | Out-Null
$exitCode = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($exitCode -ne 0 -or -not (Test-Path $testWav) -or (Get-Item $testWav).Length -lt 1000) {
  throw ('Piper is installed but its self-test failed (exit code ' + $exitCode + '). ' +
    'Installing the Microsoft Visual C++ Redistributable usually fixes this: https://aka.ms/vs/17/release/vc_redist.x64.exe')
}
Remove-Item $testWav -Force

Write-Host ''
Write-Host 'Piper is ready. Restart Elizabeth (npm start), then open Voice to pick a Piper voice.'
