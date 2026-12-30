# Chrome ウェブストアへ提出する zip を作る。
# フォルダをそのまま zip すると、ストア掲載用の紹介動画・スクリーンショットや
# 作業用の音声ファイルまで同梱され、「機能と無関係なリソース」として審査で
# 指摘される。ここで同梱するものを明示的に列挙する。
#
#   powershell -ExecutionPolicy Bypass -File tools\pack.ps1
#
# 出力: dist\web-reader-for-voicevox-<version>.zip

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

# manifest.json は BOM なし UTF-8。Windows PowerShell 5.1 の Get-Content は
# 既定で ANSI として読むため、必ず UTF-8 を明示する（日本語が壊れて JSON 解析に失敗する）。
$version = (Get-Content manifest.json -Raw -Encoding UTF8 | ConvertFrom-Json).version
New-Item -ItemType Directory -Path (Join-Path $root 'dist') -Force | Out-Null
$zip = Join-Path $root "dist\web-reader-for-voicevox-$version.zip"

# 拡張の動作に必要なファイルだけを列挙する（docs/ は同梱しない。
# プライバシーポリシー・利用規約はストアのダッシュボードに URL で登録する）。
$files = @(
    'manifest.json',
    'background-entry.js', 'validation-utils.js', 'background-security.js', 'background-content-scripts.js',
    'background-bootstrap.js', 'background-playback.js', 'background-runtime.js', 'background-speech.js',
    'content-guard.js', 'dom-text.js',
    'content-common.js', 'content-indicator.js', 'content-reading.js', 'content-notice.js', 'content-ocr.js', 'content-entry.js',
    'offscreen-security.js', 'offscreen-entry.js', 'offscreen-ocr.js', 'offscreen-streaming.js', 'offscreen-audio.js',
    'options.js', 'capture.js', 'constants.js', 'runtime-messaging.js',
    'tesseract-cache-config.js', 'ocr-common.js', 'ocr-image.js', 'ocr-layout.js', 'ocr-refine.js',
    'offscreen.html', 'options.html', 'capture.html',
    'options.css', 'capture.css',
    'LICENSE', 'LICENSE-APACHE-2.0',
    'images/icon128.png',
    'images/icon16.png',
    'images/icon32.png',
    'images/icon48.png',
    'vendor/tesseract/LICENSE',
    'vendor/tesseract/LICENSE-NOTICE.md',
    'vendor/tesseract/SHA256SUMS',
    'vendor/tesseract/core/tesseract-core-lstm.wasm.js',
    'vendor/tesseract/core/tesseract-core-simd-lstm.wasm.js',
    'vendor/tesseract/lang/jpn.traineddata',
    'vendor/tesseract/lang/jpn_vert.traineddata',
    'vendor/tesseract/tesseract.min.js',
    'vendor/tesseract/tesseract.min.js.LICENSE.txt',
    'vendor/tesseract/worker.min.js',
    'vendor/tesseract/worker.min.js.LICENSE.txt'
)

# 作業用ファイルや古い成果物を混入させず、既存の別バージョンも保持する。
foreach ($file in $files) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "同梱対象が見つかりません $file" }
}
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$temporary = "$zip.$([guid]::NewGuid().ToString('N')).tmp"
$archive = [IO.Compression.ZipFile]::Open($temporary, [IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($name in $files) {
        $entry = $archive.CreateEntry($name, [IO.Compression.CompressionLevel]::Optimal)
        $entry.LastWriteTime = [DateTimeOffset]::new(2000, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
        $source = [IO.File]::OpenRead((Join-Path $root $name))
        try {
            $target = $entry.Open()
            try { $source.CopyTo($target) } finally { $target.Dispose() }
        } finally { $source.Dispose() }
    }
} finally { $archive.Dispose() }

$archive = [IO.Compression.ZipFile]::OpenRead($temporary)
try {
    $seen = @{}
    foreach ($entry in $archive.Entries) {
        $name = $entry.FullName
        if ($seen.ContainsKey($name) -or $name -cnotin $files) { throw "ZIP の項目が不正です $name" }
        $seen[$name] = $true
        $stream = $entry.Open()
        try {
            $hash = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash
        } finally { $stream.Dispose() }
        if ($hash -ne (Get-FileHash -LiteralPath (Join-Path $root $name) -Algorithm SHA256).Hash) {
            throw "ZIP とソースの不一致 $name"
        }
    }
    if ($seen.Count -ne $files.Count) { throw "同梱数が不一致です" }
} finally { $archive.Dispose() }
Move-Item -LiteralPath $temporary -Destination $zip -Force
Write-Output "SHA-256 $((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash)  ($($seen.Count) files)"
$size = [math]::Round((Get-Item $zip).Length / 1MB, 1)
Write-Output "作成しました: $zip ($size MB)"
