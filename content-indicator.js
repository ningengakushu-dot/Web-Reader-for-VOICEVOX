// ページ右下インジケーターの見た目・ドラッグ・状態表示を担当する。
(() => {
    const content = globalThis.VVRadioContent;
    if (!content || content.reuseExisting) return;
    const INDICATOR_DEFAULT_TITLE = content.INDICATOR_DEFAULT_TITLE;
    const createVvRadioUiHost = content.createVvRadioUiHost;

content.parts.indicator = {
    // アイコンのサイズと見た目をストレージから読み込んで適用し、変更をリアルタイムに反映する
    // （content script は constants.js を読み込まないため、キー名と既定値は直値で持つ）
    applyIconAppearance() {
        const keys = ["readerEnabled", "readerConsentVersion", "iconLeftClickAction", "iconRightClickAction", "iconSize", "iconStyle", "dotColor", "vv_character_icon", "vv_custom_icon"];
        // OCRが一時的に変更する visibility と、利用者の表示設定を独立させる。
        const setVisible = (value) => { this.indicator.hidden = value === false; };
        chrome.storage.local.get(["iconVisible", ...keys], (res) => {
            if (!this.active || !this.indicator || chrome.runtime.lastError) return;
            setVisible(res.iconVisible);
            this.applyIndicatorSize(res.iconSize || 32);
            this.applyIndicatorStyle(res);
        });

        this.addStorageListener((changes, namespace) => {
            // deactivate 済み（stale）インスタンスや、インジケーター未生成のフレームでは
            // detached になった indicator を触らないよう早期に抜ける。
            if (!this.active || !this.indicator) return;
            if (namespace !== 'local') return;
            if (changes.iconVisible) setVisible(changes.iconVisible.newValue);
            if (changes.readerEnabled && changes.readerEnabled.newValue === false) {
                this.regionReadGeneration++;
                this.removeOcrOverlay();
                this.removeOcrToast();
                this.indicator.style.visibility = "";
            }

            // サイズのリアルタイム反映
            if (changes.iconSize) {
                this.applyIndicatorSize(changes.iconSize.newValue || 32);
            }

            // 見た目のリアルタイム反映。設定画面での保存直後に開いているページへ即反映する。
            // 画像データは storage 側にしか無いため、変更があれば毎回まとめて読み直す。
            if (changes.readerEnabled || changes.readerConsentVersion || changes.iconLeftClickAction || changes.iconRightClickAction || changes.iconStyle || changes.dotColor || changes.vv_character_icon || changes.vv_custom_icon) {
                chrome.storage.local.get(keys, (res) => {
                    if (!this.active || !this.indicator || chrome.runtime.lastError) return;
                    this.applyIndicatorStyle(res);
                });
            }

            // 位置リセットのリアルタイム反映（オプション画面からリセットされた場合）
            if (changes.vvradio_icon_pos && !changes.vvradio_icon_pos.newValue) {
                this.indicator.style.left = '';
                this.indicator.style.top = '';
                this.indicator.style.bottom = '20px';
                this.indicator.style.right = '20px';
            }
        });
    },

    // アイコンの一辺のサイズを適用する。
    // キャラクター名の文字表示は円に内接させたいので、文字サイズも連動させる。
    applyIndicatorSize(size) {
        const numeric = Number(size);
        const safeSize = Number.isFinite(numeric) ? Math.min(128, Math.max(16, numeric)) : 32;
        this.indicator.style.width = `${safeSize}px`;
        this.indicator.style.height = `${safeSize}px`;
        this.indicator.style.fontSize = `${Math.max(8, Math.round(safeSize * 0.62))}px`;
    },

    // アイコンの見た目（従来の円／拡張機能のアイコン／読み上げキャラクター／
    // 利用者がアップロードした画像）を適用する。
    // 画像・文字の指定が欠けている場合は、必ず従来の円にフォールバックする。
    applyIndicatorStyle(res) {
        const el = this.indicator;
        el.classList.remove('image', 'text');
        el.style.backgroundImage = '';
        el.textContent = '';
        // 既定の円でも、ホバーで何のアイコンか分かるようにしておく（初回利用者向け）。
        this.readerDisabled = !(res.readerEnabled ?? (res.readerConsentVersion !== 0));
        const labels = { reading: "読み上げ開始/停止", pause: "読み上げを一時停止/再開",
            capture: "画面OCR読み上げ", options: "オプション画面を開く" };
        const valid = value => Object.hasOwn(labels, value);
        this.leftAction = valid(res.iconLeftClickAction) ? res.iconLeftClickAction : "reading";
        this.rightAction = valid(res.iconRightClickAction) ? res.iconRightClickAction : "capture";
        const title = `Web Reader for VOICEVOX（左クリック: ${labels[this.leftAction]}、右クリック: ${labels[this.rightAction]}）`;
        el.title = title;
        el.setAttribute("aria-label", title);

        const style = ['dot', 'app', 'character', 'custom'].includes(res.iconStyle) ? res.iconStyle : 'dot';
        const dotColor = style === 'dot' && typeof res.dotColor === 'string' && /^#[0-9a-f]{6}$/i.test(res.dotColor)
            ? res.dotColor : '#3498db';
        el.style.setProperty('--dot-color', dotColor);
        const safeRasterDataUrl = (url) => typeof url === 'string'
            && url.length <= 2 * 1024 * 1024
            && /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/=]+$/i.test(url);
        const asImage = (url) => {
            el.classList.add('image');
            el.style.backgroundImage = `url("${url}")`;
        };

        if (style === 'app') {
            try {
                if (!chrome.runtime?.id) return;
                asImage(chrome.runtime.getURL('images/icon128.png'));
            } catch (error) {
                // 更新直後の古いcontent scriptでは既定の円へフォールバックする。
            }
            return;
        }

        if (style === 'custom') {
            const custom = res.vv_custom_icon;
            if (safeRasterDataUrl(custom)) {
                asImage(custom);
                return;
            }
            return; // 画像が未設定なら従来の円のまま
        }

        if (style === 'character') {
            const character = res.vv_character_icon;
            const name = typeof character?.name === 'string' ? character.name.trim().slice(0, 100) : '';
            if (!name) return;
            el.title = `${name} — ${title}`;
            el.setAttribute("aria-label", el.title);
            if (safeRasterDataUrl(character.dataUrl)) {
                asImage(character.dataUrl);
            } else {
                // 画像の利用許諾が確認できないキャラクターは名前の頭文字で表示する。
                el.classList.add('text');
                el.textContent = name.slice(0, 1);
            }
        }
    },

    // 画面にインジケーターアイコンを注入
    injectIndicator() {
        // 再注入時に古いホストが残っていると UI が二重化するため、生成前に除去する。
        const stale = document.getElementById("vvradio-host");
        if (stale) stale.remove();

        const host = createVvRadioUiHost("vvradio-host");
        const parent = document.body || document.documentElement;
        if (!parent || typeof host.attachShadow !== "function") {
            this.indicator = null;
            return;
        }
        parent.appendChild(host);

        // Shadow DOM でカプセル化
        this.shadowRoot = host.attachShadow({ mode: "closed" });
        this.shadowRoot.appendChild(this.createIndicatorStyle());

        this.indicator = document.createElement("div");
        this.indicator.id = "vvradio-indicator";
        this.indicator.hidden = true;
        // 支援技術向けに役割と説明を付ける（tabindex は付けず、全ページのタブ順に
        // 余分な停止点を増やさない。キーボード操作はショートカットで行える）。
        this.indicator.setAttribute("role", "button");
        this.indicator.setAttribute("aria-label", INDICATOR_DEFAULT_TITLE);
        this.indicator.title = INDICATOR_DEFAULT_TITLE;

        const isDragging = this.enableIndicatorDrag();

        this.indicator.addEventListener("click", (e) => {
            if (!e.isTrusted || isDragging()) return;
            this.runIconAction(this.leftAction || "reading");
        });
        this.indicator.addEventListener("contextmenu", (e) => {
            if (!e.isTrusted) return;
            e.preventDefault();
            this.runIconAction(this.rightAction || "capture");
        });

        this.shadowRoot.appendChild(this.indicator);
        this.restoreIndicatorPosition();
    },

    runIconAction(action) {
        try {
            if (!this.active || !chrome.runtime?.id) return;
            if (this.readerDisabled) action = "options";
            if (action === "reading") {
                this.requestToggleReading();
            } else if (action === "capture") {
                chrome.runtime.sendMessage({ type: "CANCEL_REGION" }, () => {
                    if (this.active && !chrome.runtime.lastError) this.startOcrSelection();
                });
            } else if (action === "pause") {
                // 連打では再生状態が変わらなくても最後の操作だけが通知を出せる。
                const notice = Symbol();
                this.pendingPauseNotice = notice;
                chrome.runtime.sendMessage({ type: "TOGGLE_PAUSE" }, response => {
                    const failed = chrome.runtime.lastError || !response?.success;
                    if (!this.active || notice !== this.pendingPauseNotice) return;
                    this.pendingPauseNotice = null;
                    this.showOcrToast(failed ? "このタブに操作できる読み上げがありません。"
                        : response.paused ? "読み上げを一時停止しました。" : "読み上げを再開しました。");
                    this.scheduleOcrToastDismiss(2000);
                });
            } else if (action === "options") {
                chrome.runtime.sendMessage({ type: "OPEN_OPTIONS" }, () => { void chrome.runtime.lastError; });
            }
        } catch { /* 更新後に無効になったコンテキスト */ }
    },

    // インジケーターのスタイル定義を作る。
    // ページ側のCSSと干渉しないよう Shadow DOM の中だけで完結させる。
    createIndicatorStyle() {
        const style = document.createElement("style");
        style.textContent = `
            #vvradio-indicator {
                position: fixed; bottom: 20px; right: 20px; width: 32px; height: 32px;
                background-color: var(--dot-color, #3498db); border-radius: 50%; z-index: 2147483647;
                opacity: 0.4; transition: opacity 0.3s ease, transform 0.2s ease, box-shadow 0.3s ease;
                cursor: grab; display: flex; align-items: center; justify-content: center;
                touch-action: none; user-select: none;
                box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);
            }
            #vvradio-indicator[hidden] { display: none; }
            #vvradio-indicator:active { cursor: grabbing; }
            #vvradio-indicator.dragging { cursor: grabbing; }
            #vvradio-drag-surface {
                position: fixed; inset: 0; z-index: 2147483646;
                cursor: grabbing; touch-action: none; user-select: none;
            }
            #vvradio-indicator:hover { opacity: 0.8; transform: scale(1.1); }
            #vvradio-indicator.preparing, #vvradio-indicator.stopping {
                opacity: 1; outline: 2px solid #e39e24; outline-offset: 1px;
            }
            #vvradio-indicator.reading {
                opacity: 1; background-color: #2eb67d; box-shadow: 0 0 15px rgba(46, 182, 125, 0.8);
                animation: vvpulse 2s infinite;
            }
            #vvradio-indicator.error {
                opacity: 1; background-color: #e01e5a; box-shadow: 0 0 15px rgba(224, 30, 90, 0.8);
            }
            /* 画像アイコン（拡張機能のアイコン／キャラクター／アップロード画像）。
               背景色を消して画像そのものを見せ、状態は輪郭の光で表す。
               .reading / .error より詳細度を高くするため、必ず2クラス指定で上書きする。 */
            #vvradio-indicator.image {
                background-color: transparent; box-shadow: none; opacity: 0.85;
                background-size: contain; background-position: center; background-repeat: no-repeat;
            }
            #vvradio-indicator.image:hover { opacity: 1; }
            /* 画像は背景色で状態を表せないため輪郭線で示す。
               box-shadow は .reading のパルスアニメーションに上書きされるので outline を使う。 */
            #vvradio-indicator.image.reading {
                background-color: transparent; opacity: 1;
                outline: 2px solid rgba(46, 182, 125, 0.9); outline-offset: 1px;
            }
            #vvradio-indicator.image.error {
                background-color: transparent; opacity: 1; animation: none;
                outline: 2px solid rgba(224, 30, 90, 0.95); outline-offset: 1px;
                box-shadow: 0 0 14px rgba(224, 30, 90, 0.8);
            }
            /* キャラクター名の頭文字表示。画像の利用許諾が確認できないキャラクター向け。 */
            #vvradio-indicator.text {
                color: #ffffff; opacity: 0.85; overflow: hidden;
                font-family: sans-serif; font-weight: 700; line-height: 1;
                -webkit-user-select: none; user-select: none;
            }
            #vvradio-indicator.text:hover { opacity: 1; }
            #vvradio-indicator.text.reading { background-color: #2eb67d; opacity: 1; }
            #vvradio-indicator.text.error { background-color: #e01e5a; opacity: 1; animation: none; }
            @keyframes vvpulse {
                0% { box-shadow: 0 0 0 0 rgba(46, 182, 125, 0.7); }
                70% { box-shadow: 0 0 0 10px rgba(46, 182, 125, 0); }
                100% { box-shadow: 0 0 0 0 rgba(46, 182, 125, 0); }
            }
        `;
        return style;
    },

    // インジケーターのドラッグ移動を有効にする。
    // 戻り値は「直前の操作がドラッグだったか」を返す関数で、クリックでの
    // 読み上げトグルとドラッグの競合を避けるために使う。
    // @returns {() => boolean}
    enableIndicatorDrag() {
        const indicator = this.indicator;
        let pointerId = null;
        let dragSurface = null;
        let dragMoved = false;
        let startX, startY, initialLeft, initialTop;

        const updatePosition = (e) => {
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;

            // 意図しない微細なブレをドラッグと判定しないための閾値（3px）
            if (Math.abs(dx) > 3 || Math.abs(dy) > 3) dragMoved = true;

            if (dragMoved) {
                // 画面外への飛び出しを防ぐガードレール
                const maxLeft = window.innerWidth - this.indicator.offsetWidth;
                const maxTop = window.innerHeight - this.indicator.offsetHeight;
                const newLeft = Math.max(0, Math.min(maxLeft, initialLeft + dx));
                const newTop = Math.max(0, Math.min(maxTop, initialTop + dy));

                this.indicator.style.left = `${newLeft}px`;
                this.indicator.style.top = `${newTop}px`;
            }
        };

        const finishDrag = (persist = true) => {
            if (pointerId === null) return;
            const releasedId = pointerId;
            pointerId = null;
            document.removeEventListener("pointermove", onPointerMove, true);
            document.removeEventListener("pointerup", onPointerUp, true);
            document.removeEventListener("pointercancel", onPointerCancel, true);
            window.removeEventListener("blur", onBlur);
            indicator.classList.remove("dragging");
            dragSurface?.remove();
            dragSurface = null;
            if (indicator.hasPointerCapture(releasedId)) indicator.releasePointerCapture(releasedId);

            // 移動した場合、その位置を永続化（次回ロード時に復元するため）
            if (persist && dragMoved && this.active) {
                try {
                    if (chrome.runtime?.id) {
                        chrome.storage.local.set({
                            vvradio_icon_pos: { left: indicator.offsetLeft, top: indicator.offsetTop }
                        });
                    }
                } catch (e) {
                    // コンテキスト無効化時のエラーを無視
                }
            }
        };

        const onPointerMove = (e) => {
            if (e.pointerId !== pointerId) return;
            // ウィンドウ外での解放などで pointerup を受け取れなくても、再接近で吸着させない。
            if (!(e.buttons & 1)) { finishDrag(); return; }
            updatePosition(e);
        };
        const onPointerUp = (e) => {
            if (e.pointerId !== pointerId) return;
            updatePosition(e);
            finishDrag();
        };
        const onPointerCancel = (e) => {
            if (e.pointerId === pointerId) finishDrag();
        };
        const onBlur = () => finishDrag();
        const onMouseDown = (e) => {
            if (e.button === 0) e.preventDefault();
        };
        const onPointerDown = (e) => {
            if (!this.active || pointerId !== null || e.button !== 0 || e.isPrimary === false) return;
            e.preventDefault(); // テキスト選択解除を防止

            pointerId = e.pointerId;
            dragMoved = false;
            startX = e.clientX;
            startY = e.clientY;

            // getBoundingClientRect() は hover (transform: scale) の影響を受けて座標がずれるため、
            // transform 適用前の絶対座標である offsetLeft / offsetTop を使用する。
            initialLeft = this.indicator.offsetLeft;
            initialTop = this.indicator.offsetTop;

            // デフォルトの bottom/right を解除し、left/top 制御に切り替える
            this.indicator.style.bottom = "auto";
            this.indicator.style.right = "auto";
            this.indicator.style.left = `${initialLeft}px`;
            this.indicator.style.top = `${initialTop}px`;

            // Chromeでは捕捉直後の最初の移動が別オリジンiframeへ飛ぶと、
            // pendingのcaptureが有効になる前にイベントが子フレームへ届く。
            // 操作中だけ透明な面でiframeを覆い、捕捉開始時の移動もトップ文書で受ける。
            dragSurface = document.createElement("div");
            dragSurface.id = "vvradio-drag-surface";
            this.shadowRoot.appendChild(dragSurface);
            indicator.setPointerCapture(pointerId);
            indicator.classList.add("dragging");
            document.addEventListener("pointermove", onPointerMove, true);
            document.addEventListener("pointerup", onPointerUp, true);
            document.addEventListener("pointercancel", onPointerCancel, true);
            // ドラッグ中にウィンドウが非アクティブになる（Alt+Tab 等）と mouseup が
            // 届かず、アイコンがカーソルに貼り付いたままになるため、ここでも終了する。
            window.addEventListener("blur", onBlur);
        };
        indicator.addEventListener("pointerdown", onPointerDown);
        indicator.addEventListener("mousedown", onMouseDown);
        indicator.addEventListener("lostpointercapture", onPointerCancel);
        this.indicatorDragCleanup = () => {
            finishDrag(false);
            indicator.removeEventListener("pointerdown", onPointerDown);
            indicator.removeEventListener("mousedown", onMouseDown);
            indicator.removeEventListener("lostpointercapture", onPointerCancel);
        };

        return () => dragMoved;
    },

    // 保存された位置があれば復元する
    restoreIndicatorPosition() {
        chrome.storage.local.get(["vvradio_icon_pos", "iconSize"], (res) => {
            if (!this.active || !this.indicator || chrome.runtime.lastError) return;
            if (res.vvradio_icon_pos) {
                const left = Number(res.vvradio_icon_pos.left);
                const top = Number(res.vvradio_icon_pos.top);
                if (!Number.isFinite(left) || !Number.isFinite(top)) return;
                const rawSize = Number(res.iconSize);
                const size = Number.isFinite(rawSize) ? Math.min(128, Math.max(16, rawSize)) : 32;
                // 画面サイズ変更などで画面外に出ないように補正
                const maxLeft = window.innerWidth - size;
                const maxTop = window.innerHeight - size;
                const safeLeft = Math.max(0, Math.min(maxLeft, left));
                const safeTop = Math.max(0, Math.min(maxTop, top));

                this.indicator.style.bottom = "auto";
                this.indicator.style.right = "auto";
                this.indicator.style.left = `${safeLeft}px`;
                this.indicator.style.top = `${safeTop}px`;
            }
        });
    },

    // UIのステータス表示を更新
    updateUIState(state) {
        this.pendingPauseNotice = null;
        if (!this.indicator) return;
        this.indicator.classList.remove("preparing", "reading", "stopping", "error");
        this.indicator.setAttribute("aria-busy", String(state === 'preparing' || state === 'stopping'));
        if (state === 'preparing' || state === 'stopping') {
            this.indicator.classList.add(state);
        } else if (state === 'reading') {
            this.indicator.classList.add("reading");
        } else if (state === 'error') {
            this.indicator.classList.add("error");
            setTimeout(() => this.indicator.classList.remove("error"), 3000);
        }
    }
};
})();
