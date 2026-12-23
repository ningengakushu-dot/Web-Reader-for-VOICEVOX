# Chrome ウェブストア 1.4.7 提出用

公開ページで確認したバージョンは 1.2.1 です。掲載説明は選択テキストの読み上げが中心で、プライバシー欄にはデータを収集・使用しない旨が表示されています。1.4.7 の ZIP、掲載情報、プライバシー申告は同じ提出で更新します。[現在の公開ページ](https://chromewebstore.google.com/detail/web-reader-for-voicevox/ilcfondcjhaalpcghnhcejioopcbhhla)

## 掲載説明（日本語）

Webページで選択した文字や画像・PDF内の文字を、使っているPCの VOICEVOX で読み上げます。Chrome 119 以降が必要です。読み上げる前に [VOICEVOX の公式サイト](https://voicevox.hiroshiba.jp/) から VOICEVOX を入手し、同じPCで起動してください。Web Reader for VOICEVOX は VOICEVOX と連携する個人開発の無料拡張機能です。

**はじめて使うとき・以前の版から更新したとき**
設定画面でデータの取り扱いを確認し、「同意して読み上げを有効にする」を押してください。設定からいつでも同意を取り消せます。音声合成は通常方式が既定です。対応エンジンと話者では設定から試験的なストリーミングを選べます。複数文や非対応時は通常方式を使います。

**選択した文字を読む**
Webページで文字を選び、`Alt+Shift+U` または右クリックメニューで読み上げます。

**画像やPDFの文字を読む（OCR・β版）**
`Alt+Shift+O`、ツールバーの拡張機能アイコン、ページ内アイコンの右クリック（初期設定）、またはページの右クリックメニューで範囲指定を始めます。ページ内の文字を取得できる範囲はそのまま読み上げ、画像などの文字は OCR で認識します。PDF ビューアなどページ上で範囲を指定できない画面では、画面OCRの開始時に表示中のタブの見えている部分を撮影し、別タブで範囲を選びます。別タブでは認識した文字を確認・編集してから読み上げられます。認識結果や認識時間は画像によって異なります。

**音声とページ内アイコンの設定**
声、速度、音の高さ、抑揚、音量、文の間隔を変更できます。ページ内アイコンは位置・大きさを調整し、シンプルな円、拡張機能のアイコン、読み上げキャラクター、指定した画像から見た目を選べます。同じ短文を一度の読み上げで続けて読むときの処理と、途中で停止・再開したときの安定性も改善しました。

**データの取り扱い**
読み上げる文字は同じPCの VOICEVOX（`127.0.0.1:50021`）に渡します。OCR はブラウザ内で実行します。画像の処理が必要なときは、ユーザーの操作を起点に表示中のタブの見えている部分を撮影します。撮影対象の確認にタブの URL を一時的に照合します。PDF 等の別タブ方式では、画像をブラウザのセッションストレージで一時的に受け渡します。画面画像や読み上げ内容を外部サーバーに送信しません。設定と指定したアイコン画像は端末のブラウザ内に保存します。

**クレジット**
音声合成に VOICEVOX を利用しています。利用する音源ごとに VOICEVOX と各音声ライブラリの規約に沿ってクレジットを表記してください。表記例は「VOICEVOX:ずんだもん」「VOICEVOX:WhiteCUL」「VOICEVOX 離途」です。

## プライバシー欄

同じ候補の実装と公開プライバシーポリシーに照合して記入します。下表は 1.4.7 の申告案です。[Chrome ウェブストアのプライバシー欄](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy)・[ユーザーデータ FAQ](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq)

| 欄 | 申告案 |
| --- | --- |
| 単一目的 | ユーザーが閲覧中のページから選んだ文字を、端末の VOICEVOX で読み上げます。取得できない文字はユーザーが指定した画像・PDF の範囲から端末内の OCR で取得します。 |
| リモートコード | 「使用していません」。Tesseract.js、ワーカー、WASM コア、横書き・縦書きの日本語モデルは ZIP に同梱します。`wasm-unsafe-eval` は同梱 WASM の実行に使用します。VOICEVOX エンジンは同じ端末の別アプリで、拡張機能はそのローカル API に文字を渡し、音声合成結果を受け取ります。 |
| ウェブサイトのコンテンツ | 申告対象。ユーザーが操作したときに選択テキスト、表示中のタブの画像、OCR 結果を端末内で取り扱います。 |
| ウェブ履歴 | 申告対象。画面取得の直前・直後に、対象確認のため表示中のタブの URL を一時的に照合します。URL を履歴として記録・送信しません。Google の FAQ では、ドメインや URL を含むアクセス先の情報を閲覧アクティビティの例として挙げています。 |
| プライバシーポリシー URL | [公開プライバシーポリシー](https://github.com/ningengakushu-dot/Web-Reader-for-VOICEVOX/blob/main/docs/PRIVACY.md)。提出前に、公開 URL で 1.4.7 の説明が読めることを確認します。 |

画面や選択文には、ユーザーが開いたページの内容によって個人情報やその他の機微な情報が含まれ得ます。機能として収集する項目と、ページ内容に付随し得る情報を申告の補足で明示します。広告・販売・信用評価への利用や外部サーバーへの送信は行いません。ローカル通信には、同一端末のネイティブプログラムに関する Google の FAQ Q16 が該当します。

### 権限の使用理由

| 権限 | ダッシュボード貼り付け用 |
| --- | --- |
| `activeTab` | ツールバー、キーボードショートカット、右クリックメニューから操作したとき、表示中タブの文字取得・範囲指定・画面OCRを行います。 |
| `scripting` | ユーザーが操作したタブに同梱のスクリプトを注入し、選択文字の取得と範囲選択を提供します。更新前から開いていたページへの再注入や、キャプチャ前後の対象ドキュメント確認にも使います。 |
| `contextMenus` | 右クリックメニューに選択読み上げと画面OCRの操作を提供します。 |
| `storage` | 同意状態・更新案内・音声・アイコンの設定を端末のストレージに保持します。PDF 等の別タブ方式ではキャプチャ画像をセッションストレージで一時的に受け渡します。 |
| `offscreen` | MV3 のオフスクリーンドキュメントで VOICEVOX の合成音声を再生し、同梱の Tesseract.js でブラウザ内の OCR を実行します。 |
| `http://127.0.0.1:50021/*` | 同じ端末で動く VOICEVOX のローカル API に読み上げる文字を渡し、話者情報や合成音声を受け取ります。 |
| `<all_urls>` | ページ内アイコンから選択読み上げや範囲指定を起動するため、対象ページでコンテンツスクリプトを動かします。ページ内アイコンは Chrome の `activeTab` が付与されるブラウザ操作に該当しないため、このアイコンからユーザーが画面OCRを指示した場合の `tabs.captureVisibleTab` にホスト権限を使用します。 |

[最小権限のポリシー](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq#minimum-permission)・[`activeTab` の対象操作](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab)・[`captureVisibleTab` の要件](https://developer.chrome.com/docs/extensions/reference/api/tabs#method-captureVisibleTab)・[Manifest V3 のリモートコード要件](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements)

## 審査担当者向けの確認手順

> This Japanese text-to-speech extension requires a locally running VOICEVOX instance at http://127.0.0.1:50021. Install and start VOICEVOX from https://voicevox.hiroshiba.jp/. An account is unnecessary. Open Options and click “同意して読み上げを有効にする” after reviewing the data disclosure. To withdraw consent, click “同意を取り消して停止する”. Select “こんにちは。” in a normal web page and press Alt+Shift+U. To test OCR, press Alt+Shift+O and drag over Japanese text in a sample image. With a PDF viewer, select the area in the capture tab, check or edit the recognized text and click “Read aloud.” Use nonsensitive sample content. If a shortcut is unavailable, use the extension's context menu or check chrome://extensions/shortcuts.

Google は専用のテスト手順欄を必須としていません。外部アプリの入手先と起動条件は公開の掲載説明と上記手順の双方に含めます。[Chrome ウェブストアのテスト手順欄](https://developer.chrome.com/docs/webstore/cws-dashboard-test-instructions)

## 1.2.1 からの更新内容

選択読み上げに加えて、範囲指定、画像・PDF の日本語 OCR、アイコンの移動と外観変更、対応環境でのストリーミングを追加しました。初回にデータの取り扱いを確認できます。表の順序、改行と括弧の間、長文の先読み、停止後の再開を改善しました。

## 提出前の照合

- 同じ ZIP の新規導入・更新を確認し、コミットと SHA-256 を記録する。説明・画像・最小 Chrome バージョン・権限・同意画面・データ利用申告を照合する。
- 公開ポリシー URL が 1.4.7 と一致することを公開前に確認する。開発者ダッシュボードへの入力、提出、公開は別の作業として扱う。
- 同梱のライセンスとモデルの変更通知を確認する。キャラクター画像は ZIP に含めず、端末内エンジンに問い合わせて表示する。
