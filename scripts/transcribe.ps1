param([Parameter(Mandatory = $true)][string]$AudioPath)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName System.Speech
$installed = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
# Prefer English (UK), then any other English recognizer (e.g. en-US).
$recognizer = $installed | Where-Object { $_.Culture.Name -eq 'en-GB' } | Select-Object -First 1
if (-not $recognizer) {
  $recognizer = $installed | Where-Object { $_.Culture.TwoLetterISOLanguageName -eq 'en' } | Select-Object -First 1
}
if (-not $recognizer) {
  [Console]::Error.WriteLine('No English speech recognizer is installed. Add one in Windows Settings > Time & language > Speech.')
  exit 3
}

$engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new($recognizer)
try {
  $grammar = New-Object System.Speech.Recognition.DictationGrammar
  $engine.LoadGrammar($grammar)
  $engine.SetInputToWaveFile($AudioPath)
  # Recognize() returns one phrase at a time; keep reading until the end of the
  # file so sentences spoken after a short pause are not dropped.
  $phrases = New-Object System.Collections.Generic.List[string]
  for ($i = 0; $i -lt 50; $i++) {
    $result = $engine.Recognize([TimeSpan]::FromSeconds(25))
    if (-not $result) { break }
    if (-not [string]::IsNullOrWhiteSpace($result.Text)) { $phrases.Add($result.Text.Trim()) }
  }
  $text = ($phrases -join ' ').Trim()
  if ([string]::IsNullOrWhiteSpace($text)) {
    [Console]::Error.WriteLine('No speech was recognized. Try speaking more clearly.')
    exit 2
  }
  [Console]::Out.Write($text)
} finally {
  $engine.Dispose()
}
