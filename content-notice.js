// 更新前から開いていたタブでは、旧版の案内だけがページ上に残る場合がある。
(() => {
    const content = globalThis.VVRadioContent;
    if (!content || content.reuseExisting) return;
    content.parts.notice = {
        removeLegacyNotice() {
            const host = document.getElementById("vvradio-update-notice-host");
            if (host?.shadowRoot?.querySelector(".notice-card")) host.remove();
        }
    };
})();
