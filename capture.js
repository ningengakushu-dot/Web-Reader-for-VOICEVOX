// 画面OCR読み上げページ:
// background から storage.session 経由で受け取ったキャプチャ画像を表示し、
// ドラッグ選択された範囲を同梱の Tesseract.js（WASM・完全ローカル動作）でOCRして、
// 既存の GENERATE_VOICE パイプライン（background → offscreen → VOICEVOX）で読み上げる。

// キャプチャ画像の受け渡しキー CAPTURE_STORAGE_KEY は constants.js で、
// OCRワーカー生成・画像切り出し・テキスト整形は ocr-common.js で定義（いずれも先行読み込み）。
(() => {
    // これ未満（表示px）のドラッグはクリック操作とみなして無視する
    const MIN_SELECTION_SIZE = 12;
    let revoked = false;

    const image = document.getElementById("capture-image");
    const container = document.getElementById("capture-container");
    const selectionBox = document.getElementById("selection-box");
    const ocrAllBtn = document.getElementById("ocr-all-btn");
    const ocrStatus = document.getElementById("ocr-status");
    const ocrProgress = document.getElementById("ocr-progress");
    const resultText = document.getElementById("result-text");
    const speakBtn = document.getElementById("speak-btn");
    const stopBtn = document.getElementById("stop-btn");
    const playbackStatus = document.getElementById("playback-status");
    const banner = document.getElementById("banner");

    // OCRの世代トークン。実行中に新しい選択が行われた場合、古い結果を破棄する。
    let ocrGeneration = 0;
    let hasGrid = false;

    const sendRuntimeMessage = globalThis.VVRadioRuntimeMessaging?.send || ((message, callback) => {
        // 単体実行・更新直後など共有アダプターが無い場合も従来どおり安全に失敗させる。
        try {
            if (!chrome.runtime?.id) return false;
            chrome.runtime.sendMessage(message, callback);
            return true;
        } catch (error) {
            return false;
        }
    });
    let ocrInProgress = false;

    // 組版方向（横書き jpn / 縦書き jpn_vert）ごとのワーカーを使い回す。
    // 生成処理（同梱アセットの指定・タイムアウト保護）と使い回しの管理は
    // ocr-common.js の createOcrWorkerPool に集約している。
    // 進捗バーには主経路（元寸・全文）の認識だけを反映する。精錬・局所確認の
    // 各認識も 0→1 を報告するため、生の値をそのまま表示するとバーが何度も
    // 往復する（判別と変換は ocr-common.js の createPrimaryOcrProgressTracker）。
    const ocrDisplayProgress = createPrimaryOcrProgressTracker();
    const workers = createOcrWorkerPool((m, source) => {
        const progress = ocrDisplayProgress.update(m, source);
        if (progress != null) ocrProgress.value = progress;
    });
    const getWorker = workers.get;
    // ワーカーを破棄する（ページ離脱時・認識タイムアウト時）。
    const terminateWorkers = workers.terminate;
    let workerIdleTimer = null;

    function cancelWorkerIdleRelease() {
        if (workerIdleTimer !== null) clearTimeout(workerIdleTimer);
        workerIdleTimer = null;
    }

    function scheduleWorkerIdleRelease() {
        cancelWorkerIdleRelease();
        // キャプチャタブを開いたままでも、連続認識が終わったら学習データを解放する。
        workerIdleTimer = setTimeout(() => {
            workerIdleTimer = null;
            terminateWorkers();
        }, OCR_WORKER_IDLE_RELEASE_MS);
    }

    // --- 初期化 ---

    document.addEventListener("DOMContentLoaded", () => {
        loadCapture();
        checkVoicevoxConnection();
    });

    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local" || !changes.readerConsentVersion || changes.readerConsentVersion.newValue === 1) return;
        revoked = true;
        ocrGeneration++;
        terminateWorkers();
        image.removeAttribute("src");
        resultText.value = "";
        speakBtn.disabled = ocrAllBtn.disabled = true;
        showBanner("利用への同意が取り消されたため、画像と認識結果を消去しました。");
    });

    // background が保存したキャプチャ画像を storage.session から読み込む
    async function loadCapture() {
        const captureId = new URLSearchParams(location.search).get("cid");
        if (!captureId) {
            showBanner("キャプチャ情報が見つかりません。元のページからもう一度実行してください。");
            return;
        }

        try {
            const capture = await chrome.runtime.sendMessage({ type: "TAKE_CAPTURE", captureId });
            if (revoked || !capture?.success || !capture.dataUrl) {
                showBanner("キャプチャを取得できません。元のページからもう一度実行してください。");
                return;
            }

            image.addEventListener("load", () => {
                // 画像の準備ができたらOCRエンジン（横書き）を先行初期化しておく
                // （初回の認識開始までの待ち時間を短縮するため）
                getWorker("jpn").catch((err) => {
                    showBanner(`文字認識エンジンの初期化に失敗しました: ${err.message}`);
                });
                if (!ocrInProgress) scheduleWorkerIdleRelease();
            }, { once: true });
            image.src = capture.dataUrl;
        } catch (err) {
            showBanner(`キャプチャ画像の読み込みに失敗しました: ${err.message}`);
        }
    }

    // VOICEVOXエンジンへの接続を確認し、未起動なら警告を表示する（読み上げ時の躓き防止）
    function checkVoicevoxConnection() {
        const sent = sendRuntimeMessage({ type: "CHECK_CONNECTION" }, (res) => {
            if (chrome.runtime.lastError || !res || !res.success) {
                showBanner("VOICEVOXエンジンに接続できません。読み上げにはVOICEVOXの起動が必要です（OCRは利用できます）。");
            }
        });
        if (!sent) showBanner("拡張機能が更新されました。このタブを再読み込みしてください。");
    }

    function showBanner(message) {
        banner.textContent = message;
        banner.hidden = false;
    }

    // ページを離れるときにワーカーを破棄する
    window.addEventListener("pagehide", () => {
        cancelWorkerIdleRelease();
        terminateWorkers();
    });

    // --- 範囲選択（ドラッグ） ---

    let dragState = null;

    container.addEventListener("mousedown", (e) => {
        if (e.button !== 0) return;
        if (!image.complete || !image.naturalWidth) return;
        e.preventDefault();

        const rect = image.getBoundingClientRect();
        dragState = {
            rect,
            startX: clamp(e.clientX - rect.left, 0, rect.width),
            startY: clamp(e.clientY - rect.top, 0, rect.height),
            moved: false
        };

        document.addEventListener("mousemove", onDragMove);
        document.addEventListener("mouseup", onDragEnd);
    });

    function onDragMove(e) {
        if (!dragState) return;
        const sel = currentSelection(e);
        if (sel.width >= 2 || sel.height >= 2) dragState.moved = true;
        renderSelectionBox(sel);
    }

    function onDragEnd(e) {
        if (!dragState) return;
        document.removeEventListener("mousemove", onDragMove);
        document.removeEventListener("mouseup", onDragEnd);

        const sel = currentSelection(e);
        const state = dragState;
        dragState = null;

        // クリック（微小ドラッグ）は選択解除として扱う
        if (!state.moved || sel.width < MIN_SELECTION_SIZE || sel.height < MIN_SELECTION_SIZE) {
            selectionBox.hidden = true;
            return;
        }

        runOcr(sel);
    }

    // ドラッグ中のマウス位置から表示座標系の選択矩形を計算する
    function currentSelection(e) {
        const rect = dragState.rect;
        const curX = clamp(e.clientX - rect.left, 0, rect.width);
        const curY = clamp(e.clientY - rect.top, 0, rect.height);
        return {
            x: Math.min(dragState.startX, curX),
            y: Math.min(dragState.startY, curY),
            width: Math.abs(curX - dragState.startX),
            height: Math.abs(curY - dragState.startY)
        };
    }

    function renderSelectionBox(sel) {
        selectionBox.style.left = `${sel.x}px`;
        selectionBox.style.top = `${sel.y}px`;
        selectionBox.style.width = `${sel.width}px`;
        selectionBox.style.height = `${sel.height}px`;
        selectionBox.hidden = false;
    }

    function clamp(value, min, max) {
        return Math.max(min, Math.min(max, value));
    }

    // 画像全体をOCRするボタン
    ocrAllBtn.addEventListener("click", () => {
        if (!image.complete || !image.naturalWidth) return;
        const rect = image.getBoundingClientRect();
        renderSelectionBox({ x: 0, y: 0, width: rect.width, height: rect.height });
        runOcr({ x: 0, y: 0, width: rect.width, height: rect.height });
    });

    // --- OCR実行 ---

    async function runOcr(displaySel) {
        // 表示座標 → 実画像座標へ変換（画像は max-width:100% で縮小表示されるため）
        const rect = image.getBoundingClientRect();
        const scaleX = image.naturalWidth / rect.width;
        const scaleY = image.naturalHeight / rect.height;

        const sx = clamp(Math.round(displaySel.x * scaleX), 0, image.naturalWidth - 1);
        const sy = clamp(Math.round(displaySel.y * scaleY), 0, image.naturalHeight - 1);
        const sw = clamp(Math.round(displaySel.width * scaleX), 1, image.naturalWidth - sx);
        const sh = clamp(Math.round(displaySel.height * scaleY), 1, image.naturalHeight - sy);

        const canvas = cropToOcrCanvas(image, sx, sy, sw, sh);

        const generation = ++ocrGeneration;
        cancelWorkerIdleRelease();
        // Tesseractワーカーは同一ワーカー上の並行recognizeに対応しないため、
        // 新しい選択を優先するときは前のワーカーを破棄して競合を防ぐ。
        if (ocrInProgress) terminateWorkers();
        ocrInProgress = true;
        setOcrStatus("文字認識を実行中...");
        ocrDisplayProgress.reset();
        ocrProgress.value = 0;
        ocrProgress.hidden = false;

        try {
            // 組版方向（横書き/縦書き）を自動判定して認識する。
            // 認識がハングしても「実行中」表示が残らないようタイムアウトで打ち切る。
            const data = await withOcrTimeout(
                recognizeWithOrientation(canvas, getWorker),
                OCR_RECOGNIZE_TIMEOUT_MS,
                "文字認識に時間がかかりすぎました。範囲を狭めてお試しください。"
            );
            // 実行中に新しい選択が始まっていたら、この結果は破棄する
            if (generation !== ocrGeneration) return;

            const text = data.cells ? gridSpeechText(data.cells) : normalizeOcrText(data.text);
            if (!text) {
                setOcrStatus("文字を認識できませんでした。範囲を変えてお試しください。", true);
                return;
            }

            hasGrid = !!data.cells;
            resultText.value = text;
            setOcrStatus(`認識が完了しました（信頼度: ${Math.round(data.confidence)}%）`);
        } catch (err) {
            if (generation !== ocrGeneration) return;
            console.error("Capture: OCR失敗:", err);
            // タイムアウトはワーカーがハングした可能性が高いため破棄して作り直させる
            if (err && err.isOcrTimeout) terminateWorkers();
            setOcrStatus(`文字認識に失敗しました: ${err.message}`, true);
        } finally {
            if (generation === ocrGeneration) {
                ocrInProgress = false;
                scheduleWorkerIdleRelease();
                ocrProgress.hidden = true;
            }
        }
    }

    function setOcrStatus(message, isError = false) {
        ocrStatus.textContent = message;
        ocrStatus.classList.toggle("error", isError);
    }

    // --- 読み上げ ---
    let playbackRequestId;
    let playbackRevision = 0;
    let pendingStop;

    sendRuntimeMessage({ type: "PLAYBACK_PAGE_READY" }, () => { void chrome.runtime.lastError; });
    window.addEventListener("pagehide", () => {
        sendRuntimeMessage({ type: "PLAYBACK_PAGE_HIDDEN" }, () => { void chrome.runtime.lastError; });
    });

    speakBtn.addEventListener("click", () => {
        const text = hasGrid ? resultText.value.split("\n").map(cleanForSpeech).join("\n").trim()
            : cleanForSpeech(resultText.value);
        if (!text) {
            setPlaybackStatus("読み上げるテキストがありません。", "error");
            return;
        }

        const revision = ++playbackRevision;
        const sent = sendRuntimeMessage({ type: "GENERATE_VOICE", text }, (response) => {
            const lastError = chrome.runtime.lastError;
            if (revision !== playbackRevision || response?.reported) return;
            if (lastError || !response?.success) {
                const reason = lastError?.message || response?.error || "応答なし";
                setPlaybackStatus(`読み上げの開始に失敗しました: ${reason}`, "error");
            }
        });
        if (!sent) setPlaybackStatus("拡張機能が更新されました。このタブを再読み込みしてください。", "error");
    });

    stopBtn.addEventListener("click", () => {
        playbackRevision++;
        const stop = {};
        pendingStop = stop;
        showPlaybackStopping();
        const sent = sendRuntimeMessage({ type: "STOP_ALL" }, (response) => {
            const lastError = chrome.runtime.lastError;
            if (pendingStop !== stop) return;
            pendingStop = undefined;
            if (lastError || !response?.success) {
                showPlaybackStopFailure(lastError?.message || response?.error || "応答なし");
            } else {
                stopBtn.disabled = true;
                speakBtn.disabled = false;
                setPlaybackStatus("停止しました。");
            }
        });
        if (!sent) {
            pendingStop = undefined;
            showPlaybackStopFailure("拡張機能が更新されました。このタブを再読み込みしてください。");
        }
    });

    // 宛先と読み上げ要求を照合した Service Worker の通知だけを反映する。
    chrome.runtime.onMessage.addListener((request, sender) => {
        if (sender?.id !== chrome.runtime.id) return;
        if (!request || request.target !== "tab" || !request.type?.startsWith("PLAYBACK_")) return;
        if (request.type === "PLAYBACK_PREPARING") {
            playbackRequestId = request.requestId;
        } else if (playbackRequestId != null && request.requestId !== playbackRequestId) {
            return;
        }
        playbackRevision++;
        if (request.type !== "PLAYBACK_STOPPING") pendingStop = undefined;
        speakBtn.disabled = false;

        switch (request.type) {
            case "PLAYBACK_PREPARING":
                stopBtn.disabled = false;
                setPlaybackStatus("読み上げを準備中...", "playing");
                break;
            case "PLAYBACK_STARTED":
                stopBtn.disabled = false;
                setPlaybackStatus("再生中...", "playing");
                break;
            case "PLAYBACK_STOPPING":
                showPlaybackStopping();
                break;
            case "PLAYBACK_ENDED":
                stopBtn.disabled = true;
                setPlaybackStatus("再生が完了しました。");
                break;
            case "PLAYBACK_STOPPED":
                stopBtn.disabled = true;
                setPlaybackStatus("停止しました。");
                break;
            case "PLAYBACK_STOP_FAILED":
                showPlaybackStopFailure(request.error);
                break;
            case "PLAYBACK_START_FAILED":
                stopBtn.disabled = !request.oldVoiceActive;
                setPlaybackStatus(`読み上げの開始に失敗しました: ${request.error}`, "error");
                break;
            case "PLAYBACK_ERROR": {
                stopBtn.disabled = request.terminal !== false;
                const message = `再生エラー: ${request.error || "不明なエラー"}`;
                if (!request.alreadyReported || playbackStatus.textContent !== message) {
                    setPlaybackStatus(message, "error");
                }
                break;
            }
        }
    });

    function showPlaybackStopping() {
        stopBtn.disabled = true;
        speakBtn.disabled = true;
        setPlaybackStatus("停止中...", "playing");
    }

    function showPlaybackStopFailure(reason) {
        stopBtn.disabled = false;
        speakBtn.disabled = false;
        setPlaybackStatus(`停止できませんでした: ${reason} 停止ボタンで再試行できます。`, "error");
    }

    function setPlaybackStatus(message, state = "") {
        playbackStatus.textContent = message;
        playbackStatus.classList.remove("playing", "error");
        if (state) playbackStatus.classList.add(state);
    }
})();
