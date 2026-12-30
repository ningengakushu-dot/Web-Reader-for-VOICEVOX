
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

