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
$recognizedEvent = "speech-recognized-$([guid]::NewGuid().ToString('N'))"
$completedEvent = "speech-recognition-completed-$([guid]::NewGuid().ToString('N'))"
try {
  $grammar = New-Object System.Speech.Recognition.DictationGrammar
  $engine.LoadGrammar($grammar)
  $engine.SetInputToWaveFile($AudioPath)
  $phrases = New-Object System.Collections.Generic.List[string]
  Register-ObjectEvent -InputObject $engine -EventName SpeechRecognized -SourceIdentifier $recognizedEvent | Out-Null
  Register-ObjectEvent -InputObject $engine -EventName RecognizeCompleted -SourceIdentifier $completedEvent | Out-Null
  $engine.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)

  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  $recognitionError = $null
  while ($true) {
    $remaining = ($deadline - [DateTime]::UtcNow).TotalSeconds
    if ($remaining -le 0) {
      $engine.RecognizeAsyncCancel()
      throw 'Speech recognition timed out.'
    }

    $event = Wait-Event -Timeout $remaining
    if (-not $event) {
      $engine.RecognizeAsyncCancel()
      throw 'Speech recognition timed out.'
    }
    if ($event.SourceIdentifier -eq $recognizedEvent) {
      $text = $event.SourceEventArgs.Result.Text
      if (-not [string]::IsNullOrWhiteSpace($text)) { $phrases.Add($text.Trim()) }
    } elseif ($event.SourceIdentifier -eq $completedEvent) {
      $recognitionError = $event.SourceEventArgs.Error
      Remove-Event -EventIdentifier $event.EventIdentifier
      break
    }
    Remove-Event -EventIdentifier $event.EventIdentifier
  }

  if ($recognitionError) { throw $recognitionError }
  $text = ($phrases -join ' ').Trim()
  if ([string]::IsNullOrWhiteSpace($text)) {
    [Console]::Error.WriteLine('No speech was recognized. Try speaking more clearly.')
    exit 2
  }
  [Console]::Out.Write($text)
} finally {
  Unregister-Event -SourceIdentifier $recognizedEvent
  Unregister-Event -SourceIdentifier $completedEvent
  $engine.Dispose()
}
