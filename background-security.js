// Background message boundary validation.
// Loaded before background.js; its onMessage listener calls validateRequest first and
// rejects malformed or unauthorized messages without changing normal requests.
(() => {
    const MAX_TEXT_CHARS = 200000;
    const MAX_OCR_DATA_URL_CHARS = 64 * 1024 * 1024;

    const { isFiniteNumber, isNonNegativeInteger, isRectWithinBounds, isNumberInRange } = globalThis.VVRadioValidation;
    const isTabSender = (sender) => Number.isInteger(sender?.tab?.id);
    const isExtensionPage = (sender, page) => {
        const expected = chrome.runtime.getURL(page);
        return sender?.url === expected
            || sender?.url?.startsWith(`${expected}?`)
            || sender?.url?.startsWith(`${expected}#`);
    };
    const isInternalSender = (sender) => sender?.id === chrome.runtime.id;

    function invalidResponse(type, message) {
        if (type === "CLAIM_UPDATE_NOTICE") return { shouldShow: false };
        return { success: false, error: message };
    }

    function validateRect(request) {
        return isRectWithinBounds(request?.rect)
            && globalThis.VVRadioValidation.isMixedRegionValid(request.mixed, request.rect)
            && isNumberInRange(request.viewportWidth, 1, 100000);
    }

    function validateRequest(request, sender) {
        if (!request || typeof request !== "object" || typeof request.type !== "string") {
            return { ok: false, error: "不正なメッセージです" };
        }
        if (!isInternalSender(sender)) {
            return { ok: false, error: "許可されていない送信元です" };
        }

        if (request.target === "background") {
            if (sender.tab || sender.url !== chrome.runtime.getURL("offscreen.html")) {
                return { ok: false, error: "許可されていない通知元です" };
            }
            const offscreenTypes = new Set([
                "OCR_PROGRESS", "OCR_COMPLETE", "PLAYBACK_STARTED", "PLAYBACK_ENDED",
                "PLAYBACK_ERROR"
            ]);
            if (!offscreenTypes.has(request.type)) {
                return { ok: false, error: "不明な通知です" };
            }
            if (request.tabId != null && !isNonNegativeInteger(request.tabId)) {
                return { ok: false, error: "tabId が不正です" };
            }
            if (request.type === "OCR_PROGRESS"
                && !isNumberInRange(request.progress, 0, 1)) {
                return { ok: false, error: "進捗値が不正です" };
            }
            if (["OCR_PROGRESS", "OCR_COMPLETE"].includes(request.type)
                && !isNonNegativeInteger(request.tabId)) {
                return { ok: false, error: "tabId が不正です" };
            }
            if (request.type === "OCR_COMPLETE") {
                if (request.requestId != null
                    && !isNonNegativeInteger(request.requestId)) {
                    return { ok: false, error: "requestId が不正です" };
                }
                if (request.text != null && typeof request.text !== "string") {
                    return { ok: false, error: "認識結果が不正です" };
                }
                if (request.error != null && typeof request.error !== "string") {
                    return { ok: false, error: "エラー情報が不正です" };
                }
                if (!request.error && !request.text) {
                    return { ok: false, error: "認識結果が不正です" };
                }
                if (typeof request.text === "string" && request.text.length > MAX_TEXT_CHARS) {
                    return { ok: false, error: "認識結果が大きすぎます" };
                }
                if (typeof request.error === "string" && request.error.length > 2000) {
                    return { ok: false, error: "エラー情報が大きすぎます" };
                }
            }
            if (request.type.startsWith("PLAYBACK_") && request.requestId != null
                && (typeof request.requestId !== "string" || request.requestId.length > 64)) {
                return { ok: false, error: "再生要求IDが不正です" };
            }
            if (request.type === "PLAYBACK_ERROR"
                && (typeof request.error !== "string" || request.error.length > 2000)) {
                return { ok: false, error: "再生エラー情報が不正です" };
            }
            return { ok: true, request };
        }

        if (request.type === "SET_READER_CONSENT") {
            return isExtensionPage(sender, "options.html") && typeof request.allowed === "boolean"
                ? { ok: true, request } : { ok: false, error: "設定画面で操作してください" };
        }
        if (request.type === "TAKE_CAPTURE") {
            return isExtensionPage(sender, "capture.html") && typeof request.captureId === "string"
                && request.captureId.length > 0 && request.captureId.length <= 80
                && sender.url === chrome.runtime.getURL("capture.html?cid=" + request.captureId)
                ? { ok: true, request } : { ok: false, error: "キャプチャ画面を確認できません" };
        }
        const regionControl = request.type === "BEGIN_REGION" || request.type === "CANCEL_REGION";
        if (regionControl || request.regionId != null) {
            if (!isTabSender(sender) || sender.frameId !== 0 ||
                (request.regionId != null && !Number.isSafeInteger(request.regionId))) {
                return { ok: false, error: "選択元を確認できません" };
            }
            if (regionControl) return { ok: true, request };
        }
        const allowed = new Set([
            "CLAIM_UPDATE_NOTICE", "SHORTCUT_PRESSED", "OPEN_OPTIONS", "CHECK_CONNECTION",
            "GET_SPEAKERS", "GET_SPEAKER_ICON", "GENERATE_VOICE", "STOP_ALL", "PLAYBACK_PAGE_HIDDEN", "PLAYBACK_PAGE_READY",
            "CAPTURE_OCR_REGION", "TOGGLE_READING_REQUEST", "SELECTION_REQUIRED", "SELECTION_READING_ERROR"
        ]);
        if (!allowed.has(request.type)) return { ok: false, error: "不明な要求です" };

        if (["PLAYBACK_PAGE_HIDDEN", "PLAYBACK_PAGE_READY"].includes(request.type)
            && (!isTabSender(sender) || sender.frameId !== 0 || typeof sender.documentId !== "string"
                || !sender.documentId)) {
            return { ok: false, error: "メイン文書を確認できません" };
        }

        if (["CLAIM_UPDATE_NOTICE", "SHORTCUT_PRESSED", "CAPTURE_OCR_REGION",
            "TOGGLE_READING_REQUEST", "SELECTION_REQUIRED", "SELECTION_READING_ERROR"].includes(request.type)
            && !isTabSender(sender)) {
            return { ok: false, error: "要求元タブを確認できません" };
        }
        if (request.type === "TOGGLE_READING_REQUEST"
            && sender.frameId !== undefined && sender.frameId !== 0) {
            return { ok: false, error: "トップフレーム以外からは実行できません" };
        }
        if (request.type === "SELECTION_READING_ERROR"
            && (!Number.isInteger(sender.frameId) || sender.frameId <= 0
                || typeof request.error !== "string" || !request.error.trim() || request.error.length > 1000)) {
            return { ok: false, error: "読み上げエラー通知が不正です" };
        }
        if (["GET_SPEAKERS", "GET_SPEAKER_ICON"].includes(request.type)
            && !isExtensionPage(sender, "options.html")) {
            return { ok: false, error: "設定画面以外からは実行できません" };
        }
        if (["GENERATE_VOICE", "STOP_ALL"].includes(request.type)
            && !isTabSender(sender) && !isExtensionPage(sender, "capture.html")) {
            return { ok: false, error: "許可されていない画面からの要求です" };
        }
        if (request.type === "GENERATE_VOICE") {
            if (typeof request.text !== "string" || !request.text.trim()) {
                return { ok: false, error: "読み上げテキストがありません" };
            }
            if (request.text.length > MAX_TEXT_CHARS) {
                return { ok: false, error: "読み上げテキストが長すぎます" };
            }
        }
        if (request.type === "GET_SPEAKER_ICON"
            && (!Number.isInteger(Number(request.speakerId)) || Number(request.speakerId) < 0
                || Number(request.speakerId) > 1000000)) {
            return { ok: false, error: "speakerId が不正です" };
        }
        if (request.type === "CAPTURE_OCR_REGION") {
            if (sender.frameId !== undefined && sender.frameId !== 0) {
                return { ok: false, error: "トップフレーム以外からは実行できません" };
            }
            if (!validateRect(request)) return { ok: false, error: "選択範囲が不正です" };
        }
        if (typeof request.dataUrl === "string" && request.dataUrl.length > MAX_OCR_DATA_URL_CHARS) {
            return { ok: false, error: "画像データが大きすぎます" };
        }
        return { ok: true, request };
    }

    globalThis.VVRadioBackgroundSecurity = Object.freeze({
        validateRequest,
        invalidResponse
    });
})();
