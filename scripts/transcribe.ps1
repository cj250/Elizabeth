param([Parameter(Mandatory = $true)][string]$AudioPath)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName System.Speech
$recognizer = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers() |
  Where-Object { $_.Culture.Name -eq 'en-GB' } |
  Select-Object -First 1
if (-not $recognizer) {
  [Console]::Error.WriteLine('No installed English (UK) speech recognizer was found.')
  exit 3
}

$engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new($recognizer)
try {
  $grammar = New-Object System.Speech.Recognition.DictationGrammar
  $engine.LoadGrammar($grammar)
  $engine.SetInputToWaveFile($AudioPath)
  $result = $engine.Recognize([TimeSpan]::FromSeconds(25))
  if (-not $result -or [string]::IsNullOrWhiteSpace($result.Text)) {
    [Console]::Error.WriteLine('No speech was recognized. Try speaking more clearly.')
    exit 2
  }
  [Console]::Out.Write($result.Text)
} finally {
  $engine.Dispose()
}
