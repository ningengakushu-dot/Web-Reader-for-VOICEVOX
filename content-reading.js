// 選択テキスト、ショートカット、Runtime Messaging、音声要求を担当する。
(() => {
    const content = globalThis.VVRadioContent;
    if (!content || content.reuseExisting) return;

content.parts.reading = {
    // 通常テキスト選択の Range から読み上げ文字列を抽出する。
    // window.getSelection().toString() は <ruby> の <rt>（読み仮名）を本文と二重出力し、
    // HTML 表のセル間をタブ文字（後段で半角スペース1個）で連結してしまうため、
    // 生 DOM 上で Range を走査して <rt>/<rp>・非表示要素を除外し、ブロック/セル境界に \n を残す。
    extractSelectionRangeText(range) {
        if (!range || !range.commonAncestorContainer || typeof document.createTreeWalker !== "function") {
            return "";
        }
        const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "RT", "RP"]);
        const BLOCK_TAGS = new Set([
            "P", "DIV", "SECTION", "ARTICLE", "ASIDE", "HEADER", "FOOTER", "MAIN", "NAV",
            "H1", "H2", "H3", "H4", "H5", "H6", "LI", "TD", "TH", "TR", "DT", "DD",
            "BLOCKQUOTE", "PRE", "FIGCAPTION", "FIGURE", "UL", "OL", "DL", "TABLE", "HR"
        ]);
        const INLINE_DISPLAYS = new Set([
            "inline", "inline-block", "inline-flex", "inline-grid", "inline-table",
            "contents", "ruby", "ruby-base", "ruby-text", "ruby-base-container", "ruby-text-container"
        ]);
        const styleCache = new Map();
        const getStyle = (el) => {
            let st = styleCache.get(el);
            if (st === undefined) {
                st = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;
                styleCache.set(el, st);
            }
            return st;
        };
        const isSkippedElement = (el) => {
            for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
                const tag = String(cur.tagName || "").toUpperCase();
                if (SKIP_TAGS.has(tag)) return true;
                if (cur.getAttribute?.("aria-hidden") === "true" && tag !== "BR") return true;
                const st = getStyle(cur);
                if (st) {
                    if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) <= 0.05) return true;
                    if (st.userSelect === "none" || st.webkitUserSelect === "none") return true;
                }
            }
            return false;
        };
        const blockOf = (textNode) => {
            for (let cur = textNode.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
                const tag = String(cur.tagName || "").toUpperCase();
                if (BLOCK_TAGS.has(tag)) return cur;
                const disp = getStyle(cur)?.display;
                if (disp && disp !== "none" && !INLINE_DISPLAYS.has(disp)) return cur;
            }
            return null;
        };

        const root = range.commonAncestorContainer;
        // 単一テキストノード内の選択
        if (root.nodeType === 3) {
            if (root.parentElement && isSkippedElement(root.parentElement)) return "";
            return String(root.nodeValue || "").slice(range.startOffset, range.endOffset).trim();
        }

        const showMask = (globalThis.NodeFilter?.SHOW_TEXT ?? 4) | (globalThis.NodeFilter?.SHOW_ELEMENT ?? 1);
        const walker = document.createTreeWalker(root, showMask);
        const parts = [];
        let prevBlock = null;
        let pendingBreak = false;

        let node = walker.nextNode();
        while (node) {
            let intersects = false;
            try { intersects = range.intersectsNode(node); } catch { intersects = false; }
            if (!intersects) {
                node = walker.nextNode();
                continue;
            }
            if (node.nodeType === 1) {
                if (String(node.tagName || "").toUpperCase() === "BR") {
                    const st = getStyle(node);
                    if (!st || st.display !== "none") pendingBreak = true;
                }
                node = walker.nextNode();
                continue;
            }
            const parent = node.parentElement;
            if (!parent || isSkippedElement(parent)) {
                node = walker.nextNode();
                continue;
            }
            let raw = String(node.nodeValue || "");
            if (node === range.startContainer && node === range.endContainer) {
                raw = raw.slice(range.startOffset, range.endOffset);
            } else if (node === range.startContainer) {
                raw = raw.slice(range.startOffset);
            } else if (node === range.endContainer) {
                raw = raw.slice(0, range.endOffset);
            }
            const pre = /^pre/.test(getStyle(parent)?.whiteSpace || "");
            const text = pre ? raw : raw.replace(/\s+/g, " ");
            if (text.trim()) {
                const blk = blockOf(node);
                if (parts.length && (pendingBreak || blk !== prevBlock)) parts.push("\n");
                parts.push(text);
                prevBlock = blk;
                pendingBreak = false;
            } else if (text && parts.length && !pendingBreak && blockOf(node) === prevBlock
                && !/\s$/.test(parts[parts.length - 1])) {
                // 同一ブロック内のインライン要素間に挟まれた空白テキストノード（例: <span>Hello</span> <span>world</span>）を保持
                parts.push(" ");
            }
            node = walker.nextNode();
        }
        return parts.join("")
            .replace(/([\u3000-\u9FFF\uF900-\uFAFF\uFF66-\uFF9F]) +(?=[\u3000-\u9FFF\uF900-\uFAFF\uFF66-\uFF9F])/g, "$1")
            .replace(/[ \t]*\n[ \t]*/g, "\n")
            .replace(/\n{2,}/g, "\n")
            .trim();
    },

    // 選択中のテキストを取得する
    // input/textarea 内の選択（window.getSelection() では取得できない）にも対応する
    getSelectedText() {
        const active = document.activeElement;
        if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) {
            // Password fields must never be read or sent to the local speech engine.
            if (active.tagName === "INPUT" && String(active.type).toLowerCase() === "password") return "";
            try {
                const { selectionStart, selectionEnd, value } = active;
                // type=number/email など selection 非対応の input では selectionStart が null になる
                if (selectionStart != null && selectionEnd != null && selectionEnd > selectionStart) {
                    return value.substring(selectionStart, selectionEnd).trim();
                }
            } catch (e) {
                // selection 非対応の input でのアクセス例外は無視し、通常の選択取得にフォールバック
            }
        }
        const selection = window.getSelection();
        if (!selection) return "";
        if (selection.rangeCount > 0 && typeof selection.getRangeAt === "function") {
            const chunks = [];
            for (let i = 0; i < selection.rangeCount; i++) {
                try {
                    const part = this.extractSelectionRangeText(selection.getRangeAt(i));
                    if (part) chunks.push(part);
                } catch {
                    // Shadow DOM 等の特殊な選択範囲は既定の toString() に任せる
                }
            }
            if (chunks.length) return chunks.join("\n").trim();
        }
        return selection.toString().trim();
    },

    // キー割り当てと解除はChromeに任せる。固定キーをページ側で横取りしない。
    requestToggleReading() {
        this.pendingPauseNotice = null;
        if (!this.active) return;
        const revision = this.playbackRevision;
        try {
            if (!chrome.runtime?.id) return;
            // 親ページから子フレームの選択を直接読むと同一オリジン制約に阻まれる。
            // background 経由で配信し、選択を持つフレーム自身に取得させる。
            chrome.runtime.sendMessage({ type: "TOGGLE_READING_REQUEST" }, (response) => {
                const error = chrome.runtime.lastError?.message || response?.error;
                if (error && this.active && this.playbackRevision === revision) {
                    this.updateUIState('error');
                    this.showPlaybackErrorToast(error);
                }
            });
        } catch (error) {
            // 更新・再読み込み直後の古いcontent scriptでは何もしない。
        }
    },

    toggleReading() {

        const text = this.getSelectedText();
        if (text) {
            this.speakText(text);
        } else {
            // 何も選ばずに実行したとき、従来はアイコンの色が3秒変わるだけだった。
            // ショートカット（Alt+Shift+U）ではアイコンを見ていないので「押しても何も
            // 起きない」ように見える。記号だけを選んだ場合は背景から
            // 「読み上げられる文字がありません」が返ってトーストが出るので、案内の有無をそろえる。
            this.updateUIState('error');
            if (this.isTopFrame) {
                this.showOcrToast("読み上げるテキストを選択してください。");
                this.scheduleOcrToastDismiss(4000);
            } else {
                // インジケーターと案内UIはトップフレームだけが持つ。
                try {
                    chrome.runtime.sendMessage({ type: "SELECTION_REQUIRED" }, () => { void chrome.runtime.lastError; });
                } catch (error) { /* 更新直後の無効コンテキスト */ }
            }
        }
    },

    // TOGGLE_READING を自フレームで処理すべきか判定する。
    // アイコン・ショートカットは全フレームに配信されるため、フォーカスを持たないフレームや、
    // フォーカスが子フレーム（IFRAME/FRAME）にあるフレームでは処理せず、
    // 実際にフォーカスを持つフレームだけが読み上げを担当することで二重読み上げを防ぐ。
    shouldHandleToggleReading() {
        if (!document.hasFocus()) return false;
        // Shadow DOM 内の iframe にフォーカスがある場合、document.activeElement は
        // ホスト要素を返す（retargeting）ため、shadow root をたどって実際の要素を見る。
        let active = document.activeElement;
        while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
        if (active && (active.tagName === "IFRAME" || active.tagName === "FRAME")) {
            return false;
        }
        return true;
    },

    // バックグラウンド等からのメッセージのリスナーを設定
    setupMessageListener() {
        this.messageListener = (request, sender, sendResponse) => {
            // 停止済み（stale）インスタンスのリスナーは何もしない
            if (!this.active) return;
            switch (request.type) {
                case "READ_SELECTED_TEXT":
                    if (request.text) this.speakText(request.text);
                    break;
                case "START_OCR_SELECTION":
                    // ページ内OCR範囲選択はトップフレームのみが担当する
                    // （background も frameId: 0 を指定して送ってくる）
                    if (!this.isTopFrame) break;
                    const selecting = this.startOcrSelection();
                    // 応答を返さないと送信側が「応答チャネルが閉じた」で失敗扱いになる。
                    // background 側はこれをフォールバック判断に使わないが、
                    // 無用な失敗ログを出さないためここで明示的に応答する。
                    sendResponse({ success: true, selecting });
                    break;
                case "OCR_PROGRESS":
                    // トーストと見張りタイマーはトップフレームだけが持つ（全フレームへ
                    // 配信されるため、サブフレームで無駄なタイマーを張り直さない）
                    if (!this.isTopFrame) break;
                    this.updateOcrToast(`文字認識中... ${Math.round((request.progress || 0) * 100)}%`);
                    this.armOcrStallWatchdog();
                    break;
                case "OCR_STATUS":
                    if (!this.isTopFrame) break;
                    this.handleOcrStatus(request);
                    break;
                case "TOGGLE_READING":
                    // フォーカスを持つフレームのみが処理（全フレーム配信による二重読み上げ防止）
                    if (!this.shouldHandleToggleReading()) break;
                    this.toggleReading();
                    break;
                case "SELECTION_REQUIRED":
                    if (!this.isTopFrame) break;
                    this.updateUIState('error');
                    this.showOcrToast("読み上げるテキストを選択してください。");
                    this.scheduleOcrToastDismiss(4000);
                    break;
                case "SELECTION_READING_ERROR":
                    if (!this.isTopFrame) break;
                    this.updateUIState('error');
                    this.showPlaybackErrorToast(request.error);
                    break;
                case "PLAYBACK_PREPARING":
                case "PLAYBACK_STARTED":
                case "PLAYBACK_STOPPING":
                case "PLAYBACK_ENDED":
                case "PLAYBACK_STOPPED":
                case "PLAYBACK_START_FAILED":
                case "PLAYBACK_STOP_FAILED":
                case "PLAYBACK_ERROR":
                    if (this.isTopFrame) this.applyPlaybackEvent(request);
                    break;
            }
        };
        chrome.runtime.onMessage.addListener(this.messageListener);
    },

    applyPlaybackEvent(request) {
        if (request.type === "PLAYBACK_PREPARING") {
            this.playbackRequestId = request.requestId;
        } else if (this.playbackRequestId != null && request.requestId !== this.playbackRequestId) {
            return;
        }
        this.playbackRevision++;
        this.isPreparingPlayback = request.type === "PLAYBACK_PREPARING";
        this.isPlaying = request.type === "PLAYBACK_STARTED";
        switch (request.type) {
            case "PLAYBACK_PREPARING":
                this.removeOcrToast();
                this.updateUIState('preparing');
                break;
            case "PLAYBACK_STARTED":
                this.updateUIState('reading');
                break;
            case "PLAYBACK_STOPPING":
                this.removeOcrToast();
                this.updateUIState('stopping');
                break;
            case "PLAYBACK_ENDED":
            case "PLAYBACK_STOPPED":
                this.updateUIState('idle');
                break;
            case "PLAYBACK_STOP_FAILED":
                this.updateUIState('error');
                this.showOcrToast(`停止できませんでした: ${request.error} アイコンで再試行できます。`);
                this.scheduleOcrToastDismiss(6000);
                break;
            case "PLAYBACK_START_FAILED":
            case "PLAYBACK_ERROR":
                this.updateUIState('error');
                if (!request.alreadyReported) this.showPlaybackErrorToast(request.error);
                break;
        }
    },

    // バックグラウンド経由でVOICEVOXエンジンの接続確認。
    // VOICEVOX未起動は利用前には起こり得る通常状態なので、拡張機能の警告ログには残さず
    // インジケーターだけで接続できていないことを知らせる。
    checkVoicevoxConnection() {
        const revision = this.playbackRevision;
        try {
            chrome.runtime.sendMessage({ type: "CHECK_CONNECTION" }, (res) => {
                if (!this.active) return;
                // 拡張機能の更新・再読み込み直後に古いcontent scriptから返るlastErrorも
                // 初期接続確認では想定内。コールバック内で参照して未処理エラー化を防ぐ。
                if (chrome.runtime.lastError) return;
                if ((!res || !res.success) && this.playbackRevision === revision) this.updateUIState('error');
            });
        } catch (error) {
            // 拡張機能の更新・再読み込み直後は接続確認を打ち切る。
        }
    },

    // 音声再生リクエスト
    speakText(text, regionId) {
        this.pendingPauseNotice = null;
        if (!text) return;

        const cleanText = this.cleanMessage(text);
        if (!cleanText) {
            if (regionId != null) this.sendPlaybackPageEvent("CANCEL_REGION");
            return;
        }

        const revision = this.playbackRevision;
        try {
            chrome.runtime.sendMessage({
                type: "GENERATE_VOICE",
                ...(regionId != null && { regionId }),
                text: cleanText
            }, (response) => {
                const lastError = chrome.runtime.lastError;
                if (!this.active || this.playbackRevision !== revision || response?.reported || response?.cancelled) return;
                if (lastError || !response?.success) {
                    const reason = lastError?.message || response?.error || "応答なし";
                    console.error("Web Reader for VOICEVOX: 依頼失敗:", reason);
                    this.updateUIState('error');
                    // 「テキストが長すぎる」「Offscreenを用意できない」等の理由を利用者にも見せる
                    // （アイコンが赤くなるだけでは原因不明の無反応に見える）。
                    if (this.isTopFrame) {
                        this.showPlaybackErrorToast(reason);
                    } else {
                        // 子フレームは案内UIを持たないため、要求元タブのトップへ理由を返す。
                        chrome.runtime.sendMessage({
                            type: "SELECTION_READING_ERROR", error: String(reason).slice(0, 1000)
                        }, () => { void chrome.runtime.lastError; });
                    }
                }
            });
        } catch (error) {
            // 拡張機能の更新・再読み込み直後は何もしない。
        }
    },

    // メッセージの整形（不要な情報の削除・置換）
    // 改行は残す。合成側（background の splitText）が改行を文の区切りとして扱うため、
    // 見出し・箇条書き・表のセルが1件ずつになり、段落の「間」も自然に入る。
    // 以前はテキスト選択の経路だけ改行を空白にしていたが、見出しと本文が1つの長い
    // 「文」につながって分割位置が不自然になるだけで、利点は無かった。
    // 細かな整形（不可視文字・記号の連続・日付や単位の読み・URLの取りこぼし）は
    // すべての経路が通る background 側で行う。
    cleanMessage(text) {
        if (!text) return "";
        return text
            .replace(/https?:\/\/[\w\/:%#\$&\?\(\)~\.=\+\-]+/g, "URL省略")
            .replace(/[ \t]*\n[ \t]*/g, "\n").replace(/\n{2,}/g, "\n").trim();
    }
};
})();
