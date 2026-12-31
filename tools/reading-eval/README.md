# 読み上げ精度 自動検証基盤 (`tools/reading-eval/`)

実 Chrome 拡張機能と実 VOICEVOX Engine をユーザーと同じ操作経路（マウスドラッグ範囲選択・通常テキスト選択・画面キャプチャ OCR）で駆動し、DOM 抽出・OCR 生出力・読み上げチャンク分割・VOICEVOX モーラ読み・実 WAV 無音時間・処理時間・TTFA・ブラウザ応答性を一貫計測する再利用可能な自動評価基盤である。

## プライバシー・著作権ポリシー

第三者 Web ページのスナップショット（MHTML / PNG / PDF）および第三者コンテンツに由来する正解データ（`visual-cases.json` / `suite-*.json`）は公開リポジトリに同梱しない。すべてリポジトリ外のローカルキャッシュディレクトリ（引数または環境変数 `READING_EVAL_CACHE`）に保存して運用する。

## モジュール構成

| ファイル | 役割 |
|---|---|
| `deps.mjs` | `tools/ocr-e2e/node_modules`（`playwright-core` 等）と Chrome 実行ファイルの共通解決 |
| `discover-pages.mjs` / `discover-extra.mjs` | 公開 Web ページ候補の探索・構造特性（表・縦書き・SVG・Canvas・画像・PDF）スキャンとドメイン単位の `dev` / `holdout` 分離 |
| `snapshot-pages.mjs` / `snapshot-pdfs.mjs` | MHTML オフライン再現スナップショット、PDF ビューア PNG、埋め込みメディア PNG のローカルキャッシュ保存 |
| `mhtml-replay.mjs` | MHTML をローカル HTTP サーバーで安定再現するパーサー |
| `build-suite.mjs` | 拡張機能コードに依存しない独立 DOM 正解抽出＋ローカルキャッシュの視覚確認済み正解 (`visual-cases.json`) 統合＋選択安定性/曖昧境界バリエーション生成 |
| `metrics.mjs` | CER・読み落とし率・重複率・範囲外混入率・読み順正確性（Kendall 相当）・構造区切り F1・異項目連結・文中不自然停止・異列混線・VOICEVOX モーラ誤り率 (MER)・実 WAV チャンク間無音 ms の算出 |
| `run-eval.mjs` | 実 Chrome (`Extensions.loadUnpacked`) + VOICEVOX ローカルプロキシによる全自動計測ランナー（`ENQUEUE_TEXTS` 観測で `repeatGroup` キャッシュ再生分も含め実再生チャンク列を正確に記録） |
| `compare-eval.mjs` | 同一ケース ID・同一入力画像 SHA-256 に基づく修正前後の定量比較レポート（全体・評価軸別・コンテンツ種別別・分野別・悪化事例）の生成 |

## 再現手順

前提: `tools/ocr-e2e` で `npm install` 済み、ローカル VOICEVOX Engine (`http://127.0.0.1:50021`) 起動済み、Chrome が導入済み（既定外パスは `OCR_CHROMIUM` で指定）。

```powershell
# 1. キャッシュ先を指定（リポジトリ外）
$env:READING_EVAL_CACHE = "C:\path\to\eval-cache"

# 2. 公開ページ・PDFの探索とローカルスナップショット取得
node tools/reading-eval/discover-pages.mjs $env:READING_EVAL_CACHE --full
node tools/reading-eval/discover-extra.mjs $env:READING_EVAL_CACHE
node tools/reading-eval/snapshot-pages.mjs --catalog "$env:READING_EVAL_CACHE\discovered-full.json" --out $env:READING_EVAL_CACHE
node tools/reading-eval/snapshot-pdfs.mjs $env:READING_EVAL_CACHE

# 3. 評価スイート構築（dev / holdout をドメイン分離）
node tools/reading-eval/build-suite.mjs $env:READING_EVAL_CACHE

# 4. 修正前後を同一条件で計測し定量比較
$env:OCR_HEADED = "0"
node tools/reading-eval/run-eval.mjs --spec "$env:READING_EVAL_CACHE\suite-dev.json" --ext <beforeExtDir> --out "$env:READING_EVAL_CACHE\before.json" --fast-audio
node tools/reading-eval/run-eval.mjs --spec "$env:READING_EVAL_CACHE\suite-dev.json" --ext <afterExtDir>  --out "$env:READING_EVAL_CACHE\after.json"  --fast-audio
node tools/reading-eval/compare-eval.mjs "$env:READING_EVAL_CACHE\before.json" "$env:READING_EVAL_CACHE\after.json" "$env:READING_EVAL_CACHE\compare.md"
```
