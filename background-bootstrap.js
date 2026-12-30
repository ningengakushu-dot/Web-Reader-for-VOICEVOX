let readerRevision = 0;

async function isReaderEnabled() {
    const revision = readerRevision;
    try {
        // 旧候補版で明示的に停止した利用者の選択は、新しい設定を変更するまで維持する。
        const data = await chrome.storage.local.get(["readerEnabled", "readerConsentVersion"]);
        return revision === readerRevision && (data.readerEnabled ?? (data.readerConsentVersion !== 0));
    } catch {
        return false;
    }
}

async function ensureReaderEnabled() {
    if (await isReaderEnabled()) return true;
    await chrome.runtime.openOptionsPage();
    return false;
}

// 画像の照合から削除までに別の画像が割り込まないよう、読み書きは SW に集約する。
let captureQueue = Promise.resolve();
function withCapture(operation) {
    const next = captureQueue.then(operation);
    captureQueue = next.catch(() => {});
    return next;
}

function takeCapture(captureId) {
    return withCapture(async () => {
        const data = (await chrome.storage.session.get(CAPTURE_STORAGE_KEY))[CAPTURE_STORAGE_KEY];
        if (!data || data.captureId !== captureId) return null;
        await chrome.storage.session.remove(CAPTURE_STORAGE_KEY);
        const age = Date.now() - data.createdAt;
        return age >= 0 && age <= 300000 ? data.dataUrl : null;
    });
}

async function setReaderEnabled(allowed) {
    await chrome.storage.local.set({ readerEnabled: allowed });
    readerRevision++;
    if (allowed) return;
    for (const start of pendingVoiceStarts.values()) {
        start.cancelled = true;
        refreshReadingBadge(start.tabId);
        notifyVoiceRequest(start, "PLAYBACK_STOPPED");
    }
    await Promise.all([
        invalidatePendingOcr(),
        withCapture(() => chrome.storage.session.remove(CAPTURE_STORAGE_KEY)),
        enqueueVoiceOperation(async () => {
            const owner = await getPlaybackOwner();
            if ((await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] })).length) {
                await chrome.offscreen.closeDocument();
            }
            await setPlaybackOwner(null);
            pendingVoiceStarts.clear();
            notifyVoiceRequest(owner, "PLAYBACK_STOPPED");
        })
    ]);
}

// 画面OCR読み上げのコンテキストメニューID
const OCR_MENU_ID = "capture-ocr-read";

// タブへ動的注入するコンテンツスクリプト。manifest の content_scripts と同じ並びにする
// （dom-text.js が先。content.js が globalThis.VVRadioDomText を参照するため）。
const CONTENT_SCRIPT_FILES = ["content-guard.js", "dom-text.js", "content.js"];

/**
 * 指定した対象へコンテンツスクリプトを注入する。
 * content.js は IIFE ガードを持つため、既に動いているタブへの再注入も安全。
 * @param {chrome.scripting.InjectionTarget} target
 */
function injectContentScripts(target) {
    return chrome.scripting.executeScript({ target, files: CONTENT_SCRIPT_FILES });
}

// 更新前から開かれているタブは古い content script を保持するため、更新完了時に
// 現在の一式を再注入する。注入不可ページは個別に失敗させ、他のタブは継続する。
function reinjectContentScriptsAfterUpdate() {
    chrome.tabs.query({}).then((tabs) => Promise.allSettled(
        tabs.filter((tab) => Number.isInteger(tab.id)).map((tab) =>
            injectContentScripts({ tabId: tab.id, allFrames: true })
        )
    )).catch(() => {});
}

/**
 * 非同期処理の結果を sendResponse へ返す定型。
 * 失敗時の応答の形（{success:false, error}）を1か所に揃え、
 * 例外が握り潰されて「応答が返らないまま固まる」のを防ぐ。
 * @param {Promise<any>} promise
 * @param {(response: object) => void} sendResponse
 * @param {(value: any) => object} [toResponse] 成功時の応答を作る（既定は {success:true}）
 */
function respondWith(promise, sendResponse, toResponse) {
    promise
        .then((value) => sendResponse(toResponse ? toResponse(value) : { success: true }))
        .catch((err) => sendResponse({ success: false, error: err.message }));
}

/**
 * タブへ通知を送る。target:"tab" はタブ宛て転送の目印
 * （capture.html はこれが無いと offscreen のブロードキャストと区別できず二重処理になる）。
 * @param {number|null|undefined} tabId
 * @param {object} message
 * @param {string} [context] 指定すると失敗を警告ログに出す
 */
function notifyTab(tabId, message, context) {
    if (tabId == null) return;
    const sending = chrome.tabs.sendMessage(tabId, { ...message, target: "tab" });
    sending.catch(context ? warn(context) : () => {});
}

// 拡張機能のインストール／更新時にコンテキストメニューを作成する。
// onInstalled は更新時にも発火し、既存メニューが残っていることがある。
// 同一 id の create は "Cannot create item with duplicate id" で失敗するため、
// 必ず removeAll してから作り直す（更新後にメニューが消える不具合の原因）。
chrome.runtime.onInstalled.addListener((details) => {
    // 廃止したルビ優先読み設定を既存ユーザーのローカルストレージから削除する。
    chrome.storage.local.remove("ocrRemoveRuby", () => { void chrome.runtime.lastError; });
    if (details?.reason === "update") {
        chrome.storage.local.remove("update_notice_pending", () => { void chrome.runtime.lastError; });
        reinjectContentScriptsAfterUpdate();
    }

    chrome.contextMenus.removeAll(() => {
        // コールバック内で lastError を読まないと未処理エラーになる
        void chrome.runtime.lastError;
        chrome.contextMenus.create({
            id: "read-selected-text",
            title: "選択したテキストをWeb Reader for VOICEVOXで読み上げ",
            contexts: ["selection"]
        }, () => {
            if (chrome.runtime.lastError) {
                console.warn("Background: コンテキストメニュー作成失敗:", chrome.runtime.lastError.message);
            }
        });
        // 選択できない文字（画像・PDF・Canvas等）向けのOCR読み上げ入口。
        // PDFビューア等では表示されない場合があるため、ショートカットとツールバー
        // アイコンのクリックからも同じ機能を起動できるようにしている。
        chrome.contextMenus.create({
            id: OCR_MENU_ID,
            title: "画面をキャプチャしてOCR読み上げ（画像・PDF向け）",
            contexts: ["page", "image", "video", "frame"]
        }, () => {
            if (chrome.runtime.lastError) {
                console.warn("Background: OCRメニュー作成失敗:", chrome.runtime.lastError.message);
            }
        });
    });
});

// コンテキストメニューがクリックされた時の処理
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (!await ensureReaderEnabled()) return;
    if (info.menuItemId === "read-selected-text" && info.selectionText && tab?.id) {
        const options = { frameId: Number.isInteger(info.frameId) ? info.frameId : 0 };
        sendMessageWithInjection(
            tab.id,
            { type: "READ_SELECTED_TEXT", text: info.selectionText },
            "コンテキストメニューからのメッセージ送信失敗",
            options
        );
    }
    if (info.menuItemId === OCR_MENU_ID && tab?.id != null) {
        startCaptureOcr(tab);
    }
});

// --- 画面キャプチャOCR読み上げ ---

// storage.session の既定クォータ（10MB）に収めるための dataURL 長の上限目安。
// PNG がこれを超える高解像度画面では JPEG への再エンコード（必要なら縮小）を行う。
const CAPTURE_MAX_DATAURL_LENGTH = 8 * 1024 * 1024;

// ツールバーアイコンのクリックでもOCR読み上げを起動する（PDFビューア等、
// コンテキストメニューやショートカットが使えない場合の確実な入口）。
chrome.action.onClicked.addListener((tab) => {
    startCaptureOcr(tab);
});

function captureTargetChangedError() {
    const error = new Error("タブやページが切り替わったため撮影を中止しました。元のページでもう一度実行してください。");
    error.code = "CAPTURE_TARGET_CHANGED";
    return error;
}

// captureVisibleTab は tab.id ではなく、指定ウィンドウの表示中タブを撮る。
// 前後の照合だけでは「別タブへ移って戻る」「同じURLを再読み込みする」を見逃すため、
// 画像をOCR／表示画面へ渡すまで変更イベントも監視し、一度でも変われば破棄する。
function createCaptureTargetGuard(tab, documentId) {
    const { id, windowId, url } = tab;
    const revision = readerRevision;
    let changed = false;
    const onActivated = info => {
        if (info.windowId === windowId && info.tabId !== id) changed = true;
    };
    const onUpdated = (tabId, info) => {
        if (tabId === id && (info.status === "loading" || info.url !== undefined)) changed = true;
    };
    const onUnavailable = tabId => { if (tabId === id) changed = true; };
    const listeners = [
        [chrome.tabs.onActivated, onActivated], [chrome.tabs.onUpdated, onUpdated],
        [chrome.tabs.onRemoved, onUnavailable], [chrome.tabs.onDetached, onUnavailable]
    ];
    for (const [event, listener] of listeners) event.addListener(listener);

    async function check() {
        if (changed || revision !== readerRevision || !Number.isInteger(id)
            || !Number.isInteger(windowId) || !/^(https?|file):/i.test(url || "")) {
            throw captureTargetChangedError();
        }
        try {
            const active = await chrome.tabs.query({ active: true, windowId });
            const current = active[0];
            if (active.length !== 1 || current.id !== id || current.windowId !== windowId
                || current.url !== url || current.status === "loading" || current.pendingUrl) {
                throw captureTargetChangedError();
            }
            // URLが同じでも、古いContent Scriptから遅れて届いた要求は受け付けない。
            // documentIds はブラウザが付けた sender.documentId だけを使用する。
            if (documentId) {
                const frames = await chrome.scripting.executeScript({
                    target: { tabId: id, documentIds: [documentId] }, func: () => true
                });
                if (frames.length !== 1 || frames[0].documentId !== documentId || frames[0].frameId !== 0) {
                    throw captureTargetChangedError();
                }
            }
        } catch (error) {
            changed = true;
            throw captureTargetChangedError();
        }
        if (changed || revision !== readerRevision) throw captureTargetChangedError();
    }

    return {
        check,
        async capture() {
            await check();
            const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
            await check();
            return dataUrl;
        },
        dispose() {
            for (const [event, listener] of listeners) event.removeListener(listener);
        }
    };
}

function reportCaptureFailure(tab, error) {
    if (error.code === "CAPTURE_TARGET_CHANGED") {
        flashActionBadge(tab.id, "ERR", error.message);
        return;
    }
    console.warn("Background: 画面キャプチャに失敗:", error.message);
    const isFileUrl = /^file:/i.test(String(tab.url ?? ""));
    flashActionBadge(tab.id, "ERR", isFileUrl
        ? "ローカルファイルをキャプチャできません。拡張機能の詳細で「ファイルの URL へのアクセスを許可する」を ON にしてください"
        : "このページは画面をキャプチャできません（Chromeの設定画面・ウェブストア等）");
}

// OCR読み上げを開始する。
// 通常のWebページ: 閲覧中のページの上にオーバーレイを出してその場で範囲選択させる
// （ページの表示・サイズを一切変えないため。選択後は CAPTURE_OCR_REGION が届く）。
// content script を注入できない通常ページ（PDFビューア等）:
// 従来どおり capture.html タブでの範囲選択にフォールバックする。
async function startCaptureOcr(tab) {
    if (!tab || tab.id == null || !await ensureReaderEnabled()) return;
    const guard = createCaptureTargetGuard(tab);
    try {
        await guard.check();
        void invalidatePendingOcr(tab.id);
        try {
            // 注入不可ページだけをタブ方式へ切り替える。後続の通信失敗では
            // フォールバックしない（オーバーレイと別タブの二重表示を防ぐ）。
            await injectContentScripts({ tabId: tab.id });
        } catch (err) {
            await guard.check();
            await startCaptureOcrInTab(tab, guard);
            return;
        }
        await guard.check();
        try {
            const response = await chrome.tabs.sendMessage(tab.id, { type: "START_OCR_SELECTION" }, { frameId: 0 });
            if (response?.selecting === false) return;
        } catch (err) {
            console.warn("Background: OCR範囲選択の開始通知に失敗:", err.message);
        }
        // 失敗しても本来の経路で改めて生成されるため、先読みは待たない。
        prewarmOcr();
    } catch (err) {
        reportCaptureFailure(tab, err);
    } finally {
        guard.dispose();
    }
}

// フォールバック: タブをキャプチャし、範囲選択・OCR用の capture.html を開く。
// 画像データは storage.session 経由で受け渡す（Service Worker の休止に耐えるため）。
// 固定キーへの上書き保存なので並行実行しても last-write-wins となり、
// 追い越された側のタブは captureId の不一致で明示的なエラーを表示できる。
async function startCaptureOcrInTab(tab, existingGuard) {
    if (!await isReaderEnabled()) return;
    const guard = existingGuard || createCaptureTargetGuard(tab);
    const revision = readerRevision;
    let captureStored = false;
    let captureId;
    try {
        let dataUrl = await guard.capture();
        if (dataUrl.length > CAPTURE_MAX_DATAURL_LENGTH) {
            // captureVisibleTab は毎秒の呼び出し回数制限があるため再キャプチャはせず、
            // 取得済みのPNGをJPEGへ再エンコードしてクォータに収める
            dataUrl = await reencodeCaptureAsJpeg(dataUrl);
        }

        await guard.check();
        captureId = typeof crypto?.randomUUID === "function"
            ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        await withCapture(async () => {
            if (revision !== readerRevision || !await isReaderEnabled()) throw captureTargetChangedError();
            await chrome.storage.session.set({
                [CAPTURE_STORAGE_KEY]: { captureId, dataUrl, createdAt: Date.now() }
            });
        });
        captureStored = true;

        await guard.check();
        await chrome.tabs.create({
            windowId: tab.windowId,
            url: chrome.runtime.getURL(`capture.html?cid=${captureId}`),
            index: tab.index + 1
        });
    } catch (err) {
        if (captureStored) {
            try {
                await takeCapture(captureId);
            } catch (error) { /* best effort */ }
        }
        reportCaptureFailure(tab, err);
    } finally {
        if (!existingGuard) guard.dispose();
    }
}

// 再生先は全タブで一つ。SW 休止後も照合できるよう処理中の識別子だけを保持する。
const REGION_KEY = "pendingRegionOcr";
let ocrRequestSeq = Date.now() * 1000;
let activeRegion;
let regionQueue = Promise.resolve();
// storage.session の応答を待つ間も停止と選び直しを取りこぼさない。
const completingRegions = new Set();
function cancelCompletions(tabId, documentId) {
    for (const token of completingRegions) {
        if ((tabId == null || token.tabId === tabId)
            && (!documentId || !token.documentId || token.documentId === documentId)) token.cancelled = true;
    }
}

function withRegion(operation) {
    const next = regionQueue.then(async () => {
        if (activeRegion === undefined) {
            activeRegion = (await chrome.storage.session.get(REGION_KEY))[REGION_KEY] ?? null;
        }
        return operation(activeRegion);
    });
    regionQueue = next.catch(() => {});
    return next;
}

function finishRegion(region) {
    notifyTab(region.tabId, { type: "OCR_STATUS", status: "done" });
}

function beginRegion(tabId, documentId) {
    cancelCompletions();
    cancelPreparingRegions();
    return withRegion(async previous => {
        if (!await ensureReaderEnabled()) throw new Error("設定で読み上げがオフになっています。");
        if (previous && previous.tabId !== tabId) finishRegion(previous);
        const region = { tabId, documentId, requestId: ++ocrRequestSeq };
        activeRegion = null;
        if (previous) refreshReadingBadge(previous.tabId);
        await chrome.storage.session.set({ [REGION_KEY]: region });
        activeRegion = region;
        refreshReadingBadge(tabId);
        return region;
    });
}

function invalidatePendingOcr(tabId, documentId) {
    cancelCompletions(tabId, documentId);
    return withRegion(async region => {
        if (!region || (tabId != null && region.tabId !== tabId)
            || (documentId && region.documentId !== documentId)) return;
        activeRegion = null;
        refreshReadingBadge(region.tabId);
        finishRegion(region);
        await chrome.storage.session.remove(REGION_KEY);
    });
}

function getLatestOcrRequest(tabId) {
    return withRegion(region => region?.tabId === tabId ? region.requestId : null);
}

// 同じ完了を二度受理しない。音声処理の完了を待つと停止が遅れるため、登録までを直列化する。
function completeRegion(request, documentId) {
    const token = { tabId: request.tabId, documentId };
    completingRegions.add(token);
    return withRegion(async region => {
        if (!region || region.tabId !== request.tabId || region.requestId !== request.requestId) return;
        if (documentId && region.documentId !== documentId) return;
        token.accepted = true;
        token.documentId = region.documentId;
        activeRegion = null;
        await chrome.storage.session.remove(REGION_KEY);
        if (region.documentId && !token.cancelled) {
            // 同じ URL の再読込でも、旧文書の認識結果は再生しない。
            const frames = await chrome.scripting.executeScript({
                target: { tabId: region.tabId, documentIds: [region.documentId] }, func: () => true
            }).catch(() => []);
            if (frames?.[0]?.documentId !== region.documentId || frames[0].frameId !== 0) return;
        }
        if (token.cancelled) {
            finishRegion(region);
            return;
        }
        if (request.error || !request.text) {
            notifyTab(region.tabId, { type: "OCR_STATUS", status: "error",
                message: request.error || "文字を認識できませんでした。" });
            return;
        }
        finishRegion(region);
        return { playback: queueVoiceStart(request.text, region.tabId, region.documentId, true) };
    }).finally(() => {
        completingRegions.delete(token);
        if (token.accepted) refreshReadingBadge(token.tabId);
    });
}

// OCR_COMPLETE はメッセージ応答チャネルを保持せず、要求IDだけを往復させる。
async function captureAndRecognizeRegion(request, tab, documentId) {
    const guard = createCaptureTargetGuard(tab, documentId);
    let region;
    const isCurrent = () => region && activeRegion === region;
    try {
        region = request.regionId == null ? await beginRegion(tab.id, documentId)
            : await withRegion(current => current?.tabId === tab.id && current.documentId === documentId
                && current.requestId === request.regionId ? current : null);
        if (request.regionId != null && !await isReaderEnabled()) return false;
        if (!isCurrent()) return false;
        const { requestId } = region;
        let dataUrl = await guard.capture();
        if (dataUrl.length > CAPTURE_MAX_DATAURL_LENGTH) {
            dataUrl = await reencodeCaptureAsJpeg(dataUrl);
        }
        if (dataUrl.length > CAPTURE_MAX_DATAURL_LENGTH) {
            throw new Error("キャプチャ画像が大きすぎます。表示倍率を下げて再度お試しください。");
        }
        if (!isCurrent()) return false;
        await setupOffscreen();
        await guard.check();
        if (!isCurrent()) return false;
        await sendToOffscreen({
            type: "OCR_RECOGNIZE",
            dataUrl,
            rect: request.rect,
            ...(request.mixed && { mixed: request.mixed }),
            viewportWidth: request.viewportWidth,
            tabId: tab.id,
            requestId
        });
        return isCurrent();
    } catch (error) {
        if (isCurrent()) await invalidatePendingOcr(tab.id, documentId);
        else if (region && error.code !== "CAPTURE_TARGET_CHANGED") return false;
        throw error;
    } finally {
        guard.dispose();
    }
}

// PNGのdataURLをJPEG（品質92%）へ再エンコードする。
// それでも上限を超える超高解像度画面では、収まる見込みの倍率まで縮小して再試行する。
async function reencodeCaptureAsJpeg(pngDataUrl) {
    const blob = await (await fetch(pngDataUrl)).blob();
    const bitmap = await createImageBitmap(blob);
    try {
        let scale = 1;
        let dataUrl = "";
        for (let attempt = 0; attempt < 4; attempt++) {
            dataUrl = await drawToJpegDataUrl(bitmap, scale);
            if (dataUrl.length <= CAPTURE_MAX_DATAURL_LENGTH) return dataUrl;
            scale *= Math.sqrt(CAPTURE_MAX_DATAURL_LENGTH / dataUrl.length) * 0.85;
        }
        throw new Error("キャプチャ画像を安全なサイズまで縮小できませんでした。");
    } finally {
        bitmap.close();
    }
}

async function drawToJpegDataUrl(bitmap, scale) {
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext("2d").drawImage(bitmap, 0, 0, width, height);
    const jpegBlob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 });
    return blobToDataUrl(jpegBlob);
}

// Service Worker には FileReader が無いため、手動で dataURL 化する
async function blobToDataUrl(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    const CHUNK_SIZE = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
        binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE));
    }
    return `data:${blob.type};base64,${btoa(binary)}`;
}

// ツールバーアイコンのバッジを一時表示する（キャプチャ不可ページ等のエラー通知）。
// 短時間に連続失敗しても前回のクリアタイマーが表示中のバッジを早消ししないようにする。
// タブごとに表示するため、タイマーもタブごとに持つ（共有すると先に失敗したタブの
// 解除が取り消され、そのタブに ERR が残り続ける）。
const badgeClearTimers = new Map();
// manifest.json の action.default_title と同一。エラー通知後に戻すため保持する。
const ACTION_DEFAULT_TITLE = "画面をキャプチャしてOCR読み上げ（画像・PDF向け）";
const READING_BADGES = {
    preparing: { text: "•", color: "#808080", title: "読み上げ準備中" },
    playing: { text: "▶", color: "#808080", title: "読み上げ中" },
    paused: { text: "Ⅱ", color: "#808080", title: "一時停止中" },
    failed: { text: "ERR", color: "#bc1745", title: "読み上げの停止に失敗しました" }
};

// ページ内アイコンの有無に依存せず、古い音声の終了より新しい準備を優先する。
function refreshReadingBadge(tabId) {
    if (!Number.isInteger(tabId) || !chrome.action.setBadgeText) return;
    const pending = pendingVoiceStarts.get(tabId);
    const preparing = activeRegion?.tabId === tabId || (pending && !pending.cancelled);
    if (!preparing && playbackOwner === undefined) {
        void getPlaybackOwner().then(() => refreshReadingBadge(tabId));
        return;
    }
    const owner = playbackOwner?.tabId === tabId ? playbackOwner : null;
    let badge;
    if (preparing) badge = READING_BADGES.preparing;
    else if (owner?.stopFailed) badge = READING_BADGES.failed;
    else if (owner) badge = READING_BADGES[owner.phase ?? "preparing"];

    // タブの終了と競合しても音声操作には影響させない。
    const ignoreClosedTab = operation => Promise.resolve(operation).catch(() => {});
    if (badgeClearTimers.has(tabId)) {
        if (!badge) return;
        clearTimeout(badgeClearTimers.get(tabId));
        badgeClearTimers.delete(tabId);
    }
    if (badge) {
        ignoreClosedTab(chrome.action.setBadgeBackgroundColor({ tabId, color: badge.color }));
        if (chrome.action.setBadgeTextColor) {
            ignoreClosedTab(chrome.action.setBadgeTextColor({ tabId, color: "#ffffff" }));
        }
    }
    ignoreClosedTab(chrome.action.setBadgeText({ tabId, text: badge?.text ?? "" }));
    ignoreClosedTab(chrome.action.setTitle({ tabId,
        title: badge ? badge.title + "\n" + ACTION_DEFAULT_TITLE : ACTION_DEFAULT_TITLE }));
}

// ページ内にUIを出せない画面（chrome:// 等）での唯一の通知手段。
// バッジは3文字程度しか出せないため、理由は必ずツールチップにも入れる。
// 失敗したタブに限定して表示する（全タブのアイコンに ERR が出ないように）。
// タブが3秒以内に閉じられると解除側の呼び出しが失敗するが、タブ限定の表示は
// タブと一緒に消えるので無視してよい。
function flashActionBadge(tabId, text, title) {
    const target = Number.isInteger(tabId) ? { tabId } : {};
    const swallow = (promise) => Promise.resolve(promise).catch(() => {});
    swallow(chrome.action.setBadgeBackgroundColor({ ...target, color: "#e01e5a" }));
    swallow(chrome.action.setBadgeText({ ...target, text }));
    if (title) swallow(chrome.action.setTitle({ ...target, title: `${ACTION_DEFAULT_TITLE}\n${title}` }));
    const timerKey = Number.isInteger(tabId) ? tabId : "global";
    if (badgeClearTimers.has(timerKey)) clearTimeout(badgeClearTimers.get(timerKey));
    badgeClearTimers.set(timerKey, setTimeout(() => {
        badgeClearTimers.delete(timerKey);
        if (Number.isInteger(tabId)) return refreshReadingBadge(tabId);
        swallow(chrome.action.setBadgeText({ ...target, text: "" }));
        swallow(chrome.action.setTitle({ ...target, title: ACTION_DEFAULT_TITLE }));
    }, 3000));
}

// content.js が未注入のタブ（拡張のインストール/リロード前から開かれていたタブ等）では
// tabs.sendMessage が "Receiving end does not exist" で失敗する。
// その場合は content.js を動的に注入してから元のメッセージを再送し、無言の失敗を防ぐ。
async function sendMessageWithInjection(tabId, message, context, options = {}) {
    const messageOptions = Number.isInteger(options.frameId) ? { frameId: options.frameId } : null;
    const injectionTarget = messageOptions
        ? { tabId, frameIds: [messageOptions.frameId] }
        : { tabId, allFrames: true };

    try {
        if (messageOptions) {
            await chrome.tabs.sendMessage(tabId, message, messageOptions);
        } else {
            await chrome.tabs.sendMessage(tabId, message);
        }
    } catch (err) {
        if (!/Receiving end does not exist/.test(err.message)) {
            console.warn(`Background: ${context}:`, err.message);
            return;
        }
        try {
            await injectContentScripts(injectionTarget);
            if (messageOptions) {
                await chrome.tabs.sendMessage(tabId, message, messageOptions);
            } else {
                await chrome.tabs.sendMessage(tabId, message);
            }
        } catch (injectErr) {
            console.warn(`Background: ${context}（content.js 再注入後も失敗）:`, injectErr.message);
        }
    }
}

// ショートカット要求のタブ別二重発火抑制。chrome.commands 経路と content.js の
// trusted keydown フォールバック（SHORTCUT_PRESSED）が同一キー押下で同時に発火しても、
// 同一タブで二重トグルしないよう直近に受理した要求の時刻と発生源を記録する。
// 全体デバウンスではなく「異なる発生源からの近接重複のみ」を抑制するため、
// ユーザーが素早く2回押して読み上げを止める操作はそのまま通る。
const SHORTCUT_DUPLICATE_MS = 400;
const lastShortcut = new Map();

// ショートカット要求の共通処理。commands.onCommand と content.js の
// SHORTCUT_PRESSED フォールバックの両方からこの関数を呼び出す。
async function handleShortcutRequest(tabId, source) {
    if (tabId == null) return;

    // 直近に受理した要求が「異なる発生源」かつ重複ウィンドウ内なら、
    // 同一キー押下が両経路で二重発火したものとみなして抑制する。
    // 同一発生源からの連続要求は素早いトグルとして許可する。
    const now = Date.now();
    const last = lastShortcut.get(tabId);
    if (last != null && last.source !== source && now - last.at < SHORTCUT_DUPLICATE_MS) {
        return;
    }

    // 非同期注入の前に受理タイムスタンプと発生源を更新し、
    // commands と content の同時発火による二重トリガを防ぐ。
    lastShortcut.set(tabId, { at: now, source });

    await dispatchToggleReading(tabId);
}

// 準備・再生中のタブでは、選択フレームを探す前に停止を受け付ける。
async function dispatchToggleReading(tabId) {
    if (tabId == null) return;
    if (!await ensureReaderEnabled()) return;
    if (Number.isInteger(await getLatestOcrRequest(tabId))) {
        await invalidatePendingOcr(tabId);
        return;
    }
    const owner = playbackOwner === undefined ? await getPlaybackOwner() : playbackOwner;
    if (pendingVoiceStarts.has(tabId) || pendingVoiceStops.has(tabId) || owner?.tabId === tabId) {
        // 失敗理由は同じ要求への PLAYBACK_STOP_FAILED でトップフレームに返す。
        await stopAllForTab(tabId).catch(() => {});
        return;
    }
    // TOGGLE_READING は全フレームへ配信され、フォーカスを持つフレームのみが処理する。
    // 未注入のフレーム（フォーカス中の子フレーム等）が取りこぼされないよう、
    // 送信前に全フレームへ content.js を事前注入する。
    // content.js は IIFE ガードを持つため再注入は安全（多重生成しない）。
    try {
        await injectContentScripts({ tabId, allFrames: true });
    } catch (err) {
        console.warn("Background: 選択読み上げ用 Content Script 事前注入失敗:", err.message);
    }

    // 注入待ちに別経路から新しい読み上げが始まった場合は、その要求を優先する。
    if (pendingVoiceStarts.has(tabId) || playbackOwner?.tabId === tabId || !await isReaderEnabled()) return;
    await sendMessageWithInjection(
        tabId,
        { type: "TOGGLE_READING" },
        "選択読み上げのメッセージ送信失敗"
    );
}

// ショートカットキーが押された時の処理
chrome.commands.onCommand.addListener((command, tab) => {
    if (command !== "toggle-reading" && command !== "capture-ocr-reading") return;
    if (tab?.id != null) {
        if (command === "toggle-reading") handleShortcutRequest(tab.id, "commands.onCommand");
        else startCaptureOcr(tab);
        return;
    }
    chrome.tabs.query({active: true, currentWindow: true}, (tabs) => {
        if (chrome.runtime.lastError) {
            console.warn("Background: アクティブタブの取得に失敗:", chrome.runtime.lastError.message);
            return;
        }
        if (!tabs || tabs.length === 0) return;
        if (command === "toggle-reading") {
            handleShortcutRequest(tabs[0].id, "commands.onCommand");
        } else {
            startCaptureOcr(tabs[0]);
        }
    });
});
