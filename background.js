importScripts('constants.js');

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

// Offscreen に渡した読み上げの宛先と要求ID。SW休止後に届く通知も同じ要求へ戻す。
let playbackOwner;
let playbackOwnerLoading;

function getPlaybackOwner() {
    if (playbackOwner !== undefined) return Promise.resolve(playbackOwner);
    playbackOwnerLoading ??= chrome.storage.session.get(PLAYBACK_TAB_STORAGE_KEY)
        .then(stored => {
            const saved = stored[PLAYBACK_TAB_STORAGE_KEY];
            // 以前のバージョンから残ったタブIDにも終了通知を返せるようにする。
            playbackOwner = Number.isInteger(saved) ? { tabId: saved } : saved ?? null;
            return playbackOwner;
        }, () => playbackOwner = null);
    return playbackOwnerLoading;
}

async function setPlaybackOwner(owner) {
    const tabId = owner?.tabId ?? playbackOwner?.tabId;
    playbackOwner = owner;
    refreshReadingBadge(tabId);
    try {
        if (owner) {
            await chrome.storage.session.set({ [PLAYBACK_TAB_STORAGE_KEY]: owner });
        } else {
            await chrome.storage.session.remove(PLAYBACK_TAB_STORAGE_KEY);
        }
    } catch (error) {
        console.warn("Background: 再生タブ状態の保存に失敗:", error.message);
    }
}

// 停止のために Offscreen を新規作成しない。存在確認の失敗は停止結果に反映する。
async function stopOffscreenAudioIfPresent() {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    if (contexts.length === 0) return;
    try {
        await sendToOffscreen({ type: "STOP_AUDIO" });
    } catch (error) {
        // 停止応答の前に文書自体が破棄された場合は、音源も通信も文書とともに終了する。
        const remaining = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
        if (remaining.some(context => context.documentId === contexts[0].documentId)) throw error;
    }
}

function stopPlaybackForTab(tabId, documentId) {
    // 遷移したタブの準備だけを取り消す。停止の照合は直列キューでも行うため、
    // 先にキューへ入った別タブの音声を巻き込まない。
    if (!pendingVoiceStarts.has(tabId) && playbackOwner !== undefined && playbackOwner?.tabId !== tabId) return;
    return queueVoiceStop(tabId, { navigating: true, documentId }).catch(() => {});
}

// タブが閉じられたら、保持している状態（再生宛先・ショートカット重複抑制・OCR要求）を
// 掃除する。読み上げ中のタブを閉じた場合は音声も止める（閉じたタブには停止する
// 手段が残らないため、鳴りっぱなしを防ぐ）。
chrome.tabs.onRemoved.addListener((tabId) => {
    lastShortcut.delete(tabId);
    void invalidatePendingOcr(tabId);
    stopPlaybackForTab(tabId);
});

// loading だけでは iframe の遷移も拾う。メイン文書の再読み込みは
// Content Script / capture.html の pagehide で検出する。
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status !== "loading" && changeInfo.url === undefined) return;
    void invalidatePendingOcr(tabId);
    if (changeInfo.status !== "loading" || changeInfo.url === undefined) return;
    stopPlaybackForTab(tabId);
});

// pagehide のメッセージは再読み込みで応答ポートごと消えることがある。
// 新しいメイン文書の初期化時にも、古い文書の要求だけを終了する。
async function stopPlaybackFromPreviousDocument(tabId, documentId, senderUrl) {
    const pending = pendingVoiceStarts.get(tabId);
    const owner = await getPlaybackOwner();
    const oldDocument = pending?.documentId || (owner?.tabId === tabId ? owner.documentId : null);
    if (!oldDocument || oldDocument === documentId) return;
    // 遅れて届いた旧文書の READY が、新しい文書の音声を止めないようにする。
    // Chrome は capture.html へのスクリプト注入を許可しない。拡張ページは稼働中のコンテキストで照合する。
    const [frame] = senderUrl?.startsWith(chrome.runtime.getURL(""))
        ? await chrome.runtime.getContexts({
            contextTypes: ["TAB"], tabIds: [tabId], frameIds: [0], documentIds: [documentId]
        }).catch(() => [])
        : await chrome.scripting.executeScript({
            target: { tabId, documentIds: [documentId] }, func: () => true
        }).catch(() => []);
    if (frame?.frameId === 0 && frame.documentId === documentId) await stopPlaybackForTab(tabId, oldDocument);
}

// --- Offscreen Document 管理 ---
let offscreenCreating = null;

// 文字認識エンジンの先読み。範囲選択中に offscreen を用意してワーカーを起こしておく。
// エンジンの初期化（同梱の日本語学習データとWASMの読み込み）は初回だけ数秒かかるため、
// 利用者がドラッグしている間に済ませてしまう。失敗しても本来の経路で作り直される。
async function prewarmOcr() {
    try {
        await setupOffscreen();
        await sendToOffscreen({ type: "PREWARM_OCR" });
    } catch (err) {
        // 先読みは best-effort。失敗しても本来の認識には影響しない
    }
}

async function setupOffscreen() {
    try {
        const existingContexts = await chrome.runtime.getContexts({
            contextTypes: ['OFFSCREEN_DOCUMENT']
        });

        if (existingContexts.length > 0) return;

        if (offscreenCreating) {
            await offscreenCreating;
            return;
        }

        offscreenCreating = chrome.offscreen.createDocument({
            url: 'offscreen.html',
            reasons: ['AUDIO_PLAYBACK', 'WORKERS'],
            justification: 'ページに依存しない音声再生と、画面OCR読み上げの文字認識ワーカー実行のため'
        });

        await offscreenCreating;
        offscreenCreating = null;
    } catch (err) {
        offscreenCreating = null;
        console.error("Background: setupOffscreen 失敗:", err.name, err.message);
        throw err;
    }
}

// Offscreen にメッセージを送信するヘルパー
// 配信の成否を呼び出し元で扱えるよう Promise をそのまま返す
async function sendToOffscreen(message) {
    const response = await chrome.runtime.sendMessage({ ...message, target: 'offscreen' });
    if (!response || response.success !== true) {
        throw new Error(response?.error || "Offscreen ドキュメントから応答がありません");
    }
    return response;
}

// 警告ログを出力するヘルパー（.catch() 用）
function warn(context) {
    return (err) => console.warn(`Background: ${context}:`, err.message);
}

let voicevoxConnectionProbe = null;

function checkVoicevoxConnection() {
    if (voicevoxConnectionProbe) return voicevoxConnectionProbe;
    // 複数タブを同時に開いても同じローカル接続確認を重ねない。完了後は再確認できる。
    voicevoxConnectionProbe = fetchWithTimeout(`${VOICEVOX_BASE_URL}/version`, {}, VOICEVOX_FETCH_TIMEOUT_MS)
        .then((res) => {
            const cancellation = res.body?.cancel?.();
            cancellation?.catch?.(() => {});
            return res.ok;
        }).finally(() => { voicevoxConnectionProbe = null; });
    return voicevoxConnectionProbe;
}

// ローカルのVOICEVOX互換APIが予期しないJSONを返しても、拡張ページへ巨大・不正な
// オブジェクトを渡さないよう、設定画面で必要な項目だけへ正規化する。
function normalizeSpeakerList(value) {
    if (!Array.isArray(value)) throw new Error("キャラクター一覧の形式が不正です");
    const speakers = [];
    for (const speaker of value.slice(0, 1000)) {
        if (!speaker || typeof speaker.name !== "string" || !Array.isArray(speaker.styles)) continue;
        const name = speaker.name.trim().slice(0, 100);
        if (!name) continue;
        const styles = [];
        for (const style of speaker.styles.slice(0, 1000)) {
            const id = Number(style?.id);
            if (!Number.isInteger(id) || id < 0 || id > 1000000) continue;
            const styleName = typeof style?.name === "string" ? style.name.trim().slice(0, 100) : "";
            styles.push({ id, name: styleName });
        }
        if (styles.length) {
            speakers.push({
                name,
                speaker_uuid: typeof speaker.speaker_uuid === "string"
                    ? speaker.speaker_uuid.slice(0, 200) : "",
                styles
            });
        }
    }
    if (!speakers.length) throw new Error("利用可能なキャラクターが見つかりません");
    return speakers;
}

// 音声の開始・停止要求を到着順に処理する。複数タブから同時に要求された場合でも、
// 「既存再生停止 → 宛先切替 → 新規キュー追加」の順序が交差しないようにする。
let voiceOperationQueue = Promise.resolve();
const pendingVoiceStarts = new Map();
const pendingVoiceStops = new Map();
function enqueueVoiceOperation(operation) {
    const next = voiceOperationQueue.then(operation);
    voiceOperationQueue = next.catch(() => {});
    return next;
}

// Content Scriptからのメッセージを処理するリスナー
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request?.target && request.target !== 'background') return;
    const security = globalThis.VVRadioBackgroundSecurity;
    if (security) {
        const checked = security.validateRequest(request, sender);
        if (!checked.ok) {
            sendResponse(security.invalidResponse(request?.type, checked.error));
            return false;
        }
        request = checked.request;
    }
    // target:'background' は offscreen ドキュメントからの通知（PLAYBACK_* / OCR_*）に限る。
    // 送信元が offscreen.html であることを確認し、他コンテキストからの偽装を排除する（多層防御）。
    // content script/拡張ページからの要求は target を付けず、sender.tab で正しく扱っている。
    if (request.target === 'background'
        && sender.url !== chrome.runtime.getURL('offscreen.html')) {
        return;
    }

    switch (request.type) {
        case "SET_READER_ENABLED":
            respondWith(setReaderEnabled(request.allowed), sendResponse);
            return true;
        case "TAKE_CAPTURE":
            respondWith(isReaderEnabled().then(allowed => allowed ? takeCapture(request.captureId) : null),
                sendResponse, dataUrl => ({ success: !!dataUrl, dataUrl }));
            return true;
        case "CANCEL_REGION":
            respondWith(invalidatePendingOcr(sender.tab.id, sender.documentId), sendResponse);
            return true;
        case "BEGIN_REGION":
            respondWith(beginRegion(sender.tab.id, sender.documentId), sendResponse,
                region => ({ success: region === activeRegion, regionId: region.requestId }));
            return true;
        case "SHORTCUT_PRESSED":
            // content.js の trusted keydown フォールバックからの要求。
            // commands.onCommand と同じ共通処理に集約する。
            handleShortcutRequest(sender.tab?.id, "content.SHORTCUT_PRESSED")
                .then(() => sendResponse({ success: true }))
                .catch(err => sendResponse({ success: false, error: err.message }));
            return true;

        case "TOGGLE_PAUSE":
            respondWith(enqueueVoiceOperation(async () => {
                const owner = await getPlaybackOwner();
                if (owner?.tabId !== sender.tab.id || (owner.documentId && owner.documentId !== sender.documentId)) {
                    throw new Error("再生対象が変わりました");
                }
                const result = await sendToOffscreen({ type: "TOGGLE_PAUSE_AUDIO" });
                await setPlaybackOwner({ ...owner, phase: result.paused ? "paused" : "playing" });
                return result;
            }), sendResponse, result => result);
            return true;

        case "TOGGLE_READING_REQUEST":
            respondWith(dispatchToggleReading(sender.tab?.id), sendResponse);
            return true;

        case "SELECTION_REQUIRED":
            respondWith(chrome.tabs.sendMessage(sender.tab.id,
                { type: "SELECTION_REQUIRED" }, { frameId: 0 }), sendResponse);
            return true;

        case "SELECTION_READING_ERROR":
            respondWith(chrome.tabs.sendMessage(sender.tab.id,
                { type: "SELECTION_READING_ERROR", error: request.error }, { frameId: 0 }), sendResponse);
            return true;

        case "OPEN_OPTIONS":
            respondWith(chrome.runtime.openOptionsPage(), sendResponse);
            return true;

        case "CHECK_CONNECTION":
            respondWith(checkVoicevoxConnection(), sendResponse, (ok) => ({ success: ok }));
            return true;

        case "GET_SPEAKERS":
            respondWith(
                fetchWithTimeout(`${VOICEVOX_BASE_URL}/speakers`, {}, VOICEVOX_FETCH_TIMEOUT_MS)
                    .then((res) => {
                        if (!res.ok) throw new Error(`キャラクター一覧の取得に失敗しました (${res.status})`);
                        return readJsonResponseWithLimit(res).then(normalizeSpeakerList);
                    }),
                sendResponse,
                (speakers) => ({ success: true, speakers }));
            return true;

        case "GET_SPEAKER_ICON":
            // 設定画面のページ内アイコン表示用。VOICEVOXエンジンは拡張機能の
            // オリジンからしか叩けないため、取得は background に集約する。
            respondWith(
                fetchSpeakerIcon(request.speakerId),
                sendResponse,
                (result) => ({ success: true, ...result }));
            return true;

        case "GENERATE_VOICE":
            if (request.regionId != null) {
                respondWith(completeRegion({ ...request, tabId: sender.tab.id, requestId: request.regionId }, sender.documentId)
                    .then(result => result?.playback ?? { success: true, cancelled: true }), sendResponse, result => result);
                return true;
            }
            void invalidatePendingOcr();
            queueVoiceStart(request.text, sender.tab?.id ?? null,
                sender.frameId === 0 ? sender.documentId : undefined).then(sendResponse);
            return true;

        case "STOP_ALL":
            // 停止はそのタブで進行中の範囲OCRも取り消す（完了後に勝手に読み上げを始めない）。
            respondWith(stopAllForTab(sender.tab?.id ?? null), sendResponse);
            return true;

        case "PLAYBACK_PAGE_HIDDEN":
            respondWith(Promise.all([invalidatePendingOcr(sender.tab.id, sender.documentId),
                stopPlaybackForTab(sender.tab.id, sender.documentId)]), sendResponse);
            return true;

        case "PLAYBACK_PAGE_READY":
            respondWith(stopPlaybackFromPreviousDocument(sender.tab.id, sender.documentId, sender.url), sendResponse);
            return true;

        case "CAPTURE_OCR_REGION": {
            // ページ内オーバーレイで選択された範囲のキャプチャ→OCR開始要求
            const tab = sender.tab;
            if (!tab || tab.id == null) {
                sendResponse({ success: false, error: "要求元タブを特定できません" });
                return false;
            }
            captureAndRecognizeRegion(request, tab, sender.documentId)
                .then(started => sendResponse(started ? { success: true } : { success: true, cancelled: true }))
                .catch((err) => {
                    if (err.code !== "CAPTURE_TARGET_CHANGED") {
                        console.warn("Background: 範囲OCRの開始に失敗:", err.message);
                    }
                    // captureVisibleTab には毎秒の呼び出し回数制限がある。連続実行で踏んだ場合は
                    // 生のエラー文言だと利用者が対処できないため、原因の分かる案内に差し替える。
                    const message = /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/i.test(err.message)
                        ? "短い間隔で連続して実行されました。少し待ってからもう一度お試しください。"
                        : err.message;
                    sendResponse({ success: false, error: message });
                });
            return true;
        }

        case "OCR_PROGRESS":
            void getLatestOcrRequest(request.tabId).then(id => {
                if (id != null && id === request.requestId) {
                    notifyTab(request.tabId, { type: "OCR_PROGRESS", progress: request.progress });
                }
            });
            return false;
        case "OCR_COMPLETE":
            respondWith(completeRegion(request).then(result => result?.playback), sendResponse);
            return true;

        case "PLAYBACK_STARTED":
        case "PLAYBACK_ENDED":
        case "PLAYBACK_ERROR":
            // 停止中に発生したイベントで停止結果を上書きしない。
            enqueueVoiceOperation(() => forwardPlaybackEvent(request)).catch(warn("再生状態の転送失敗"));
            return false;
    }

    return false;
});

chrome.runtime.onConnect?.addListener(port => {
    if (!port.name.startsWith("playback-lifetime:") || port.sender?.id !== chrome.runtime.id
        || port.sender.url !== chrome.runtime.getURL("offscreen.html") || port.sender.tab) return;
    // Chrome は Offscreen からの Port の sender に documentId を付けない。
    // URLで送信元を確認し、Chromeが列挙した文書IDと照合する。
    const documentId = port.name.slice("playback-lifetime:".length);
    if (!documentId) return;
    port.onDisconnect.addListener(() => {
        enqueueVoiceOperation(async () => {
            const owner = await getPlaybackOwner();
            if (!owner || owner.offscreenDocumentId !== documentId) return;
            if (owner.stopFailed) return;
            // SW 再起動やポート切断だけでは、再生中の Offscreen を失ったと判断しない。
            const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
            if (contexts.some(context => context.documentId === documentId)) return;
            await setPlaybackOwner(null);
            if (!pendingVoiceStarts.has(owner.tabId) && !pendingVoiceStops.has(owner.tabId)) {
                notifyVoiceRequest(owner, "PLAYBACK_ERROR", {
                    terminal: true, error: "音声処理画面が閉じました。もう一度読み上げを開始してください。"
                });
            }
        }).catch(warn("音声処理画面の終了確認失敗"));
    });
});

async function forwardPlaybackEvent(message) {
    const owner = await getPlaybackOwner();
    if (!owner || owner.requestId !== message.requestId || owner.stopFailed) return;
    if (message.type === "PLAYBACK_STARTED" && !owner.phase) {
        await setPlaybackOwner({ ...owner, phase: "playing" });
    }
    if (message.type === "PLAYBACK_ENDED" || message.terminal === true) await setPlaybackOwner(null);
    if (!pendingVoiceStarts.has(owner.tabId) && !pendingVoiceStops.has(owner.tabId)) {
        notifyTab(owner.tabId, { ...message, requestId: owner.uiRequestId ?? owner.requestId }, "再生状態の転送失敗");
    }
}

function notifyVoiceRequest(owner, type, details) {
    if (owner) notifyTab(owner.tabId, { type, requestId: owner.uiRequestId ?? owner.requestId, ...details });
}

function cancelPreparingRegions() {
    for (const pending of pendingVoiceStarts.values()) {
        if (!pending.fromRegion || pending.cancelled) continue;
        pending.cancelled = true;
        pendingVoiceStarts.delete(pending.tabId);
        refreshReadingBadge(pending.tabId);
        notifyVoiceRequest(pending, "PLAYBACK_STOPPED");
    }
}

function queueVoiceStart(text, tabId, documentId, fromRegion = false) {
    if (!fromRegion) cancelPreparingRegions();
    const start = { tabId, fromRegion, requestId: crypto.randomUUID(), documentId, cancelled: false };
    pendingVoiceStarts.set(tabId, start);
    refreshReadingBadge(tabId);
    notifyVoiceRequest(start, "PLAYBACK_PREPARING");
    const isCurrent = () => !start.cancelled && pendingVoiceStarts.get(tabId) === start;
    const cancelled = { success: true, cancelled: true };

    return enqueueVoiceOperation(async () => {
        try {
            if (!isCurrent()) return cancelled;
            if (!await ensureReaderEnabled()) {
                if (isCurrent()) notifyVoiceRequest(start, "PLAYBACK_STOPPED");
                return { success: false, reported: true, readerDisabled: true };
            }
            const result = await chrome.storage.local.get(Object.keys(SETTING_DEFAULTS));
            if (!isCurrent()) return cancelled;
            const settings = { ...SETTING_DEFAULTS, ...result };
            const chunks = splitText(text);
            if (chunks.length === 0) throw new Error("読み上げられる文字がありません");

            if (tabId != null && !start.documentId) {
                // 子フレームの選択や OCR も、タブのメイン文書の寿命に従う。
                const frames = await chrome.scripting.executeScript({
                    target: { tabId, frameIds: [0] }, func: () => true
                }).catch(() => []);
                start.documentId = frames?.[0]?.documentId;
                if (!isCurrent()) return cancelled;
            }

            await setupOffscreen();
            if (!isCurrent()) return cancelled;
            const previous = await getPlaybackOwner();
            if (!isCurrent()) return cancelled;
            try {
                await sendToOffscreen({ type: "STOP_AUDIO" });
            } catch (err) {
                const error = await recordVoiceStopFailure(previous, start, err);
                if (previous?.tabId === tabId && isCurrent()) {
                    notifyVoiceRequest(start, "PLAYBACK_STOP_FAILED", { error });
                    return { success: false, error, reported: true };
                }
                throw new Error(error);
            }
            if (previous) {
                await setPlaybackOwner(null);
                if (!pendingVoiceStarts.has(previous.tabId) && !pendingVoiceStops.has(previous.tabId)) {
                    notifyVoiceRequest(previous, "PLAYBACK_STOPPED");
                }
            }
            if (!isCurrent()) return cancelled;

            // Offscreen が応答前に再生通知を送っても、この要求の宛先を復元できるようにする。
            const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
            if (!isCurrent()) return cancelled;
            const offscreenDocumentId = contexts[0]?.documentId;
            await setPlaybackOwner({ tabId, requestId: start.requestId, documentId: start.documentId,
                offscreenDocumentId });
            if (!isCurrent()) return cancelled;
            await sendToOffscreen({ type: "ENQUEUE_TEXTS", texts: chunks, settings, requestId: start.requestId,
                offscreenDocumentId });
            return isCurrent() ? { success: true } : cancelled;
        } catch (err) {
            if (playbackOwner?.requestId === start.requestId) await setPlaybackOwner(null);
            if (!isCurrent()) return cancelled;
            const error = err?.message || "読み上げを開始できませんでした";
            const oldVoiceActive = playbackOwner?.tabId === tabId;
            if (oldVoiceActive) await setPlaybackOwner({ ...playbackOwner, uiRequestId: start.requestId });
            if (!isCurrent()) return cancelled;
            notifyVoiceRequest(start, "PLAYBACK_START_FAILED", { error, oldVoiceActive });
            console.error("Background: 準備エラー:", err);
            return { success: false, error, reported: tabId != null };
        } finally {
            if (pendingVoiceStarts.get(tabId) === start && !start.cancelled) {
                pendingVoiceStarts.delete(tabId);
                refreshReadingBadge(tabId);
            }
        }
    });
}

function stopAllForTab(tabId) {
    return Promise.all([invalidatePendingOcr(tabId), queueVoiceStop(tabId)]).then(([, result]) => result);
}

async function recordVoiceStopFailure(owner, target, error) {
    const reason = error?.message || "読み上げを停止できませんでした";
    if (owner) {
        const uiRequestId = target?.tabId === owner.tabId ? target.requestId : owner.uiRequestId;
        await setPlaybackOwner({ ...owner, stopFailed: true, uiRequestId });
    }
    return reason;
}

function queueVoiceStop(tabId, { navigating = false, documentId } = {}) {
    const start = pendingVoiceStarts.get(tabId);
    if (documentId && start?.documentId && start.documentId !== documentId) return Promise.resolve();
    const existing = pendingVoiceStops.get(tabId);
    if (existing && existing.start === start) {
        existing.navigating ||= navigating;
        return existing.operation;
    }
    // 初期化中でも、停止の受付以降は取り消した要求を Offscreen に渡さない。
    if (start) start.cancelled = true;
    const stop = { start, navigating };
    pendingVoiceStops.set(tabId, stop);
    const notifyStop = (owner, type, error) => {
        const pending = pendingVoiceStarts.get(tabId);
        if (!stop.navigating && pendingVoiceStops.get(tabId) === stop && (!pending || pending === start)) {
            notifyVoiceRequest(owner, type, { error });
        }
    };
    const receivedOwner = start || (playbackOwner?.tabId === tabId ? playbackOwner : null);
    notifyStop(receivedOwner, "PLAYBACK_STOPPING");

    stop.operation = enqueueVoiceOperation(async () => {
        const owner = await getPlaybackOwner();
        const ownsOffscreen = owner?.tabId === tabId
            && (!documentId || !owner.documentId || owner.documentId === documentId);
        const target = receivedOwner || (ownsOffscreen ? owner : null);
        try {
            if (ownsOffscreen) {
                await stopOffscreenAudioIfPresent();
                await setPlaybackOwner(null);
            }
            notifyStop(target, "PLAYBACK_STOPPED");
        } catch (err) {
            const error = await recordVoiceStopFailure(ownsOffscreen ? owner : null, target, err);
            notifyStop(target, "PLAYBACK_STOP_FAILED", error);
            throw new Error(error);
        } finally {
            if (start && pendingVoiceStarts.get(tabId) === start) {
                pendingVoiceStarts.delete(tabId);
                refreshReadingBadge(tabId);
            }
            if (pendingVoiceStops.get(tabId) === stop) pendingVoiceStops.delete(tabId);
        }
    });
    return stop.operation;
}

/**
 * スタイルID（speakerId）から、キャラクター名とアイコン画像を取得する。
 *
 * 画像は拡張機能に同梱せず、利用者自身のPCで動いている VOICEVOX エンジンから
 * その都度取得する（VOICEVOX本体の規約が禁じる「再配布」を避けるため）。
 * 取得した画像は利用者のブラウザ内にとどまり、外部へ送信されることはない。
 *
 * エンジンが起動していない場合は例外になるが、呼び出し側（options.js）は
 * 名前だけの表示にフォールバックできるため、致命的ではない。
 *
 * @returns {Promise<{name: string, icon: string|null}>} icon は base64（データURL接頭辞なし）
 */
async function fetchSpeakerIcon(speakerId) {
    const id = Number(speakerId);
    if (!Number.isInteger(id)) throw new Error("speakerId が不正です");

    const speakersRes = await fetchWithTimeout(
        `${VOICEVOX_BASE_URL}/speakers`, {}, VOICEVOX_FETCH_TIMEOUT_MS);
    if (!speakersRes.ok) throw new Error(`キャラクター一覧の取得に失敗しました (${speakersRes.status})`);
    const speakers = normalizeSpeakerList(await readJsonResponseWithLimit(speakersRes));

    const speaker = speakers.find(s => s.styles.some(st => st.id === id));
    if (!speaker) throw new Error("選択中のキャラクターが見つかりません");

    // speaker_uuid が無いエンジンでも名前だけは返し、文字表示にフォールバックさせる。
    if (!speaker.speaker_uuid) return { name: speaker.name, icon: null };

    const infoRes = await fetchWithTimeout(
        `${VOICEVOX_BASE_URL}/speaker_info?speaker_uuid=${encodeURIComponent(speaker.speaker_uuid)}`,
        {}, VOICEVOX_FETCH_TIMEOUT_MS);
    if (!infoRes.ok) return { name: speaker.name, icon: null };
    const info = await readJsonResponseWithLimit(infoRes);

    // スタイルごとにアイコンが違うため、選択中のスタイルのものを優先する。
    const styleInfos = Array.isArray(info?.style_infos) ? info.style_infos.slice(0, 1000) : [];
    const matched = styleInfos.find(si => Number(si?.id) === id) || styleInfos[0];
    const icon = typeof matched?.icon === "string"
        && matched.icon.length <= 3 * 1024 * 1024
        && /^[A-Za-z0-9+/=]+$/.test(matched.icon)
        ? matched.icon : null;
    return { name: speaker.name, icon };
}

// ===== 読み上げテキストの整形と分割 =====
//
// あらゆる読み上げ（選択テキスト・範囲読み上げ・OCR・キャプチャタブ）はここを通り、
// VOICEVOX へ渡す「1件ずつの合成単位」になる。多様な入力（記号・URL・日付・単位が混じる
// 文章、箇条書き・表、OCR特有の崩れ、句読点の無い長文、想定外の文字）でも、
// 途切れず・欠けず・不自然にならずに読み上げることが目的。
//
// 実エンジン（VOICEVOX 0.25、CPU合成）で確認した挙動:
// - 記号・絵文字・罫線（─ = * ・ … ★ ■ ◆ 等）は0モーラ＝無音。読まれないが害も無い。
// - 制御文字 U+0000 が混じると、その位置以降が合成から欠落する。
// - ゼロ幅スペース・BOM・ソフトハイフン・双方向制御・結合文字は「読点相当の長い間」になる。
// - 英単語は辞書読み（quick→クイック）で日本語と同程度の速さ。辞書に無い英字列・16進・
//   大文字略語は1文字ずつ読み（日本語の約2倍の時間）、数字列は数として読む（1桁あたり
//   日本語の3〜4倍の時間）。長さの上限は文字数ではなくこの「読み上げコスト」で決める。
// - 文中の「。」の間と、合成単位の切れ目（前後の無音0.1秒ずつ）はほぼ同じ長さ。
//   読点・空白で切っても、聞こえ方はほぼ変わらない。
// - 合成時間は音声長の約0.3倍（無負荷）〜0.7倍（負荷時）。合成は「再生中の分＋先読み分」
//   で進むため、1件の合成が「直前までの音声の残り時間」を超えると無音になる。
// - 句読点・空白（＝間）の無いまま続く部分でアクセント句が49を超えると audio_query が
//   500 を返す、または以降の読みが欠落する（句読点の無い和文276字、16進60字、
//   句読点の無い英文60語で失敗）。和文は上限120で1件に収めれば約40句以下。

// 1件の読み上げコスト上限。SOFT を超える文だけを区切りで分ける。区切りが何も無い塊は
// 上限で機械的に切る（上のエンジン制約のため、切らずに送る方が害が大きい）。
// 先頭の数件は小さくして、クリックから最初の音が出るまでを短くする
// （120コストの文は合成に4〜15秒かかる）。後続の合成は再生中に先読みで進む。
const SPEECH_SOFT_COST = 120;
const SPEECH_LEAD_COSTS = [40, 60, 90];
// offscreen-security.js の MAX_TEXT_ITEMS と揃える（超えると受理されない）。
const SPEECH_MAX_CHUNKS = 5000;
// 1件の文字数の上限。記号・空白の読み上げコストは0なので、コスト上限だけでは1件の
// 文字数が青天井になる（実測: 「あ」＋「=-」×20000 は splitText で1件40,001文字・
// コスト1）。audio_query はテキストをURLのクエリ文字列に載せるため、長すぎる1件は
// エンジンに拒否され、その1件だけが黙って音声から消える。罫線・アスキーアートを
// 含むOCR結果で到達しうるので、コストとは別に文字数でも切る。
// 通常の日本語はコスト120＝約120文字、英文でも約80文字なので、この値では切れない。
const SPEECH_MAX_CHUNK_CHARS = 600;

/**
 * 読み上げに使う文字列へ整形する（分割の前段）。
 * - 合成を欠落させる制御文字、無音なのに長い「間」を作る不可視文字を取り除く
 * - 同じ記号の3個以上の連続（罫線・点線リーダー・強調の＊＊＊）を1個にする
 *   （無音のまま URL 長だけを消費し、極端な場合はエンジンに拒否される）
 * - エンジンが読めない・不自然に読む表記を、読みが定まるものだけ置き換える
 *   （単位の合成文字、日付 2026/08/16、時刻 10:30 等）
 * @param {string} text
 * @returns {string}
 */
function sanitizeSpeechText(text) {
    if (!text) return "";
    let s = String(text);
    try { s = s.normalize("NFC"); } catch (error) { /* 環境依存の失敗は無視 */ }
    s = s.replace(/\r\n?/g, "\n").replace(/[\t\v\f]/g, " ")
        // 制御文字（改行以外）・書式文字（ゼロ幅・BOM・双方向制御・ソフトハイフン）・
        // 単独の結合文字・私用領域・不正なサロゲート・特殊用途文字
        .replace(/[\p{Cc}\p{Cf}\p{Mn}\p{Co}\p{Cs}\uFFF0-\uFFFF]/gu, (ch) => (ch === "\n" ? "\n" : ""))
        // 同じ記号の連続（文字・数字・空白以外）
        .replace(/([^\p{L}\p{N}\s])\1{2,}/gu, "$1")
        // 全角英数字は半角へ（読みは同じ。URL・日付・時刻・桁区切りの判定を効かせる）
        .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
        // 「\12,800」は日本語フォントで円記号として表示される（OCR は \ と読む）
        .replace(/\\(?=\d)/g, "¥")
        // URL は読まない（content.js / ocr-common.js でも置換するが、OCR で「https:/」と
        // 崩れたもの、www. や「ドメイン/パス」で書かれたものはここで拾う。
        // 「example.com」のようなドメインだけの表記はそのまま読める）。
        // 英数字の塊への空白挿入より前に行う（URL の長いパスを壊さない）
        .replace(/https?:\/{1,2}[\w\/:%#$&?()~.=+\-]*/gi, "URL省略")
        .replace(/\bwww\.[\w\-]+(?:\.[\w\-]+)+[\w\/:%#$&?()~.=+\-]*/gi, "URL省略")
        .replace(/\b(?:[a-z0-9\-]+\.)+[a-z]{2,}\/[\w\/:%#$&?()~.=+\-]+/gi, "URL省略")
        // 長い英数字の塊（ハッシュ・base64・ID）は12文字ごとに空白で区切る。VOICEVOX は
        // 辞書に無い英字列を1文字1アクセント句として読み、間の無いアクセント句が49を超えると
        // audio_query が 500 になる／以降が欠落する（実測: 16進60字で 500、50字で欠落）。
        // 空白は間になり、1文字ずつ読む塊では聞こえ方も自然。24字以下の語（通常の英単語・
        // 型番）は触らない
        // 17桁以上の数字列は4桁ずつに（数として読むと途中で欠落し意味も無い）
        // 数字列の後ろに小数点・桁区切りがあるとき、正規表現が長い桁を繰り返し
        // 巻き戻さないよう、塊の両端をマッチ後に確認する。
        .replace(/\d{17,}/g, (run, offset, source) => {
            const before = source.charAt(offset - 1);
            const after = source.charAt(offset + run.length);
            return /[,.]/.test(before) || /[,.]/.test(after) ? run : run.replace(/\d{4}(?=\d)/g, "$& ");
        })
        .replace(/[A-Za-z0-9]{25,}/g, (run) => /[A-Za-z]/.test(run) ? run.replace(/.{12}(?=.)/g, "$& ") : run)
        // 単位・会社表記の合成文字（VOICEVOX は無音）
        .replace(/[㎡㎠㎢㎝㎜㎞㎏㎎㎖㍑㈱㈲№℡]/g, (ch) => SPEECH_COMPAT_CHARS[ch] || ch)
        // 無音になると意味が変わる記号（実測 VOICEVOX 0.25: いずれも0モーラ＝読まれない）。
        //   「誤差は±5です」→「ゴサワゴデス」（誤差の向きが消える）
        //   「約≒100個」→「ヤクヒャッコ」
        //   「受付は9時〜17時」→「クジ ジュウシチジ」（範囲が消えて2つの時刻に聞こえる）
        //   「角度は90°です」→「キュウジュウ」（単位が消える）
        // 逆に ×（カケル）÷（ワル）℃（ド）‰（パアミル）％（パアセント）は正しく読まれるので触らない。
        // ≦≧ は「10以下」と語順が入れ替わるため、単純な置換では直せない（据え置き）。
        .replace(/±/g, "プラスマイナス")
        .replace(/≒/g, "およそ")
        // 範囲の波ダッシュは数字に挟まれているときだけ「から」にする
        // （文末の「そうですね〜」のような用法を変えない）
        // 「9時〜17時」「5月〜8月」のように単位が1つ挟まる形もよくあるので許す
        .replace(/(?<=[0-9０-９][年月日時分秒%％円℃度]?)\s*[〜～]\s*(?=[0-9０-９])/g, "から")
        // 度は数字の直後に限る（「°」単独の飾りには触れない）
        .replace(/(?<=[0-9０-９])\s*°(?![CFｃｆ])/g, "度")
        // OCR で型番・設問番号のハイフン（Q1-1 等）が長音や漢数字「一」に崩れた表記を補正する。
        // VOICEVOX は「Q1一1」「Q1ーー1」を不自然な長音・ジュウイチ寄りに読むためハイフンへ戻す。
        .replace(/(?<=[A-Za-z]\d+)[ー―—–−一]+(?=\d)/g, "-")
        // 金額 ¥12,800 → 12,800円（そのままだと「エン、イチマン…」と先に読まれる）
        .replace(/[¥￥]\s*(\d[\d,]*(?:\.\d+)?)/g, "$1円")
        // 日付 2026/08/16・2026-08-16（そのままだと「ゼロハチ、ジュウロク」と読まれる）
        .replace(/(?<!\d)(\d{4})[\/／\-](\d{1,2})[\/／\-](\d{1,2})(?![\d\/／\-])/g,
            (m, y, mo, d) => (Number(mo) >= 1 && Number(mo) <= 12 && Number(d) >= 1 && Number(d) <= 31)
                ? `${y}年${Number(mo)}月${Number(d)}日` : m)
        // 時刻 10:00 / 9:30（そのままだと「ジュウ、ゼロゼロ」と読まれる）
        .replace(/(?<![\d０-９:：])(\d{1,2})[:：](\d{2})(?![\d０-９:：])/g,
            (m, h, mi) => (Number(h) <= 24 && Number(mi) <= 59)
                ? `${Number(h)}時${Number(mi) === 0 ? "" : `${Number(mi)}分`}` : m);
    return s;
}

const SPEECH_COMPAT_CHARS = {
    "㎡": "平方メートル", "㎠": "平方センチメートル", "㎢": "平方キロメートル",
    "㎝": "センチメートル", "㎜": "ミリメートル", "㎞": "キロメートル",
    "㎏": "キログラム", "㎎": "ミリグラム", "㎖": "ミリリットル", "㍑": "リットル",
    "㈱": "株式会社", "㈲": "有限会社", "№": "ナンバー", "℡": "電話"
};

// 1文字あたりの読み上げコスト（実測の音声長比。日本語1文字≒1）。
function speechCharCost(ch) {
    if (/[0-9０-９]/.test(ch)) return 3;
    if (/[A-Za-zＡ-Ｚａ-ｚ]/.test(ch)) return 1.5;
    if (/[\p{L}\p{N}]/u.test(ch)) return 1;
    return 0;
}

function speechCost(str) {
    let cost = 0;
    for (const ch of str) cost += speechCharCost(ch);
    return cost;
}

// 読み上げ対象になる文字（文字・数字）を含むか。記号・空白だけの断片は無音になる。
const SPEECH_READABLE_RE = /[\p{L}\p{N}]/u;

// 分割してよい位置を、区切りの強い順に列挙する（すべて幅ゼロ＝文字を落とさない）。
//   0: 文末。。！？（直後の閉じ括弧・閉じ引用符まで含める）、改行、全角ピリオド（学術文書の
//      句点。小数点「３．５」、英字の前「example．com」、行頭の番号「１．項目」は除く）
//   1: 英文の文末（空白の前の . ! ?）と節（読点・セミコロン）。コロンは項目名と値を
//      結ぶ（「価格：12,800円」）ので切らない
//   2: 語（空白の直後）
//   3: 文字と記号の境（括弧・中黒・スラッシュ等の前後）
// 0 は無条件に切る（1文＝1件）。1 以降は上限を超える文だけに使う。
const SPEECH_CLOSERS = "」』）)\\]】〕〉》\"'’”";
const SPEECH_SPLIT_LEVELS = [
    new RegExp(`(?<=[。！？][${SPEECH_CLOSERS}]*)(?![。！？${SPEECH_CLOSERS}])|(?<=\\n)`
        + `|(?<=．)(?![0-9A-Za-z])(?<!^\\s*[0-9]{1,3}．)`, "um"),
    // 英文の文末: 略語（Mr. / e.g. / 頭文字 J.）の直後、数字の桁区切り「1,000」では切らない
    /(?<=[.!?])(?=\s)(?<!\b(?:[A-Z]|Mr|Mrs|Ms|Dr|Prof|St|No|vs|etc|Fig|Inc|Ltd|Co|Jr|Sr|e\.g|i\.e)\.)|(?<=[、，;；])|(?<=,)(?![0-9])/u,
    /(?<=\s)/u,
    // 記号の前後、および和文と英数字の境（「情報ですb3f9…」）
    /(?<=[^\p{L}\p{N}\s])(?=[\p{L}\p{N}])|(?<=[\p{L}\p{N}])(?=[^\p{L}\p{N}\s])|(?<=[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}])(?=[A-Za-z0-9])|(?<=[A-Za-z0-9])(?=[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}])/u
];

/**
 * 1つの断片を、コスト上限以内の断片へ分ける。
 * 強い区切りから順に候補位置で切り、それでも上限を超える断片は次に弱い区切りへ進む。
 * 弱い区切りでも収まらない（記号も空白も無い長い塊）ときだけ上限で機械的に切る。
 * 分ける必要があるときは、上限いっぱいに詰めて端数を余らせるのではなく、
 * 件数を変えない範囲で各件の長さを揃える（「…across all major regions」＋「this year.」
 * のような不自然な切れ端を作らない）。
 * maxLevel を指定した場合はそれより弱い区切りは使わず、収まらない断片はそのまま返す。
 * @param {string} text
 * @param {number} limit
 * @param {number} level SPEECH_SPLIT_LEVELS の添字
 * @param {number} [maxLevel]
 * @returns {string[]}
 */
function splitByCost(text, limit, level, maxLevel = Infinity, balanced = true) {
    const total = speechCost(text);
    if (total <= limit) return [text];
    if (level > maxLevel) return [text];
    // 区切りが何も無い塊は上限で機械的に切る。語の途中で切ると読みが変わることがあるが、
    // 間の無い塊をそのまま送ると VOICEVOX 側で失敗する（実測: 句読点の無い276字で
    // audio_query が 500、アクセント句が49を超えると欠落）方が害が大きい。
    if (level >= SPEECH_SPLIT_LEVELS.length) return hardCutByCost(text, limit);
    const pieces = text.split(SPEECH_SPLIT_LEVELS[level]).filter((p) => p.length > 0);
    if (pieces.length <= 1) return splitByCost(text, limit, level + 1, maxLevel, balanced);
    // 残りを件数最小で均等に分けたときの1件の目安。詰めるたびに残りから計算し直す。
    const targetFor = (remaining) => (balanced
        ? Math.max(limit / 2, remaining / Math.ceil(remaining / limit)) : limit);
    const out = [];
    let buffer = "";
    let bufferCost = 0;
    let remaining = total;
    let target = targetFor(remaining);
    const flush = () => {
        if (buffer) out.push(buffer);
        remaining -= bufferCost;
        buffer = "";
        bufferCost = 0;
        target = targetFor(remaining);
    };
    for (const piece of pieces) {
        const cost = speechCost(piece);
        if (buffer && bufferCost + cost > target) flush();
        if (cost > limit) {
            // この断片単体で上限を超える → より弱い区切りで分ける
            flush();
            out.push(...splitByCost(piece, limit, level + 1, maxLevel, balanced));
            remaining -= cost;
            target = targetFor(remaining);
            continue;
        }
        buffer += piece;
        bufferCost += cost;
    }
    flush();
    return out;
}

function hardCutByCost(text, limit) {
    let remaining = speechCost(text);
    const targetFor = () => Math.max(limit / 2, remaining / Math.ceil(remaining / limit));
    const out = [];
    let buffer = "";
    let bufferCost = 0;
    let target = targetFor();
    for (const ch of text) {
        const cost = speechCharCost(ch);
        if (buffer && bufferCost + cost > target) {
            out.push(buffer);
            remaining -= bufferCost;
            buffer = "";
            bufferCost = 0;
            target = targetFor();
        }
        buffer += ch;
        bufferCost += cost;
    }
    if (buffer) out.push(buffer);
    return out;
}

/**
 * 読み上げテキストを VOICEVOX へ渡す合成単位の配列にする。
 *
 * 1. 整形（sanitizeSpeechText）
 * 2. 文末（。！？ 改行）で1文ずつに分ける。通常の長さの文はそのまま1件にする
 *    （読点等は VOICEVOX が自然な間として処理する）。
 * 3. 上限コストを超える文だけを、読点→空白→記号境界の順で上限以内に分ける。
 *    句点の無い長い箇条書き（メールの求人紹介等）が1件になると、その合成
 *    （実測: 約390字＝音声55秒に26秒）が直前の文の再生中に終わらず、文の間に
 *    20〜30秒の無音が空いた。読点単位なら1件の合成が数秒に収まり、先読みが追いつく。
 * 4. 文字・数字を含まない断片（罫線・区切り線・記号だけの行・「！！」の残り）は
 *    無音の合成要求になるだけなので落とす。
 * 5. 件数上限を超える分は読まず、その旨を最後に一言添える（黙って失敗しない）。
 *
 * @param {string} text
 * @returns {string[]}
 */
function splitText(text) {
    const cleaned = sanitizeSpeechText(text);
    if (!cleaned.trim()) return [];

    const sentences = cleaned.split(SPEECH_SPLIT_LEVELS[0]);
    const result = [];
    const push = (piece) => {
        const chunk = piece.trim();
        if (!chunk || !SPEECH_READABLE_RE.test(chunk)) return;
        const chars = [...chunk];
        // コスト0の記号だけが続く塊は文字数で切る（SPEECH_MAX_CHUNK_CHARS のコメント参照）
        if (chars.length <= SPEECH_MAX_CHUNK_CHARS) { result.push(chunk); return; }
        for (let i = 0; i < chars.length; i += SPEECH_MAX_CHUNK_CHARS) {
            const part = chars.slice(i, i + SPEECH_MAX_CHUNK_CHARS).join("").trim();
            if (part && SPEECH_READABLE_RE.test(part)) result.push(part);
        }
    };
    for (const sentence of sentences) {
        let rest = sentence.trim();
        if (!rest || !SPEECH_READABLE_RE.test(rest)) continue;
        // 先頭の数件は、1文自体が通常上限(SPEECH_SOFT_COST)を超える長文のときだけ
        // 節の区切り（読点・英文の文末）で小さく切り出して発話開始を早める。
        // 120コスト以内に収まる通常の1文を読点の途中で分けると、文中に不自然な間が入るため分割しない。
        if (speechCost(rest) > SPEECH_SOFT_COST) {
            while (rest && result.length < SPEECH_LEAD_COSTS.length) {
                const lead = SPEECH_LEAD_COSTS[result.length];
                const [head, ...tail] = splitByCost(rest, lead, 1, 1, false);
                const headCost = speechCost(head);
                if (headCost > lead || (tail.length > 0 && headCost < lead / 2)) break;
                push(head);
                rest = tail.join("");
            }
        }
        if (rest) splitByCost(rest, SPEECH_SOFT_COST, 1).forEach(push);
        if (result.length >= SPEECH_MAX_CHUNKS) break;
    }
    if (result.length >= SPEECH_MAX_CHUNKS) {
        result.length = SPEECH_MAX_CHUNKS - 1;
        result.push("読み上げの上限に達したため、ここまでで終了します。");
    }
    return result;
}
