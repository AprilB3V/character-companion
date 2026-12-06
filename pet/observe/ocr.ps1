# The caller pipes PNG bytes directly to this private worker.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Wait-Result($operation, [Type]$resultType) {
    $task = $asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))
    return $task.GetAwaiter().GetResult()
}

function Read-Text {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $engineType = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
    $decoderType = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
    $bitmapType = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType=WindowsRuntime]
    $resultType = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]
    $languages = $engineType::AvailableRecognizerLanguages
    $engine = $null
    foreach ($prefix in 'zh', 'en') {
        foreach ($language in $languages) {
            if (($language.LanguageTag -split '-', 2)[0] -ne $prefix) { continue }
            $engine = $engineType::TryCreateFromLanguage($language)
            if ($null -ne $engine) { break }
        }
        if ($null -ne $engine) { break }
    }
    if ($null -eq $engine) { return $null }

    $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
            $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    } | Select-Object -First 1
    $buffer = [System.IO.MemoryStream]::new()
    try {
        $inputStream = [Console]::OpenStandardInput()
        $inputStream.CopyTo($buffer)
        if ($buffer.Length -eq 0) { return $null }
        $buffer.Position = 0
        $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($buffer)
        $decoder = Wait-Result ($decoderType::CreateAsync($stream)) $decoderType
        if ($decoder.PixelWidth -gt $engineType::MaxImageDimension -or
            $decoder.PixelHeight -gt $engineType::MaxImageDimension) { return $null }
        $bitmap = Wait-Result ($decoder.GetSoftwareBitmapAsync(
            [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,
            [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied)) $bitmapType
        $result = Wait-Result ($engine.RecognizeAsync($bitmap)) $resultType
        return @{ language = $engine.RecognizerLanguage.LanguageTag; text = $result.Text }
    } finally {
        if ($bitmap) { $bitmap.Dispose() }
        if ($stream) { $stream.Dispose() }
        $buffer.Dispose()
    }
}

try {
    $output = Read-Text
    [Console]::WriteLine((ConvertTo-Json -InputObject $output -Compress))
} catch {
    [Console]::WriteLine('null')
}
