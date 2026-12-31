// Offscreen Document: 実際の音声再生と合成、およびページ内範囲選択OCRの文字認識を担当

let textQueue = [];
let audioQueue = [];
let isSynthesizing = false;
let isPlaying = false;
let currentAudio = null;
let currentAudioUrl = null;
let currentStreamingPlayer = null;
let activeStreamingPreparation = null;
let pendingNormalRequest = null;
// 再生中の音声とは別に、完成済み音声をどれだけ先読みするか（件数と合計秒数の両方で制限）。
// 全文を再生より速く合成すると、長文では Blob と VOICEVOX の処理負荷が読み上げ終了まで
// 増え続ける。一方で「次の1件だけ」では、短い文（見出し・箇条書きの1行）の直後に長い文が
// 来ると、その合成（音声長の約0.5〜0.7倍）が短い文の再生中に終わらず無音になる。
// 実測（音声1秒あたり合成0.5秒）では、再生済みの音声が数十秒分たまっていれば
// 1件の合成時間（最長で音声30〜60秒＝合成15〜40秒）を吸収できる。
// 24kHz/16bit の WAV は1分で約2.9MB なので、メモリは文章量に依存しない一定範囲に収まる。
// ごく短い音声が続いても、件数が先に頭打ちになって必要秒数を蓄えられなくしない。
// 実音声は45秒を主なメモリ上限とし、件数は異常な長さの応答に対する防御にする。
const MAX_READY_AUDIO_QUEUE = 256;
const MAX_READY_AUDIO_SECONDS = 45;
const MAX_QUERY_LOOKAHEAD_ITEMS = 1024;
let activeSynthesis = null;
let synthesisSecondsPerAudioSecond = 0.7;
let playbackBufferTimer = null;
// 合成の世代トークン。stopAll() で繰り上げることで、停止前に開始済みの
// 合成（in-flight）が完了しても、その結果を破棄して状態に反映させない。
let synthesisGeneration = 0;
// 再生の世代トークン。stopAll() 直後に古い audio.play() の reject が届いても無視する。
let playbackGeneration = 0;
let playbackRequestId;
let playbackLifetimePort;

function watchPlaybackLifetime(documentId) {
    if (!playbackRequestId || !documentId || playbackLifetimePort || !chrome.runtime.connect) return;
    const port = chrome.runtime.connect({ name: "playback-lifetime:" + documentId });
    playbackLifetimePort = port;
    port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        if (playbackLifetimePort !== port) return;
        playbackLifetimePort = null;
        // SW の休止後も、再生中の文書に新しい SW を監視役として接続する。
        setTimeout(() => watchPlaybackLifetime(documentId), 250);
    });
}

// メッセージリスナー
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.target !== 'offscreen') return;
    // 拡張自身（background）からのメッセージに限る（多層防御）
    if (sender.id !== chrome.runtime.id || sender.tab || sender.documentId
        || sender.url !== undefined && sender.url !== chrome.runtime.getURL("background-entry.js")) return;
    const security = globalThis.VVRadioOffscreenSecurity;
    if (security) {
        const checked = security.validate(message);
        if (!checked.ok) {
            sendResponse({ success: false, error: checked.error });
            return false;
        }
        message = checked.message;
    }

    switch (message.type) {
        case 'ENQUEUE_TEXTS': {
            const enqueue = () => {
                playbackRequestId = message.requestId;
                watchPlaybackLifetime(message.offscreenDocumentId);
                enqueueTexts(message.texts, message.settings);
                sendResponse({ success: true });
            };
            const streaming = globalThis.VVRadioStreaming;
            const status = streaming?.cleanupStatus?.() || "ready";
            if (status === "failed") {
                sendResponse({ success: false,
                    error: "音声再生の安全な終了を確認できません。拡張機能を再読み込みしてください。" });
                break;
            }
            if (status === "pending") {
                // STOP_AUDIOを待つ間にもう一度STOPされた要求を復活させない。
                const generation = playbackGeneration;
                streaming.waitForCleanup().then(() => {
                    if (generation !== playbackGeneration) {
                        sendResponse({ success: false, error: "読み上げ開始前に停止されました" });
                        return;
                    }
                    enqueue();
                }).catch(error => sendResponse({ success: false, error: safeErrorMessage(error) }));
                return true; // 非同期sendResponseのためChromeのメッセージポートを保持
            }
            enqueue();
            break;
        }
        case 'TOGGLE_PAUSE_AUDIO':
            togglePlaybackPause().then(paused => sendResponse({ success: true, paused }))
                .catch(() => sendResponse({ success: false, error: "再生中の音声がありません" }));
            return true;
        case 'STOP_AUDIO':
            stopAll().then(() => sendResponse({ success: true }))
                .catch(error => sendResponse({ success: false, error: safeErrorMessage(error) }));
            return true; // AudioContextとreaderの終了が完了するまで成功を返さない
        case 'PREWARM_OCR':
            prewarmOcrWorker().catch(() => {});
            sendResponse({ success: true });
            break;
        case 'OCR_RECOGNIZE':
            // OCRは数秒かかるため応答チャネルは保持せず、完了時に
            // OCR_COMPLETE を background へ送るイベント駆動にする。
            // 共有ワーカーと進捗通知先（ocrProgressTabId）が競合しないよう直列化する。
            if (!enqueueOcrRecognition(message)) {
                sendResponse({ success: false, error: "文字認識の要求が混み合っています。少し待ってから再度お試しください。" });
            } else {
                sendResponse({ success: true });
            }
            break;
    }
    return false;
});

// --- ページ内範囲選択OCR ---

// 通常の読み上げでは OCR 本体を読まない。既存のクラシックスクリプトの依存順序を
// 維持し、拡張に同梱した固定ファイルだけを選択開始または認識要求に応じて読み込む。
const OFFSCREEN_OCR_SCRIPTS = [
    "vendor/tesseract/tesseract.min.js",
    "tesseract-cache-config.js",
    "ocr-image.js",
    "ocr-layout.js",
    "ocr-refine.js",
    "ocr-common.js"
];
let loadedOcrScriptCount = 0;
let ocrRuntimePromise = null;

async function initializeOcrRuntime() {
    while (loadedOcrScriptCount < OFFSCREEN_OCR_SCRIPTS.length) {
        const path = OFFSCREEN_OCR_SCRIPTS[loadedOcrScriptCount];
        const script = document.createElement("script");
        script.src = chrome.runtime.getURL(path);
        try {
            await new Promise((resolve, reject) => {
                script.onload = resolve;
                script.onerror = () => reject(new Error("文字認識の準備に失敗しました。"));
                document.head.appendChild(script);
            });
            loadedOcrScriptCount++;
        } finally {
            script.remove();
        }
    }

    // 主経路（元寸・全文）の進捗だけを通知する。向きの比較や精錬では複数の
    // ワーカーが交互に進捗を報告するため、各認識の数値を累積できない。
    const progress = createPrimaryOcrProgressTracker();
    const workers = createOcrWorkerPool((message, source) => {
        if (ocrProgressTabId == null) return;
        const value = progress.update(message, source);
        if (value != null) {
            notifyBackground("OCR_PROGRESS", {
                tabId: ocrProgressTabId, requestId: ocrProgressRequestId,
                progress: value
            });
        }
    });
    return { progress, workers };
}

function getOcrRuntime() {
    // 先読みと認識で初期化を共有する。失敗時は未読ファイルから再試行し、
    // 読み込み済みスクリプトのトップレベル宣言を重複させない。
    ocrRuntimePromise ??= initializeOcrRuntime().catch((error) => {
        ocrRuntimePromise = null;
        throw error;
    });
    return ocrRuntimePromise;
}

// 進行状況の通知先タブ（OCR実行中のみ設定）
let ocrProgressTabId = null;
let ocrProgressRequestId = null;

// 範囲OCR要求を1件ずつ順に処理するチェーン。共有Tesseractワーカーの recognize は
// 並行呼び出しに耐えず、進捗通知先 ocrProgressTabId もモジュールグローバルのため、
// 複数タブからの同時要求が混線しないよう直列化する。recognizeRegion は自身で
// OCR_COMPLETE を送るため、チェーンは失敗も飲み込んで（catch）次の要求へ進める。
const MAX_PENDING_OCR_REQUESTS = 3;
let pendingOcrRequests = 0;
let ocrChain = Promise.resolve();
function enqueueOcrRecognition(message) {
    if (pendingOcrRequests >= MAX_PENDING_OCR_REQUESTS) return false;
    pendingOcrRequests++;
    const run = ocrChain.then(() => recognizeRegion(message));
    ocrChain = run.catch(() => {}).finally(() => { pendingOcrRequests--; });
    return true;
}

async function prewarmOcrWorker() {
    const { workers } = await getOcrRuntime();
    // 選択を中止した場合も解放する。認識中は認識側で終了時に予約する。
    if (pendingOcrRequests === 0) scheduleOcrWorkerIdleRelease(workers);
    // 選択中は横書きモデルだけを用意し、縦書きモデルは必要になるまで待つ。
    await workers.get("jpn");
}

// Mixed selections already have exact text. Only add independently
// confirmed captions, never a whole-image OCR guess from an icon or photo.
async function readMixedRegion(canvas, selection, scale, mixed, getOcrWorker) {
    const labels = mixed.images.map(() => "");
    let worker, budget;
    for (const [i, { rect }] of mixed.images.entries()) {
        if (budget && (!budget.remaining || Date.now() >= budget.deadline)) break;
        const x = Math.max(0, Math.round(rect.x * scale) - Math.round(selection.x * scale));
        const y = Math.max(0, Math.round(rect.y * scale) - Math.round(selection.y * scale));
        const width = Math.min(canvas.width - x, Math.round(rect.width * scale));
        const height = Math.min(canvas.height - y, Math.round(rect.height * scale));
        if (width < 36 || height < 32 || width * height > OCR_ILLUSTRATION_MAX_AREA) continue;
        const crop = cropToOcrCanvas(canvas, x, y, width, height);
        const evidence = mixed.images.length === 1 && !mixed.gridOnly ? {} : null;
        const grid = findOcrGrid(crop, evidence);
        if (evidence?.openTable) {
            // 開放表は単独時と同じくセルの照合に失敗したら画像だけを通常認識する。
            const data = await recognizeWithOrientation(crop, getOcrWorker);
            labels[i] = data.cells ? gridSpeechText(data.cells) : cleanForSpeech(normalizeOcrText(data.text));
            continue;
        }
        if (grid) {
            worker ??= await getOcrWorker("jpn");
            budget ??= createIllustrationBudget();
            const table = await recognizeOcrGrid(grid, toGrayscale(crop), worker, budget);
            if (table) {
                labels[i] = gridSpeechText(table.cells);
                continue;
            }
        }
        if (mixed.gridOnly) {
            if (typeof findUniversalOcrLayout === "function") {
                const univ = findUniversalOcrLayout(crop);
                if (univ && (univ.kind === "table" || univ.kind === "table-single-row")) {
                    worker ??= await getOcrWorker("jpn");
                    budget ??= createIllustrationBudget();
                    const res = await recognizeUniversalOcrLayout(univ, crop, worker, budget);
                    if (res?.cells?.length) {
                        labels[i] = gridSpeechText(res.cells);
                        continue;
                    }
                }
            }
            return null;
        }
        const layout = findOcrIllustrationLayout(crop);
        if (!layout?.panels?.length && !layout?.callouts) {
            if (typeof findUniversalOcrLayout === "function") {
                const univ = findUniversalOcrLayout(crop);
                if (univ) {
                    worker ??= await getOcrWorker("jpn");
                    budget ??= createIllustrationBudget();
                    const res = await recognizeUniversalOcrLayout(univ, crop, worker, budget);
                    if (res?.cells?.length) {
                        labels[i] = gridSpeechText(res.cells);
                    }
                }
            }
            continue;
        }
        worker ??= await getOcrWorker("jpn");
        budget ??= createIllustrationBudget();
        const grayscale = toGrayscale(crop);
        // The DOM path has no primary OCR pass. A heading can share the
        // drawing's height, so supply the same line evidence as image-only
        // selections, charging this pass against the shared crop budget.
        let primary = null;
        if (layout.callouts && width * height <= 450_000 && budget.remaining && Date.now() < budget.deadline) {
            budget.remaining--;
            const pass = await worker.recognize(grayscale, {}, { text: true, blocks: true });
            primary = pass.data;
        }
        const result = await recognizeOcrIllustration(layout, grayscale, primary, worker, budget);
        if (result?.text) labels[i] = cleanForSpeech(normalizeOcrText(result.text));
    }
    if (!labels.some(Boolean)) return mixed.gridOnly ? null : mixed.fallback;
    const text = joinMixedRegion(mixed.parts, labels);
    return text && text.length <= 200000 ? text : mixed.fallback;
}

function joinMixedRegion(parts, labels) {
    const sequence = [parts[0]];
    const key = text => text.replace(/\s/gu, "");
    for (const [i, label] of labels.entries()) {
        const before = parts[i].split("\n").at(-1);
        const after = parts[i + 1].split("\n")[0];
        if (label && key(label) !== key(before) && key(label) !== key(after)) sequence.push(label);
        sequence.push(parts[i + 1]);
    }
    return sequence.filter(Boolean).join("\n");
}

/**
 * キャプチャ画像から選択範囲を切り出してOCRし、結果を background へ通知する。
 * rect はビューポートのCSSピクセル座標、キャプチャ画像は物理ピクセルのため、
 * 画像幅とビューポート幅の比率で座標変換する（devicePixelRatio・ズーム両対応）。
 */
async function recognizeRegion({ dataUrl, rect, viewportWidth, tabId, requestId, mixed }) {
    ocrProgressTabId = tabId ?? null;
    ocrProgressRequestId = requestId;
    cancelOcrWorkerIdleRelease();
    // requestId は background が古い要求の結果を捨てるための通し番号。そのまま返す。
    const complete = (payload) => notifyBackground("OCR_COMPLETE",
        Number.isInteger(requestId) ? { tabId, requestId, ...payload } : { tabId, ...payload });
    let runtime;
    try {
        runtime = await getOcrRuntime();
        runtime.progress.reset();
        const blob = await (await fetch(dataUrl)).blob();
        const bitmap = await createImageBitmap(blob);
        let canvas;
        const scale = viewportWidth > 0 ? bitmap.width / viewportWidth : 1;
        try {
            const sx = Math.max(0, Math.min(Math.round(rect.x * scale), bitmap.width - 1));
            const sy = Math.max(0, Math.min(Math.round(rect.y * scale), bitmap.height - 1));
            const sw = Math.max(1, Math.min(Math.round(rect.width * scale), bitmap.width - sx));
            const sh = Math.max(1, Math.min(Math.round(rect.height * scale), bitmap.height - sy));
            canvas = cropToOcrCanvas(bitmap, sx, sy, sw, sh);
        } finally {
            bitmap.close();
        }

        if (mixed) {
            let text;
            try {
                text = await withOcrTimeout(readMixedRegion(canvas, rect, scale, mixed, runtime.workers.get),
                    OCR_RECOGNIZE_TIMEOUT_MS, "図版の文字認識がタイムアウトしました。");
            } catch (error) {
                // 表を含むことが前提の要求では、前後の本文だけを成功として返さない。
                if (mixed.gridOnly) throw error;
                if (error.isOcrTimeout) runtime.workers.terminate();
                text = mixed.fallback;
            }
            if (text !== null) {
                complete({ text });
                return;
            }
        }

        // 組版方向（横書き/縦書き）を自動判定して認識する。
        // 認識がハングしても進捗トーストが残り続けないよう、タイムアウトで打ち切る。
        const data = await withOcrTimeout(
            recognizeWithOrientation(canvas, runtime.workers.get),
            OCR_RECOGNIZE_TIMEOUT_MS,
            "文字認識に時間がかかりすぎました。範囲を狭めてお試しください。"
        );
        const text = data.cells ? gridSpeechText(data.cells) : cleanForSpeech(normalizeOcrText(data.text));

        if (!text) {
            complete({ error: "文字を認識できませんでした。範囲を変えてお試しください。" });
            return;
        }
        complete({ text });
    } catch (err) {
        console.error("Offscreen: OCR失敗:", err);
        // タイムアウトはワーカーがハングした可能性が高いため破棄して作り直させる
        if (err?.isOcrTimeout) runtime?.workers.terminate();
        complete({ error: `文字認識に失敗しました: ${err.message}` });
    } finally {
        ocrProgressTabId = null;
        if (runtime) scheduleOcrWorkerIdleRelease(runtime.workers);
    }
}

// OCRワーカーは言語ごとに 14MB の学習データを抱えるため、使い終わってしばらく
// 経ったら破棄する。連続して読み上げる間は保持し、放置時だけメモリを返す。
let ocrIdleTimer = null;

function cancelOcrWorkerIdleRelease() {
    if (ocrIdleTimer) {
        clearTimeout(ocrIdleTimer);
        ocrIdleTimer = null;
    }
}

function scheduleOcrWorkerIdleRelease(workers) {
    cancelOcrWorkerIdleRelease();
    ocrIdleTimer = setTimeout(() => {
        ocrIdleTimer = null;
        workers.terminate();
    }, OCR_WORKER_IDLE_RELEASE_MS);
}

// Offscreen 専用: VOICEVOX ENGINE 0.26.0 の固定44-byte PCM16 WAVストリーム。
// 通常合成は offscreen-audio.js に残し、使えない環境では一切この再生経路に入らない。
(() => {
    const CAPABILITY_TIMEOUT_MS = 1800;
    const CAPABILITY_TTL_MS = 60000;
    const FAILURE_TTL_MS = 30000;
    const RESPONSE_IDLE_MS = 20000;
    // 20秒の無通信は一時停止の可能性がある。さらに40秒だけ同じreadを待ち、
    // 合計60秒で打ち切る（際限なく待機しない）。
    const RESPONSE_STALL_GRACE_MS = 40000;
    const RESPONSE_TOTAL_MS = 10 * 60 * 1000;
    const CANCEL_WAIT_MS = 1200;
    const CONTEXT_CLOSE_WAIT_MS = 3000;
    // 通信中の無音・欠落を出力しないため、検証済みの全文がこの量に収まるときだけ
    // ストリーミング再生する。超過・通信失敗は、出力前に通常合成へ戻す。
    const BUFFER_SECONDS_LIMIT = 5;
    const MAX_AUDIO_BYTES = 128 * 1024 * 1024;
    const NATIVE_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
    const cache = new Map();
    // 停止直後に次の再生が来ても、前のAudioContext.close()完了を先に待つ。
    let pendingContextClose = Promise.resolve();
    let activeCleanupCount = 0;
    let cleanupFailure = null;

    function cleanupStatus() {
        return cleanupFailure ? "failed" : activeCleanupCount > 0 ? "pending" : "ready";
    }

    async function waitForCleanup() {
        await pendingContextClose;
        if (cleanupFailure) throw cleanupFailure;
    }

    // 終了処理の片方が停止しても、もう片方の終了処理を妨げない。
    function boundedCleanup(promise, milliseconds, label) {
        let timer;
        return Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(label + " の終了がタイムアウトしました")),
                    milliseconds);
            })
        ]).finally(() => clearTimeout(timer));
    }

    // Promise.reject(undefined/null)やmessage getterの例外が、失敗状態の記録を妨げない。
    function describeRejection(reason) {
        try {
            if (reason == null) return String(reason);
            const message = reason.message;
            return typeof message === "string" && message ? message : String(reason);
        } catch (error) {
            return "詳細を取得できない終了エラー";
        }
    }

    function monotonicNow() {
        return globalThis.performance?.now?.() ?? Date.now();
    }

    // Fetchのabort後、ReadableStreamはerrored状態になるため、
    // cancel()が既に報告された読取エラーやAbortErrorで拒否されても正常な場合がある。
    function isExpectedCancelRejection(reason, previousReadError) {
        try {
            return (reason != null && reason.name === "AbortError")
                || (previousReadError.failed && Object.is(reason, previousReadError.reason));
        } catch (error) {
            return false;
        }
    }

    function invalidate(speakerId) {
        if (speakerId == null) cache.clear();
        else cache.delete(VOICEVOX_BASE_URL + ":" + speakerId);
    }

    function suppress(speakerId) {
        cache.set(VOICEVOX_BASE_URL + ":" + speakerId,
            { supported: false, until: Date.now() + FAILURE_TTL_MS, reason: "stream-error" });
    }

    // 0.26.0 の /engine_manifest API は supported_features の各値を bool に平坦化する。
    // engine_manifest.json 自体の {value:true} と混同しない。
    async function supports(speakerId, forceNormal = false, options = {}) {
        if (forceNormal || typeof globalThis.AudioContext !== "function") return false;
        const signal = options?.signal;
        if (signal?.aborted) throw new Error("ストリーミング準備が中断されました");
        const key = VOICEVOX_BASE_URL + ":" + speakerId;
        const saved = cache.get(key);
        if (saved && saved.until > Date.now()) return saved.supported;
        const controller = new AbortController();
        const abortFromRequest = () => controller.abort();
        signal?.addEventListener?.("abort", abortFromRequest, { once: true });
        const timer = setTimeout(() => controller.abort(), CAPABILITY_TIMEOUT_MS);
        let supported = false;
        let fingerprint = null;
        try {
            const get = (path) => fetch(VOICEVOX_BASE_URL + path, { redirect: "error", credentials: "omit", cache: "no-store", signal: controller.signal })
                .then(async (res) => {
                    if (!res.ok) throw new Error("ENGINE capability status " + res.status);
                    return readJsonResponseWithLimit(res, 1024 * 1024, CAPABILITY_TIMEOUT_MS);
                });
            // 旧ENGINEでは /engine_manifest 自体が未対応の場合もある。
            // まず1つだけ問い合わせ、非対応なら /speakers・/version を追加取得しない。
            const manifest = await get("/engine_manifest");
            if (manifest?.supported_features?.streaming_synthesis === true) {
                const [speakers, version] = await Promise.all([
                    get("/speakers"), get("/version")
                ]);
                const styles = Array.isArray(speakers) ? speakers.flatMap((s) =>
                    Array.isArray(s?.styles) ? s.styles.slice(0, 1000) : []) : [];
                const style = styles.find((s) => Number(s?.id) === Number(speakerId));
                supported = style?.type === "streaming_talk";
                fingerprint = String(manifest?.uuid || "").slice(0, 100)
                    + ":" + String(version || "").slice(0, 100);
            }
        } catch (error) {
            if (signal?.aborted) throw error;
            supported = false;
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener?.("abort", abortFromRequest);
            controller.abort();
        }
        cache.set(key, { supported, fingerprint, until: Date.now()
            + (supported ? CAPABILITY_TTL_MS : FAILURE_TTL_MS) });
        return supported;
    }

    function pcmHeader(bytes, query, contentLength) {
        if (bytes.byteLength !== 44) throw new Error("WAV header length");
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const ascii = (at, size) => String.fromCharCode(...bytes.subarray(at, at + size));
        const channels = view.getUint16(22, true);
        const sampleRate = view.getUint32(24, true);
        const block = view.getUint16(32, true);
        const dataBytes = view.getUint32(40, true);
        const fileBytes = 44 + dataBytes;
        if (ascii(0, 4) !== "RIFF" || ascii(8, 8) !== "WAVEfmt "
            || ascii(36, 4) !== "data" || view.getUint32(16, true) !== 16
            || view.getUint16(20, true) !== 1 || view.getUint16(34, true) !== 16
            || (channels !== 1 && channels !== 2) || sampleRate < 8000 || sampleRate > 192000
            || block !== channels * 2 || view.getUint32(28, true) !== sampleRate * block
            || view.getUint32(4, true) !== fileBytes - 8
            || dataBytes === 0 || dataBytes > MAX_AUDIO_BYTES - 44 || dataBytes % block !== 0
            || sampleRate !== Number(query.outputSamplingRate)
            || channels !== (query.outputStereo ? 2 : 1)
            || (contentLength != null && contentLength !== fileBytes)) {
            throw new Error("VOICEVOXストリームのWAV形式が不正です");
        }
        return { channels, sampleRate, dataBytes, block, fileBytes };
    }

    function createPlayer(query, speaker, onStart) {
        const controller = new AbortController();
        let context = null;
        let reader = null;
        let stopped = false;
        // idle: 未予約 / scheduled: 予約済みだが開始前 /
        // started: 音声開始時刻に到達 / cancelled: 予約取消し・Context解放を確認。
        let playbackState = "idle";
        let firstScheduledAt = null;
        let stopPromise = null;
        let cleanupSucceeded = false;
        let exceedsBufferLimit = false;
        let firstOutputAnalyser = null;
        const previousReadError = { failed: false, reason: undefined };
        let source = null;
        let startTimer = null;
        let pausePlaybackTimeout = null;
        const abortError = () => new Error("ストリーミング再生が中断されました");
        const ensureActive = () => { if (stopped || controller.signal.aborted) throw abortError(); };
        const stop = () => {
            if (stopPromise) return stopPromise;
            stopped = true;
            if (startTimer != null) clearTimeout(startTimer);
            startTimer = null;
            let cancelledSources = true;
            // abort()は同期処理中に長く停止することがある。出力ノードを先に止め、
            // その後にレンダリング側のPCMと音声クロックで先頭が出ていないことを調べる。
            if (source) {
                source.onended = null;
                try {
                    source.stop(0);
                } catch (error) {
                    cancelledSources = false;
                }
            }
            const stopRequestedBeforeStart = playbackState === "scheduled" && context !== null
                && context.currentTime < firstScheduledAt;
            let renderedOutput = playbackState === "started";
            if (firstOutputAnalyser) {
                try {
                    const samples = new Float32Array(firstOutputAnalyser.fftSize);
                    firstOutputAnalyser.getFloatTimeDomainData(samples);
                    renderedOutput ||= samples.some(sample => sample !== 0);
                } catch (error) {
                    // 出力を確認できない場合は再合成を許可しない。
                    renderedOutput = true;
                }
            }
            const beforeStart = stopRequestedBeforeStart && !renderedOutput;
            if (source) {
                try { source.disconnect(); } catch (error) {}
                source = null;
            }
            // source.stop()とPCM確認の後で通信をabortする。abort側の遅延中に
            // 予約音源が先頭から鳴り始める競合を避ける。
            let abortFailed = false;
            let abortFailure;
            try { controller.abort(); } catch (error) { abortFailed = true; abortFailure = error; }
            // AudioContext解放とネットワーク取消しは並列に実行し、それぞれ期限を設ける。
            // reader.cancel()が永遠に返らなくてもclose()を実行し、STOP_AUDIOに有限時間で応答する。
            const closeRequest = context
                ? Promise.resolve().then(() => context.close()) : Promise.resolve();
            const cancelRequest = reader
                ? Promise.resolve().then(() => reader.cancel()) : Promise.resolve();
            stopPromise = (async () => {
                const [closeResult, cancelResult] = await Promise.allSettled([
                    boundedCleanup(closeRequest, CONTEXT_CLOSE_WAIT_MS, "AudioContext"),
                    boundedCleanup(cancelRequest, CANCEL_WAIT_MS, "ストリーム")
                ]);
                let readerReleaseFailed = false;
                try {
                    if (reader && typeof reader.releaseLock !== "function") {
                        throw new Error("Reader.releaseLock() がありません");
                    }
                    reader?.releaseLock();
                    reader = null;
                } catch (error) {
                    readerReleaseFailed = true;
                }
                const unexpectedCancelFailure = cancelResult.status === "rejected"
                    && !isExpectedCancelRejection(cancelResult.reason, previousReadError);
                const unsafe = !cancelledSources || closeResult.status === "rejected"
                    || unexpectedCancelFailure || readerReleaseFailed || abortFailed;
                if (unsafe) {
                    // エラー内容の整形・ログ出力より先に必ず安全ロックを確定する。
                    cleanupFailure ||= new Error(
                        "音声再生の安全な終了を確認できません。拡張機能を再読み込みしてください。");
                    if (playbackState === "scheduled") playbackState = "started";
                    const issues = [];
                    if (!cancelledSources) issues.push("予約音源の停止に失敗しました");
                    if (closeResult.status === "rejected") {
                        issues.push("AudioContext: " + describeRejection(closeResult.reason));
                    }
                    if (unexpectedCancelFailure) {
                        issues.push("Reader: " + describeRejection(cancelResult.reason));
                    }
                    if (readerReleaseFailed) issues.push("Readerロックの解放に失敗しました");
                    if (abortFailed) {
                        issues.push("通信中断: " + describeRejection(abortFailure));
                    }
                    try {
                        console.error("Offscreen: ストリーミング終了失敗:", issues.join(" / "));
                    } catch (error) {}
                    // close()失敗や取消し未解決は再開しない。予期されたabort拒否はここに入らない。
                    throw cleanupFailure;
                }
                cleanupSucceeded = true;
                if (playbackState === "scheduled") {
                    playbackState = beforeStart ? "cancelled" : "started";
                }
            })();
            activeCleanupCount++;
            const tracked = stopPromise.finally(() => { activeCleanupCount--; });
            // 終了失敗を後続のwaitForCleanupで検知する一方、未待機時のunhandledを防ぐ。
            void tracked.catch(() => {});
            pendingContextClose = Promise.allSettled([pendingContextClose, tracked])
                .then(() => {});
            return stopPromise;
        };
        async function run() {
            const deadline = monotonicNow() + RESPONSE_TOTAL_MS;
            const remainingResponseMs = () => deadline - monotonicNow();
            // 前回停止処理と同じOffscreen環境でのAudioContext作成を直列化する。
            await waitForCleanup();
            ensureActive();
            const header = new Uint8Array(44);
            let headerUsed = 0;
            let received = 0;
            let payloadReceived = 0;
            let meta = null;
            let pcmLeft = new Uint8Array(4);
            let pcmLeftCount = 0;
            let buffer = null;
            let channelData = null;
            let frameIndex = 0;
            let finishResolve;
            const finished = new Promise((resolve) => { finishResolve = resolve; });
            async function timed(promise, timeoutMs, abortOnTimeout = true) {
                let timer;
                let abortListener;
                try {
                    const remaining = remainingResponseMs();
                    if (remaining <= 0) throw new Error("ストリーミング全体の時間上限を超えました");
                    const effectiveTimeout = Math.min(timeoutMs, remaining);
                    const overallDeadlineFirst = remaining <= timeoutMs;
                    return await Promise.race([
                        promise,
                        new Promise((_, reject) => {
                            abortListener = () => reject(abortError());
                            controller.signal.addEventListener("abort", abortListener, { once: true });
                            if (controller.signal.aborted) abortListener();
                            const expire = () => {
                                const error = new Error(overallDeadlineFirst
                                    ? "ストリーミング全体の時間上限を超えました"
                                    : "VOICEVOXストリームの受信タイムアウト");
                                if (!overallDeadlineFirst) error.streamIdleTimeout = true;
                                reject(error);
                                if (abortOnTimeout) controller.abort();
                            };
                            timer = setTimeout(expire, effectiveTimeout);
                            if (promise === finished) {
                                // WAVを全量受信した後だけ、利用者が一時停止した時間を除外する。
                                let budget = effectiveTimeout;
                                let startedAt = monotonicNow();
                                pausePlaybackTimeout = paused => {
                                    if (paused) {
                                        clearTimeout(timer);
                                        budget -= monotonicNow() - startedAt;
                                    } else {
                                        startedAt = monotonicNow();
                                        timer = setTimeout(expire, Math.max(0, budget));
                                    }
                                };
                            }
                        })
                    ]);
                } finally {
                    clearTimeout(timer);
                    if (promise === finished) pausePlaybackTimeout = null;
                    if (abortListener) controller.signal.removeEventListener("abort", abortListener);
                }
            }

            async function readStreamChunk() {
                const remainingTime = remainingResponseMs();
                if (remainingTime <= 0) throw new Error("ストリーミング受信の時間上限を超えました");
                // 同じ reader.read() を待ち直す。再度 read() を呼ぶと受信順序が変わる。
                let readPromise;
                try {
                    readPromise = Promise.resolve(reader.read()).catch(error => {
                        previousReadError.failed = true;
                        previousReadError.reason = error;
                        throw error;
                    });
                } catch (error) {
                    previousReadError.failed = true;
                    previousReadError.reason = error;
                    throw error;
                }
                try {
                    return await timed(readPromise, Math.min(RESPONSE_IDLE_MS, remainingTime), false);
                } catch (error) {
                    if (!error?.streamIdleTimeout) throw error;
                    ensureActive();
                    const graceMs = Math.min(RESPONSE_STALL_GRACE_MS, remainingResponseMs());
                    if (graceMs <= 0) {
                        throw new Error("ストリーミング受信の時間上限を超えました");
                    }
                    return timed(readPromise, graceMs);
                }
            }

            async function scheduleBuffer() {
                ensureActive();
                if (context.state !== "running") {
                    await timed(context.resume(), 3000);
                    ensureActive();
                    if (context.state !== "running") {
                        throw new Error("Chromeの音声再生機構を開始できません");
                    }
                }

                // 音声クロックが予約処理中に進んでも、PCMの途中に継ぎ目を作らない。
                source = context.createBufferSource();
                source.buffer = buffer;
                if (typeof context.createAnalyser === "function") {
                    firstOutputAnalyser = context.createAnalyser();
                    firstOutputAnalyser.fftSize = 16384;
                    source.connect(firstOutputAnalyser);
                    firstOutputAnalyser.connect(context.destination);
                } else {
                    source.connect(context.destination);
                }

                const reportActualStart = () => {
                    startTimer = null;
                    if (stopped || context.state !== "running" || playbackState !== "scheduled") return;
                    const remainingMs = (firstScheduledAt - context.currentTime) * 1000;
                    if (remainingMs > 0) {
                        startTimer = setTimeout(reportActualStart, Math.max(1, remainingMs));
                        return;
                    }
                    playbackState = "started";
                    onStart();
                };
                source.onended = () => {
                    source.disconnect();
                    source = null;
                    if (playbackState === "scheduled") {
                        clearTimeout(startTimer);
                        startTimer = null;
                        playbackState = "started";
                        onStart();
                    }
                    finishResolve();
                };

                // 予約の取消しに必要な余裕を残し、全量受信後の待ち時間を抑える。
                firstScheduledAt = context.currentTime + 0.025;
                try {
                    source.start(firstScheduledAt);
                } catch (error) {
                    source.onended = null;
                    source.disconnect();
                    source = null;
                    throw error;
                }
                playbackState = "scheduled";
                startTimer = setTimeout(reportActualStart,
                    Math.max(1, (firstScheduledAt - context.currentTime) * 1000));
            }

            function writePcmFrames(bytes, position, frames) {
                const { channels, block } = meta;
                const offset = bytes.byteOffset + position;
                const endFrame = frameIndex + frames;
                // A typed view avoids decoding byte order per sample. Fetch may
                // split the WAV at an odd byte, so retain an unaligned path.
                if (NATIVE_LITTLE_ENDIAN && offset % 2 === 0) {
                    const samples = new Int16Array(bytes.buffer, offset, frames * channels);
                    for (let channel = 0; channel < channels; channel++) {
                        const target = channelData[channel];
                        for (let frame = frameIndex, sample = channel; frame < endFrame; frame++, sample += channels) {
                            target[frame] = samples[sample] / 32768;
                        }
                    }
                } else {
                    const view = new DataView(bytes.buffer, offset, frames * block);
                    for (let channel = 0; channel < channels; channel++) {
                        const target = channelData[channel];
                        for (let frame = frameIndex, at = channel * 2; frame < endFrame; frame++, at += block) {
                            target[frame] = view.getInt16(at, true) / 32768;
                        }
                    }
                }
                frameIndex = endFrame;
            }

            function acceptPcm(bytes) {
                let position = 0;
                if (pcmLeftCount) {
                    const needed = meta.block - pcmLeftCount;
                    const take = Math.min(needed, bytes.length);
                    pcmLeft.set(bytes.subarray(0, take), pcmLeftCount);
                    pcmLeftCount += take;
                    position = take;
                    if (pcmLeftCount === meta.block) {
                        writePcmFrames(pcmLeft, 0, 1);
                        pcmLeftCount = 0;
                    }
                }
                const frames = Math.floor((bytes.length - position) / meta.block);
                if (frames > 0) {
                    writePcmFrames(bytes, position, frames);
                    position += frames * meta.block;
                }
                if (position < bytes.length) {
                    pcmLeft.set(bytes.subarray(position), 0);
                    pcmLeftCount = bytes.length - position;
                }
            }

            // 全量を検証してから再生するため、上限内の音声は1回の生成にまとめる。
            try {
                const response = await timed(fetch(VOICEVOX_BASE_URL +
                    "/streaming_synthesis?speaker=" + encodeURIComponent(speaker)
                    + `&segment_length=${BUFFER_SECONDS_LIMIT}&start_offset=0`, {
                    redirect: "error", credentials: "omit", cache: "no-store",
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(query),
                    signal: controller.signal
                }), 60000);
                ensureActive();
                if (!response.ok) {
                    const error = new Error("ストリーミング合成エラー (" + response.status + ")");
                    error.httpStatus = response.status;
                    throw error;
                }
                if (!response.body?.getReader) throw new Error("ストリーミング受信が利用できません");
                const lengthString = response.headers?.get?.("content-length");
                const length = lengthString == null ? null : Number(lengthString);
                if (length != null && (!Number.isSafeInteger(length) || length < 44
                    || length > MAX_AUDIO_BYTES)) throw new Error("ストリームのサイズが不正です");
                reader = response.body.getReader();
                while (true) {
                    ensureActive();
                    const { done, value } = await readStreamChunk();
                    ensureActive();
                    if (done) break;
                    if (!(value instanceof Uint8Array) || value.byteLength > 2 * 1024 * 1024) {
                        throw new Error("ストリーム受信チャンクが不正です");
                    }
                    received += value.length;
                    if (received > MAX_AUDIO_BYTES || (length != null && received > length)) {
                        throw new Error("VOICEVOX音声応答が大きすぎます");
                    }
                    let offset = 0;
                    if (headerUsed < 44) {
                        const count = Math.min(44 - headerUsed, value.length);
                        header.set(value.subarray(0, count), headerUsed);
                        headerUsed += count;
                        offset += count;
                        if (headerUsed === 44) {
                            meta = pcmHeader(header, query, length);
                            if (meta.dataBytes > BUFFER_SECONDS_LIMIT * meta.sampleRate * meta.block) {
                                exceedsBufferLimit = true;
                                throw new Error("音声バッファの上限を超えたため通常合成へ切り替えます");
                            }
                            context = new AudioContext({ sampleRate: meta.sampleRate });
                            buffer = context.createBuffer(
                                meta.channels, meta.dataBytes / meta.block, meta.sampleRate);
                            channelData = Array.from({ length: meta.channels },
                                (_, channel) => buffer.getChannelData(channel));
                        }
                    }
                    if (meta && offset < value.length) {
                        const part = value.subarray(offset);
                        payloadReceived += part.byteLength;
                        if (payloadReceived > meta.dataBytes) throw new Error("WAVデータの過剰受信");
                        acceptPcm(part);
                    }
                }
                if (!meta || received !== meta.fileBytes || payloadReceived !== meta.dataBytes
                    || (length != null && received !== length) || pcmLeftCount !== 0) {
                    throw new Error("VOICEVOXストリームの音声末尾が欠損しています");
                }
                await scheduleBuffer();
                await timed(finished, RESPONSE_TOTAL_MS);
                ensureActive();
            } finally {
                await stop();
            }
        }
        return {
            run, stop,
            async togglePause() {
                if (stopped || playbackState !== "started" || !source) throw new Error("再生中ではありません");
                const pause = context.state === "running";
                await (pause ? context.suspend() : context.resume());
                ensureActive();
                pausePlaybackTimeout?.(pause);
                return pause;
            },
            get started() {
                return playbackState === "started" || (playbackState === "scheduled"
                    && context !== null && context.currentTime >= firstScheduledAt);
            },
            get exceedsBufferLimit() { return exceedsBufferLimit; },
            get canFallback() {
                return cleanupSucceeded && cleanupFailure === null
                    && (playbackState === "idle" || playbackState === "cancelled");
            }
        };
    }

    function lockCleanup(reason) {
        cleanupFailure ||= new Error("通信の安全な終了を確認できません。拡張機能を再読み込みしてください: "
            + describeRejection(reason));
        return cleanupFailure;
    }

    globalThis.VVRadioStreaming = Object.freeze({
        supports, invalidate, suppress, createPlayer, pcmHeader, lockCleanup,
        cleanupStatus, waitForCleanup, bufferSecondsLimit: BUFFER_SECONDS_LIMIT
    });
})();
/**
 * 分割済みのテキストをまとめて合成待ちキューに追加し、合成プロセスを開始する。
 * 1文ずつ別メッセージで受け取ると、短い文では先頭の再生が終わった時点で
 * キューが空になり、まだ後続が残っているのに読み上げ終了として通知してしまう
 * （アイコンが途中で待機状態に戻る）。必ず全文をまとめて積む。
 */
function enqueueTexts(texts, settings) {
    if (!Array.isArray(texts) || texts.length === 0) return;
    // 連続する文章のストリーミング切替は無音区間の実機検証が未完了。
    // 音切れ対策が確立している従来の先読み経路を複数文では優先する。
    const playbackSettings = texts.length > 1
        ? { ...settings, synthesisMode: "normal" } : settings;
    const previousByText = new Map();
    for (const text of texts) {
        const item = { text, settings: playbackSettings };
        const previous = previousByText.get(text);
        if (previous) {
            previous.repeatGroup ??= {};
            previous.hasLaterRepeat = true;
            item.repeatGroup = previous.repeatGroup;
        }
        previousByText.set(text, item);
        textQueue.push(item);
    }
    processSynthesis();
}

// エンジンが特定の文だけを HTTP エラーで拒否したとき、その文を捨てる前に何回まで
// 半分に割って試すか（1文が最大8片になる）。
// エンジンは1回の要求のアクセント句が49を超えると 500 を返し（実測:
// tools/reading-corpus-check.mjs）、従来はその文が音声から黙って消え、前後の文が
// つながって聞こえていた＝利用者から見た「読み飛ばし」。分割して出し直せば読める。
const MAX_SYNTHESIS_SPLIT_DEPTH = 3;
// これより短い文は、長さが原因ではないので割らずに従来どおり諦める。
const MIN_SYNTHESIS_SPLIT_CHARS = 8;
// 続けてこの回数だけ文の合成に失敗したら、残りのキューを捨てて通知を打ち切る。
// 話者IDが今のエンジンに存在しない（VOICEVOXの入れ替え・キャラ構成の変更）、同じポートを
// 別のプロセスが使っている、といった原因はどの文でも同じように失敗するため、続けても
// 利用者は無音のまま待たされ、文の数だけエラー表示が上書きされ続けるだけになる。
// 1〜2件なら「その文だけ読めなかった」可能性があるので続行する。
const MAX_CONSECUTIVE_SYNTHESIS_FAILURES = 3;
const STREAMING_PREPARATION_CANCEL_WAIT_MS = 1200;
// 近い音声長は WAV ヘッダーで確かめる。モーラ長の合計と実 WAV には丸め等の差がある。
const STREAMING_DURATION_MARGIN_SECONDS = 0.5;
const MAX_REPEAT_WAV_BYTES = 512 * 1024;
const MAX_REPEAT_WAV_ITEMS = 8;
const repeatWavs = new Map();
let consecutiveSynthesisFailures = 0;

function rememberRepeatWav(group, query, blob) {
    if (blob.size > MAX_REPEAT_WAV_BYTES) return;
    repeatWavs.delete(group);
    let bytes = blob.size;
    for (const cached of repeatWavs.values()) bytes += cached.blob.size;
    while (bytes > MAX_REPEAT_WAV_BYTES || repeatWavs.size >= MAX_REPEAT_WAV_ITEMS) {
        const oldest = repeatWavs.keys().next().value;
        bytes -= repeatWavs.get(oldest).blob.size;
        repeatWavs.delete(oldest);
    }
    // 先読み範囲を超えた文のために、クエリを保持し続けない。
    repeatWavs.set(group, { query: new WeakRef(query), blob });
}

function safeErrorMessage(error) {
    try {
        if (error == null) return String(error);
        const message = error.message;
        if (typeof message === "string" && message) return message;
        return String(error);
    } catch (ignored) {
        return "詳細不明のエラー";
    }
}

function waitForStreamingPreparation(preparation) {
    if (!preparation) return Promise.resolve();
    let timer;
    const settled = Promise.resolve(preparation.promise).then(() => undefined, () => undefined);
    const deadline = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(
            "ストリーミング準備通信の終了を確認できませんでした")),
        STREAMING_PREPARATION_CANCEL_WAIT_MS);
    });
    return Promise.race([settled, deadline]).catch(error => {
        throw globalThis.VVRadioStreaming?.lockCleanup?.(error) || error;
    }).finally(() => clearTimeout(timer));
}

/**
 * 合成に失敗した文を2つに割る。句読点・閉じ括弧の直後のうち中央にいちばん近い位置で
 * 切り、区切りが無ければ中央で切る。割れないときは null。
 * @param {string} text
 * @returns {[string, string] | null}
 */
function splitSynthesisText(text) {
    const chars = [...(text || "")];
    if (chars.length < MIN_SYNTHESIS_SPLIT_CHARS) return null;
    const middle = Math.floor(chars.length / 2);
    let cut = -1;
    for (let i = 1; i < chars.length; i++) {
        if (!/[。．！？!?、，,」』）)]/.test(chars[i - 1])) continue;
        if (cut < 0 || Math.abs(i - middle) < Math.abs(cut - middle)) cut = i;
    }
    if (cut <= 0 || cut >= chars.length) cut = middle;
    const head = chars.slice(0, cut).join("").trim();
    const tail = chars.slice(cut).join("").trim();
    if (!head || !tail) return null;
    return [head, tail];
}

/**
 * 合成待ちキューを処理し、音声を生成する
 */
function readyAudioSeconds() {
    return audioQueue.reduce((sum, item) => sum + (item.durationSec || 0), 0);
}

function audioClockMs() {
    return globalThis.performance?.now?.() ?? Date.now();
}

function trackNormalRequest(request) {
    // ENGINE の /synthesis は接続を切っても演算を継続する。停止の表示はすぐ返し、
    // 次の音声要求だけを旧通信の完了または既存のタイムアウトまで待たせる。
    const release = () => {
        if (pendingNormalRequest === done) pendingNormalRequest = null;
    };
    const done = request.then(release, release);
    pendingNormalRequest = done;
    return request;
}

// 文の文字数ではなく、エンジンが返したモーラ長で先の合成負荷を予測する。
// 短文が複数続いてから長文が来る場合も見る必要があるので、次の1件だけにはしない。
// WAVとは別の上限で軽いクエリを先読みする。音声が短い場合、WAVの件数上限で
// クエリも打ち切ると、その先にある長い合成を開始前に発見できない。
async function prepareSynthesisWindow(item, generation) {
    let seconds = readyAudioSeconds();
    let count = audioQueue.length;
    // 再生より少し速いだけのエンジンほど蓄積が遅いので、より遠くまで調べる。
    // 45〜450秒相当、かつ1024件で上限を固定し、全文分を無制限には保持しない。
    const headroom = Math.max(0.1, 1 - synthesisSecondsPerAudioSecond * 1.2);
    const lookaheadSeconds = MAX_READY_AUDIO_SECONDS / headroom;
    const preparedRepeats = new Map();
    for (let index = -1; index < textQueue.length; index++) {
        if (index >= 0 && (count >= MAX_QUERY_LOOKAHEAD_ITEMS || seconds >= lookaheadSeconds)) break;
        const pending = index < 0 ? item : textQueue[index];
        if (!pending.query && !pending.queryError) {
            try {
                const query = preparedRepeats.get(pending.repeatGroup)
                    ?? await trackNormalRequest(prepareVoiceQuery(pending.text, pending.settings));
                if (generation !== synthesisGeneration) return false;
                pending.query = query;
                pending.durationSec = estimateQueryDurationSec(query, pending.settings.speedScale);
            } catch (error) {
                if (generation !== synthesisGeneration) return false;
                // null/undefined の拒否も、先読み済みの失敗としてキューに残す。
                pending.queryError = error || new Error(safeErrorMessage(error));
            }
        }
        // 失敗は元の合成キューの順番で処理し、分割再試行とエラー通知の契約を保つ。
        // 到達不能のまま後続全件に同じ要求を出さない。
        if (pending.queryError) break;
        if (pending.repeatGroup) preparedRepeats.set(pending.repeatGroup, pending.query);
        seconds += pending.durationSec;
        count++;
    }
    return generation === synthesisGeneration;
}

function requiredPlaybackBufferSeconds() {
    // 直近の合成実測に20%の余裕を持たせる。実測値は各合成で更新するので、
    // エンジン起動時の一時的な遅さを以降ずっと引きずらない。
    const rate = synthesisSecondsPerAudioSecond * 1.2;
    let synthesisSeconds = 0;
    let precedingAudioSeconds = 0;
    let required = 0;
    const add = (durationSec, elapsed = 0) => {
        synthesisSeconds += Math.max(0, durationSec * rate - elapsed);
        required = Math.max(required, synthesisSeconds - precedingAudioSeconds);
        precedingAudioSeconds += durationSec;
    };
    if (activeSynthesis?.durationSec != null) {
        add(activeSynthesis.durationSec, Math.max(0, audioClockMs() - activeSynthesis.startedAt) / 1000);
    }
    for (const pending of textQueue) {
        if (!pending.query || pending.queryError) break;
        add(pending.durationSec);
    }
    return required > 0 ? required + 0.1 : 0;
}

function clearPlaybackBufferTimer() {
    if (playbackBufferTimer !== null) clearTimeout(playbackBufferTimer);
    playbackBufferTimer = null;
}

async function processSynthesis() {
    if (isSynthesizing || currentStreamingPlayer || audioQueue.some(item => item.streaming)
        || textQueue.length === 0
        || audioQueue.length >= MAX_READY_AUDIO_QUEUE
        || readyAudioSeconds() >= MAX_READY_AUDIO_SECONDS) return;

    isSynthesizing = true;
    const item = textQueue.shift();
    // この合成が属する世代を記録。完了時に世代が進んでいれば stale とみなす。
    const generation = synthesisGeneration;
    activeSynthesis = { durationSec: null, startedAt: null };

    try {
        if (pendingNormalRequest) await pendingNormalRequest;
        if (generation !== synthesisGeneration) return;
        let streamingQuery = null;
        // 機能照会とクエリ取得も再生準備の一部として扱い、STOP_AUDIOから同じ要求単位の
        // AbortSignalを渡す。準備段階で止められた旧要求が次の再生と重ならないよう記録する。
        if (!item.forceNormal && item.settings.synthesisMode === "auto"
            && globalThis.VVRadioStreaming) {
            const preparation = { controller: new AbortController(), promise: null };
            const signal = preparation.controller.signal;
            preparation.promise = (async () => {
                const supported = await globalThis.VVRadioStreaming.supports(
                    item.settings.speakerId, false, { signal });
                if (!supported) return null;
                return item.query || await prepareVoiceQuery(item.text, item.settings, signal);
            })();
            activeStreamingPreparation = preparation;
            try {
                streamingQuery = await preparation.promise;
            } finally {
                if (activeStreamingPreparation === preparation) activeStreamingPreparation = null;
            }
        }
        if (generation !== synthesisGeneration) return;
        if (streamingQuery) {
            const durationSec = estimateQueryDurationSec(streamingQuery, item.settings.speedScale);
            const longAudio = durationSec > globalThis.VVRadioStreaming.bufferSecondsLimit + STREAMING_DURATION_MARGIN_SECONDS;
            if (!longAudio) {
                audioQueue.push({ streaming: true, query: streamingQuery, settings: item.settings,
                    text: item.text, durationSec, splitDepth: item.splitDepth || 0, notice: item.notice });
                activeSynthesis = null;
                processPlayback();
                return;
            }
            item.query = streamingQuery;
            item.durationSec = durationSec;
        }
        if (!await prepareSynthesisWindow(item, generation)) return;
        if (item.queryError) throw item.queryError;
        activeSynthesis = { durationSec: item.durationSec, startedAt: audioClockMs() };
        processPlayback();
        if (generation !== synthesisGeneration) return;
        const cached = repeatWavs.get(item.repeatGroup);
        const reused = cached && cached.query.deref() === item.query ? cached.blob : null;
        if (!item.hasLaterRepeat) repeatWavs.delete(item.repeatGroup);
        const { url: blobUrl, durationSec, blob } = reused
            ? { url: URL.createObjectURL(reused), durationSec: item.durationSec, blob: reused }
            : await trackNormalRequest(generateVoiceBlob(item.text, item.settings, item.query, item.durationSec));
        // 合成中に stopAll() が走った場合、生成済み Blob を破棄して状態を触らない
        if (generation !== synthesisGeneration) {
            URL.revokeObjectURL(blobUrl);
            return;
        }
        const elapsedSec = Math.max(0, audioClockMs() - activeSynthesis.startedAt) / 1000;
        if (!reused && durationSec > 0) synthesisSecondsPerAudioSecond = elapsedSec / durationSec;
        if (item.hasLaterRepeat) rememberRepeatWav(item.repeatGroup, item.query, blob);
        activeSynthesis = null;
        consecutiveSynthesisFailures = 0;
        audioQueue.push({ url: blobUrl, text: item.text, durationSec });
        processPlayback();
    } catch (err) {
        // stale な世代のエラーは通知も状態変更もしない
        if (generation !== synthesisGeneration) return;
        console.error("Offscreen: 合成失敗:", err);
        // エンジンが特定の文だけ拒否した場合（HTTP エラー）は、その文を捨てる前に
        // 半分に割って積み直す（MAX_SYNTHESIS_SPLIT_DEPTH のコメント参照）。
        // 割れるあいだは通知しない: まだ文は失われていない。
        const splitDepth = item.splitDepth || 0;
        // 割った断片が結局どれも読めなかった場合でも、通知は元の1文につき1回に保つ
        // （最大8片ぶんのエラー表示を出さない）。
        const notice = item.notice || { error: null };
        if (isVoicevoxRetryableError(err) && splitDepth < MAX_SYNTHESIS_SPLIT_DEPTH) {
            const parts = splitSynthesisText(item.text);
            if (parts) {
                textQueue.unshift(
                    { text: parts[0], settings: item.settings, forceNormal: item.forceNormal, splitDepth: splitDepth + 1, notice },
                    { text: parts[1], settings: item.settings, forceNormal: item.forceNormal, splitDepth: splitDepth + 1, notice });
                return;
            }
        }
        const unreachable = isVoicevoxUnreachableError(err);
        const alreadyReported = notice.error !== null && !unreachable;
        if (!alreadyReported) {
            consecutiveSynthesisFailures++;
            // ENGINE に届かない場合や連続して失敗する場合は、残りの文を諦める。
            // 既に合成済みの音声は再生を終える。
            if (unreachable) globalThis.VVRadioStreaming?.invalidate?.();
            if (unreachable || consecutiveSynthesisFailures >= MAX_CONSECUTIVE_SYNTHESIS_FAILURES) {
                textQueue = [];
                repeatWavs.clear();
            }
            // HTTP ステータスなど、利用者向けの文言を持つエラーはそのまま伝える。
            const message = safeErrorMessage(err);
            notice.error = err?.userFacing ? message : `合成失敗: ${message}`;
        }
        const terminal = !isPlaying && audioQueue.length === 0 && textQueue.length === 0;
        // 理由の再表示を抑える場合も、キューが空になった時点で SW に要求終了を伝える。
        if (!alreadyReported || terminal) {
            notifyBackground("PLAYBACK_ERROR", { error: notice.error, terminal, alreadyReported });
        }
    } finally {
        // 現在の世代のみが合成フラグの解除と次処理の継続を行える。
        // stale な世代では stopAll() が既に状態をリセット済みのため何もしない。
        if (generation === synthesisGeneration) {
            activeSynthesis = null;
            isSynthesizing = false;
            processSynthesis();
            processPlayback();
        }
    }
}

// 文を割って読み直す価値のある失敗か。エンジンは1要求のアクセント句が49を超えると
// 500 を返すので、5xx のときだけ割り直す意味がある。404/422（話者がこのエンジンに無い等）や
// 応答形式の異常はどう割っても同じ結果で、1文あたり最大15回の無駄な要求になるだけ。
function isVoicevoxRetryableError(err) {
    const status = Number(err?.httpStatus);
    return Number.isFinite(status) && status >= 500 && status < 600;
}

// エンジンに接続できない／応答が無い種類の失敗か（fetch の TypeError・タイムアウト）。
// HTTP ステータス由来の失敗（Query失敗(500) 等）は含めない。
function isVoicevoxUnreachableError(err) {
    const message = String(err?.message || "");
    return (err && err.name === "TypeError")
        || /Failed to fetch|NetworkError|ERR_CONNECTION|応答しません/i.test(message);
}

/**
 * audio_query の結果から音声の長さ（秒）を見積もる。先読み量と再生開始の判断に使い、
 * 話速・休止設定を含める。フレーム丸めの差は再生開始の余裕で吸収する。
 */
function estimateQueryDurationSec(query, speedScale) {
    let seconds = (Number(query.prePhonemeLength) || 0) + (Number(query.postPhonemeLength) || 0);
    const phrases = Array.isArray(query.accent_phrases) ? query.accent_phrases : [];
    for (const phrase of phrases) {
        const moras = Array.isArray(phrase?.moras) ? phrase.moras : [];
        for (const mora of moras) {
            seconds += (Number(mora?.consonant_length) || 0) + (Number(mora?.vowel_length) || 0);
        }
        if (phrase?.pause_mora) {
            const pause = query.pauseLength == null
                ? (Number(phrase.pause_mora.vowel_length) || 0) : Number(query.pauseLength);
            const scale = Number.isFinite(Number(query.pauseLengthScale)) ? Number(query.pauseLengthScale) : 1;
            seconds += pause * scale;
        }
    }
    const speed = Number(speedScale) > 0 ? Number(speedScale) : 1;
    return seconds / speed;
}

/**
 * VOICEVOX が非2xxを返したときのエラー。HTTPステータスを err.httpStatus に残し、
 * 「割って読み直すか」の判断をメッセージの文字列一致に頼らずに行えるようにする。
 * userFacing を立てた文言はそのまま利用者へ表示される。
 */
function voicevoxHttpError(status) {
    const message = status >= 500
        ? `VOICEVOXエンジンがこの文を処理できませんでした（応答コード${status}）`
        : `VOICEVOXエンジンが要求を受け付けませんでした（応答コード${status}）。`
            + "オプション画面で話者を選び直すと直ることがあります";
    const error = new Error(message);
    error.httpStatus = status;
    error.userFacing = true;
    return error;
}

/**
 * VOICEVOX ではない応答（JSONでない・音声合成用クエリの形をしていない）に対するエラー。
 */
function voicevoxUnexpectedResponseError() {
    const error = new Error(
        "VOICEVOXエンジンから予期しない応答が返りました。"
        + "ポート50021を別のアプリが使っていないか確認してください");
    error.userFacing = true;
    return error;
}

// 音素が一致しても、開き括弧まで消すと本文と補足が一語につながる。
// 閉じ括弧の後の助詞は直前の句へ戻し、補足や引用の始まりには読点を残す。
const OFFSCREEN_OPEN_BRACKET = /[「『（(｢〈《【〔［\[｛{]/;
const OFFSCREEN_BRACKET_RE = /[「」『』（）()｢｣〈〉《》【】〔〕［］\[\]｛｝{}]/g;
const OFFSCREEN_PAUSE_MARK = /[、。，．,.!?！？：:；;…\r\n]/;

function bracketFreeCandidate(text) {
    let candidate = "";
    let start = 0;
    let opening = false;
    for (const match of text.matchAll(OFFSCREEN_BRACKET_RE)) {
        const part = text.slice(start, match.index);
        // 隣接・入れ子の括弧はまとめ、空括弧や文頭・句読点の隣には間を足さない。
        if (!start || !/^[ \t　]*$/.test(part)) {
            candidate = appendBracketPart(candidate, part, opening);
        }
        opening = OFFSCREEN_OPEN_BRACKET.test(match[0]);
        start = match.index + 1;
    }
    if (!start) return null;
    return appendBracketPart(candidate, text.slice(start), opening) || null;
}

function appendBracketPart(left, right, opening) {
    if (!opening) return left + right;
    let end = left.length;
    while (end && /[ \t　]/.test(left[end - 1])) end--;
    left = left.slice(0, end);
    right = right.replace(/^[ \t　]+/, "");
    if (!left || !right || OFFSCREEN_PAUSE_MARK.test(left.at(-1)) || OFFSCREEN_PAUSE_MARK.test(right[0])) {
        return left + right;
    }
    return left + "、" + right;
}

/**
 * 読みを比べるための情報を取り出す。
 * - phonemes: 子音＋母音の並び。カナだけの比較では拾えない無声化（「す」の u → U）まで見る。
 * - boundaries: アクセント句の切れ目（先頭からのモーラ数）。語のまとまりが変わったかを見る。
 * 間（pause_mora）と句の長さそのものは含めない。間が減ることが目的だから。
 * @param {object} query
 * @returns {{phonemes: string, boundaries: number[]}}
 */
function queryReadingSignature(query) {
    const phonemes = [];
    const boundaries = [];
    const phrases = Array.isArray(query?.accent_phrases) ? query.accent_phrases : [];
    let count = 0;
    for (const phrase of phrases) {
        const moras = Array.isArray(phrase?.moras) ? phrase.moras : [];
        for (const mora of moras) {
            phonemes.push(String(mora?.consonant || "") + String(mora?.vowel || mora?.text || ""));
            count += 1;
        }
        boundaries.push(count);
    }
    return { phonemes: phonemes.join(" "), boundaries };
}

/**
 * 括弧を外した読みが、元の読みと同じと言えるか。
 * 許すのは「アクセント句がつながること」だけ。これが括弧を外す目的そのもので、
 * 直後の助詞が元の句へ戻る（カレワ、ハイ、ト → カレワ/ハイト）。
 * 逆に**新しい切れ目が生まれた**場合は、語のまとまりが変わっている。
 * 実測: 「ここで」「はきもの」を脱ぐ。→ ハキモノ が ハキ/モノオ に割れる。
 * 音素まで一致していても、これは読みが変わったものとして退ける。
 * @param {object} candidateQuery
 * @param {object} originalQuery
 * @returns {boolean}
 */
function isSameReading(candidateQuery, originalQuery) {
    const candidate = queryReadingSignature(candidateQuery);
    const original = queryReadingSignature(originalQuery);
    if (candidate.phonemes !== original.phonemes) return false;
    const originalBoundaries = new Set(original.boundaries);
    return candidate.boundaries.every((at) => originalBoundaries.has(at));
}

/**
 * 括弧を外しても読みが変わらないなら、外したほうのクエリを使う。
 * 判定できない・取得に失敗したときは元のクエリをそのまま返す（読みを壊さない側に倒す）。
 * @param {string} text
 * @param {number} speaker
 * @param {object} queryJson 元のテキストのクエリ
 * @returns {Promise<object>}
 */
async function preferBracketFreeQuery(text, speaker, queryJson, signal = null) {
    const candidate = bracketFreeCandidate(text);
    if (!candidate) return queryJson;
    let candidateQuery;
    try {
        candidateQuery = await requestAudioQuery(candidate, speaker, signal);
    } catch (error) {
        if (signal?.aborted) throw error;
        return queryJson;
    }
    return isSameReading(candidateQuery, queryJson) ? candidateQuery : queryJson;
}

/**
 * 音声合成用クエリを1件取得する。
 * @param {string} text
 * @param {number} speaker
 * @returns {Promise<object>}
 */
async function parseAudioQueryResponse(queryResponse) {
    let queryJson;
    try {
        queryJson = await readJsonResponseWithLimit(queryResponse);
    } catch (error) {
        if (error?.name === "SyntaxError") throw voicevoxUnexpectedResponseError();
        throw error;
    }
    if (!queryJson || typeof queryJson !== "object" || !Array.isArray(queryJson.accent_phrases)) {
        throw voicevoxUnexpectedResponseError();
    }
    return queryJson;
}

async function requestAudioQuery(text, speaker, signal = null) {
    const queryUrl = `${VOICEVOX_BASE_URL}/audio_query?speaker=${speaker}&text=${encodeURIComponent(text)}`;
    let queryResponse;
    if (signal) {
        if (signal.aborted) throw new Error("音声クエリ取得が中断されました");
        const controller = new AbortController();
        let timedOut = false;
        const abortFromRequest = () => controller.abort();
        signal.addEventListener("abort", abortFromRequest, { once: true });
        const timer = setTimeout(() => { timedOut = true; controller.abort(); }, VOICEVOX_FETCH_TIMEOUT_MS);
        try {
            queryResponse = await fetch(queryUrl, { redirect: "error", credentials: "omit", cache: "no-store", method: "POST", signal: controller.signal });
            if (!queryResponse.ok) throw voicevoxHttpError(queryResponse.status);
            return await parseAudioQueryResponse(queryResponse);
        } catch (error) {
            if (signal.aborted) throw error;
            if (timedOut && error?.name === "AbortError") {
                throw new Error(`VOICEVOXエンジンが応答しません（${Math.round(VOICEVOX_FETCH_TIMEOUT_MS / 1000)}秒）`);
            }
            throw error;
        } finally {
            clearTimeout(timer);
            signal.removeEventListener("abort", abortFromRequest);
            controller.abort();
        }
    }
    queryResponse = await fetchWithTimeout(queryUrl, { method: "POST" }, VOICEVOX_FETCH_TIMEOUT_MS);
    if (!queryResponse.ok) throw voicevoxHttpError(queryResponse.status);

    return parseAudioQueryResponse(queryResponse);
}

/**
 * 読みが変わらない場合だけ閉じ括弧の間を除き、先読み・合成で共有するクエリを用意する。
 * 制限時間つきの fetch（fetchWithTimeout）は constants.js で定義している。
 * @returns {Promise<object>}
 */
async function prepareVoiceQuery(text, settings, signal = null) {
    const { speakerId, speedScale, pitchScale, intonationScale, volumeScale, pauseLengthScale } = settings;
    // speaker はURLに載るため数値に正規化する（不正値が紛れてもURLを壊さない）
    const speaker = Number(speakerId);

    const generation = synthesisGeneration;
    let queryJson = await requestAudioQuery(text, speaker, signal);
    if (generation !== synthesisGeneration) return queryJson;
    queryJson = await preferBracketFreeQuery(text, speaker, queryJson, signal);

    queryJson.prePhonemeLength = 0.1 * speedScale;
    queryJson.postPhonemeLength = 0.1 * speedScale;
    queryJson.speedScale = speedScale;
    queryJson.pitchScale = pitchScale;
    queryJson.intonationScale = intonationScale;
    queryJson.volumeScale = volumeScale;
    queryJson.pauseLengthScale = pauseLengthScale;
    return queryJson;
}

/**
 * 検証済みのクエリを合成する。先読み済みなら同じクエリを再取得しない。
 * @returns {Promise<{url: string, durationSec: number, blob: Blob}>}
 */
async function generateVoiceBlob(text, settings, preparedQuery = null, preparedDurationSec = null) {
    const queryJson = preparedQuery || await prepareVoiceQuery(text, settings);
    const speaker = Number(settings.speakerId);

    const synthUrl = `${VOICEVOX_BASE_URL}/synthesis?speaker=${speaker}`;
    const synthResponse = await fetchWithTimeout(synthUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(queryJson)
    }, VOICEVOX_SYNTHESIS_TIMEOUT_MS);
    if (!synthResponse.ok) throw voicevoxHttpError(synthResponse.status);

    const audioBlob = await readBlobResponseWithLimit(synthResponse);
    return {
        url: URL.createObjectURL(audioBlob),
        blob: audioBlob,
        durationSec: preparedDurationSec ?? estimateQueryDurationSec(queryJson, settings.speedScale)
    };
}

/**
 * 再生待ちキューを処理する
 */
let playbackPaused = false;
let playAttempt = 0;

async function togglePlaybackPause() {
    if (currentStreamingPlayer) {
        return currentStreamingPlayer.togglePause();
    }
    const audio = currentAudio;
    if (!audio || audio.ended) throw new Error("再生中ではありません");
    if (playbackPaused) {
        await audio.play();
        if (audio !== currentAudio) throw new Error("再生対象が変わりました");
        playbackPaused = false;
    } else {
        // pause() が未完了の play() を AbortError にしても、音声とキューを破棄しない。
        playAttempt++;
        audio.pause();
        playbackPaused = true;
    }
    return playbackPaused;
}

async function processPlayback(continuePlayback = false) {
    if (isPlaying || audioQueue.length === 0) return;
    if (audioQueue[0].streaming) {
        clearPlaybackBufferTimer();
        const item = audioQueue.shift();
        const generation = playbackGeneration;
        isPlaying = true;
        const player = globalThis.VVRadioStreaming.createPlayer(
            item.query, Number(item.settings.speakerId), () => {
                if (generation === playbackGeneration) notifyBackground("PLAYBACK_STARTED");
            });
        currentStreamingPlayer = player;
        let completed = false;
        try {
            await player.run();
            completed = true; // readerの終了だけではなく最後のAudioBufferの再生完了まで待つ
        } catch (error) {
            if (generation !== playbackGeneration) return;
            const canFallback = player.canFallback === true;
            if (!canFallback || !player.exceedsBufferLimit) {
                globalThis.VVRadioStreaming.suppress(item.settings.speakerId);
            }
            if (canFallback) {
                // 未予約、または開始前の予約取消し・Context解放が完了した場合のみ再試行。
                textQueue.unshift({ text: item.text, settings: item.settings,
                    forceNormal: true, query: item.query, durationSec: item.durationSec,
                    splitDepth: item.splitDepth, notice: item.notice });
            } else {
                // 再生済み音声を先頭から二重に再生しない。途中復旧は安全性未検証。
                textQueue = [];
                repeatWavs.clear();
                for (const ready of audioQueue) if (ready.url) URL.revokeObjectURL(ready.url);
                audioQueue = [];
                console.error("Offscreen: ストリーミング再生失敗:", error);
                notifyBackground("PLAYBACK_ERROR",
                    { error: "ストリーミング再生を中断しました: " + safeErrorMessage(error), terminal: true });
            }
        } finally {
            // stop()失敗はrun()側のcatchで利用者へ通知済み。finallyから二次例外を
            // 発生させると再生キューの終了処理を妨げるため、ここでは再送しない。
            await player.stop().catch(() => {});
            if (generation === playbackGeneration) {
                currentStreamingPlayer = null;
                isPlaying = false;
                if (completed && textQueue.length === 0 && audioQueue.length === 0
                    && !isSynthesizing) notifyBackground("PLAYBACK_ENDED");
                // テストモックや旧拡張との境界で状態APIが存在しない場合は通常経路を維持。
                // 実プレイヤーの終了失敗時はfailedとなり、後続の音声を開始しない。
                if ((globalThis.VVRadioStreaming.cleanupStatus?.() || "ready") === "ready") {
                    processSynthesis();
                    processPlayback(true);
                }
            }
        }
        return;
    }

    clearPlaybackBufferTimer();
    processSynthesis();
    const atBufferLimit = audioQueue.length >= MAX_READY_AUDIO_QUEUE
        || readyAudioSeconds() >= MAX_READY_AUDIO_SECONDS;
    if (!continuePlayback && !atBufferLimit && activeSynthesis?.durationSec === null) return;
    // 未準備の次クエリがある間は負荷を判定できない。準備完了・失敗時に再評価される。
    if (!continuePlayback && !atBufferLimit && !activeSynthesis && textQueue[0]
        && !textQueue[0].query && !textQueue[0].queryError) return;
    const waitSeconds = requiredPlaybackBufferSeconds() - readyAudioSeconds();
    if (!continuePlayback && !atBufferLimit && waitSeconds > 0.001) {
        const generation = playbackGeneration;
        // 合成完了時にも再評価する。長い合成の途中でも残り時間がバッファ内に収まれば
        // 開始でき、全文合成の完了まで待たせない。
        playbackBufferTimer = setTimeout(() => {
            playbackBufferTimer = null;
            if (generation === playbackGeneration) processPlayback();
        }, Math.max(1, waitSeconds * 1000));
        return;
    }

    isPlaying = true;
    notifyBackground("PLAYBACK_STARTED");
    const generation = playbackGeneration;

    const current = audioQueue.shift();
    // 完成済みキューに空きができたので、再生と並行して次の1件だけを合成する。
    // processSynthesis 側の上限判定により、それより先の文はテキストのまま待機する。
    processSynthesis();
    const audio = new Audio(current.url);
    playbackPaused = false;
    currentAudio = audio;
    currentAudioUrl = current.url;

    let isCleanedUp = false;

    const cleanup = (completedNormally) => {
        if (isCleanedUp) return;
        isCleanedUp = true;

        audio.onended = null;
        audio.onerror = null;
        URL.revokeObjectURL(current.url);
        if (currentAudioUrl === current.url) currentAudioUrl = null;
        audio.removeAttribute('src');
        audio.load();

        if (currentAudio === audio) currentAudio = null;
        isPlaying = false;

        if (completedNormally && audioQueue.length === 0 && textQueue.length === 0 && !isSynthesizing) {
            notifyBackground("PLAYBACK_ENDED");
        }

        // 既に完成している音声はそのまま続ける。予測の更新を理由に途中へ間を挿入しない。
        // 実際にバッファが空になった場合だけ、再開時に必要量を再び確保する。
        processPlayback(completedNormally && audioQueue.length > 0);
    };

    const reportPlaybackError = (message, error) => {
        if (generation !== playbackGeneration || isCleanedUp) return;
        try {
            console.error("Offscreen: Audioエラー:", error);
            notifyBackground("PLAYBACK_ERROR", { error: message,
                terminal: !isSynthesizing && audioQueue.length === 0 && textQueue.length === 0 });
        } finally {
            cleanup(false);
        }
    };

    audio.onended = () => cleanup(true);
    audio.onerror = (e) => {
        const errorInfo = audio.error
            ? `Code: ${audio.error.code}, Message: ${safeErrorMessage(audio.error)}`
            : "Details unavailable";
        reportPlaybackError(errorInfo, e);
    };

    const attempt = ++playAttempt;
    try {
        await audio.play();
    } catch (err) {
        if (attempt !== playAttempt) return;
        reportPlaybackError(safeErrorMessage(err), err);
    }
}

async function stopAll() {
    playbackPaused = false;
    playAttempt++;
    // 停止結果は STOP_AUDIO の応答だけで返す。SW が対象要求へ結果を通知する。
    playbackRequestId = undefined;
    // in-flight の合成を無効化（完了しても破棄させる）
    synthesisGeneration++;
    clearPlaybackBufferTimer();
    activeSynthesis = null;
    synthesisSecondsPerAudioSecond = 0.7;
    // 連続失敗の数え上げは1回の読み上げの中だけで意味を持つ。エンジンを起動し直して
    // やり直したときに、前回の失敗数のせいで1文目で打ち切られないようにする。
    consecutiveSynthesisFailures = 0;
    // in-flight の再生開始処理を無効化（停止後の AbortError 等を通知しない）
    playbackGeneration++;
    const stoppingPlayer = currentStreamingPlayer;
    const playerCleanup = stoppingPlayer ? stoppingPlayer.stop() : Promise.resolve();
    const stoppingPreparation = activeStreamingPreparation;
    let preparationAbortError = null;
    if (stoppingPreparation) {
        try {
            stoppingPreparation.controller.abort();
        } catch (error) {
            preparationAbortError = error;
        }
    }
    const preparationCleanup = waitForStreamingPreparation(stoppingPreparation).then(() => {
        if (preparationAbortError) {
            throw globalThis.VVRadioStreaming?.lockCleanup?.(preparationAbortError)
                || preparationAbortError;
        }
    });
    currentStreamingPlayer = null;

    if (currentAudio) {
        currentAudio.onended = null;
        currentAudio.onerror = null;
        currentAudio.pause();
        currentAudio.removeAttribute('src');
        currentAudio.load();
        currentAudio = null;
    }
    if (currentAudioUrl) {
        URL.revokeObjectURL(currentAudioUrl);
        currentAudioUrl = null;
    }

    textQueue = [];
    repeatWavs.clear();
    audioQueue.forEach(item => { if (item.url) URL.revokeObjectURL(item.url); });
    audioQueue = [];

    isSynthesizing = false;
    isPlaying = false;

    // 先行stop()がまだ完了していれば、それも含めて待つ。
    // これにより背景側の STOP_AUDIO → ENQUEUE_TEXTS は後始末完了順になる。
    return Promise.allSettled([playerCleanup, preparationCleanup])
        .then(results => {
            const failed = results.find(result => result.status === "rejected");
            if (failed) throw failed.reason;
        })
        .then(() => globalThis.VVRadioStreaming?.waitForCleanup?.());
}

function notifyBackground(type, payload = {}) {
    // background 側は応答を返さない通知なので、応答チャネルが閉じたことによる
    // 拒否は無視する（放置すると未処理の Promise 拒否でコンソールが埋まる）。
    const message = { type, target: 'background', ...payload };
    if (type.startsWith("PLAYBACK_")) message.requestId = playbackRequestId;
    if (type === "PLAYBACK_ENDED" || payload.terminal === true) {
        playbackRequestId = undefined;
        repeatWavs.clear();
    }
    chrome.runtime.sendMessage(message).catch(() => {});
}
