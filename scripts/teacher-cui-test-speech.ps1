param([ValidateSet('en-US', 'zh-CN')][string]$Language = 'en-US')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$tcSpeech = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
    $tcSpeech.SelectVoiceByHints([System.Speech.Synthesis.VoiceGender]::NotSet, [System.Speech.Synthesis.VoiceAge]::NotSet, 0, [Globalization.CultureInfo]::GetCultureInfo($Language))
    $tcFormat = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
    $tcFilename = if ($Language -eq 'zh-CN') { 'test-speech-zh.wav' } else { 'test-speech.wav' }
    $tcSpeech.SetOutputToWaveFile((Join-Path $PSScriptRoot "..\.private\$tcFilename"), $tcFormat)
    if ($Language -eq 'zh-CN') {
        $tcSpeech.Speak('欢迎使用崔老师实时翻译助手。现在测试麦克风的英文翻译。请把这句话翻译成英文。')
    } else {
        $tcSpeech.Speak('Welcome to Teacher Cui. We are testing real time translation. Please translate this sentence into Chinese.')
    }
} finally { $tcSpeech.Dispose() }
Write-Output 'Non-sensitive test speech prepared: 16kHz mono PCM16.'
