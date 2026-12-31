// 実際の Chrome 拡張機能と実 VOICEVOX Engine を用いた自動検証ランナー。
// ユーザーと同じ操作経路（マウスドラッグ範囲選択・通常テキスト選択・capture.html）を実行し、
// DOM抽出 / OCR結果 / splitText チャンク / VOICEVOX audio_query・実WAV無音 / 処理時間・TTFA・
// メモリ・ブラウザ応答性を全段階記録し、独立した正解データと照合する。
//
// 使い方:
//   node tools/reading-eval/run-eval.mjs --spec <cases.json> --ext <extensionDir> --out <result.json> [--no-play-wait] [--limit N]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, resolve } from "node:path";
import { chromeExecutable, chromium } from "./deps.mjs";
import { evaluateCase, measureWavSilence } from "./metrics.mjs";
import { buildReplayBundle } from "./mhtml-replay.mjs";

const args = process.argv.slice(2);
const opt = (name, fallback = null) => {
    const i = args.indexOf(name);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const specPath = resolve(opt("--spec"));
const extPath = resolve(opt("--ext"));
const outPath = resolve(opt("--out"));
const filterIds = opt("--only")?.split(",").filter(Boolean) || null;
const limit = Number(opt("--limit", "0")) || 0;
const speakerId = Number(opt("--speaker", "1"));
const speedScale = Number(opt("--speed", "1.4"));
const skipPlaybackEnd = args.includes("--fast-audio");
const headed = process.env.OCR_HEADED !== "0";

const engineBase = new URL("http://127.0.0.1:50021");
const engineVersion = await (await fetch(new URL("/version", engineBase))).json();

const spec = JSON.parse(readFileSync(specPath, "utf8"));
let cases = spec.cases || [];
if (filterIds) cases = cases.filter(c => filterIds.includes(c.id));
if (limit > 0) cases = cases.slice(0, limit);

mkdirSync(dirname(outPath), { recursive: true });

// 現在のケースの VOICEVOX 呼び出しを完全記録する状態
let activeCapture = null;
const expectedMoraCache = new Map();

async function fetchExpectedMora(text) {
    const key = `${speakerId}:${text}`;
    if (expectedMoraCache.has(key)) return expectedMoraCache.get(key);
    try {
        const u = new URL("/audio_query", engineBase);
        u.searchParams.set("speaker", String(speakerId));
        u.searchParams.set("text", text);
        const r = await fetch(u, { method: "POST" });
        if (!r.ok) return "";
        const q = await r.json();
        const kana = String(q.kana || "").replace(/['_/、。！？\s]/g, "");
        expectedMoraCache.set(key, kana);
        return kana;
    } catch {
        return "";
    }
}

const MIME = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".mhtml": "multipart/related",
    ".mht": "multipart/related",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8"
};

// VOICEVOX プロキシ兼ローカルスナップショット配信サーバー
const snapshotRoot = spec.snapshotRoot ? resolve(spec.snapshotRoot) : dirname(specPath);
const mhtmlBundles = new Map();
function getMhtmlBundle(pageId) {
    if (!mhtmlBundles.has(pageId)) {
        const filePath = resolve(snapshotRoot, "snapshots", pageId, "page.mhtml");
        if (!existsSync(filePath)) return null;
        mhtmlBundles.set(pageId, buildReplayBundle(filePath, `/mhtml/${encodeURIComponent(pageId)}`));
    }
    return mhtmlBundles.get(pageId);
}

const server = createServer(async (req, res) => {
    try {
        const url = new URL(req.url, "http://127.0.0.1");
        // 1. VOICEVOX (127.0.0.1:50021) へのプロキシ転送と観測（許可エンドポイントのみ固定転送）
        if (url.origin === engineBase.origin) {
            let target = null;
            if (url.pathname === "/version") target = new URL("/version", engineBase);
            else if (url.pathname === "/speakers") target = new URL("/speakers", engineBase);
            else if (url.pathname === "/audio_query") target = new URL("/audio_query", engineBase);
            else if (url.pathname === "/synthesis") target = new URL("/synthesis", engineBase);
            if (!target) return res.writeHead(404).end();
            if (url.pathname === "/audio_query") {
                target.searchParams.set("text", url.searchParams.get("text") ?? "");
                target.searchParams.set("speaker", url.searchParams.get("speaker") ?? String(speakerId));
            } else if (url.pathname === "/synthesis") {
                target.searchParams.set("speaker", url.searchParams.get("speaker") ?? String(speakerId));
                if (url.searchParams.has("enable_interrogative_upspeak")) {
                    target.searchParams.set("enable_interrogative_upspeak", url.searchParams.get("enable_interrogative_upspeak"));
                }
            }
            const method = (url.pathname === "/version" || url.pathname === "/speakers") ? "GET" : "POST";
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const bodyBuf = chunks.length && method === "POST" ? Buffer.concat(chunks) : undefined;
            const t0 = performance.now();
            const upstream = await fetch(target, {
                method,
                headers: method === "POST" ? { "Content-Type": "application/json" } : undefined,
                body: bodyBuf
            });
            const respBuf = Buffer.from(await upstream.arrayBuffer());
            const elapsedMs = Math.round(performance.now() - t0);
            if (activeCapture) {
                if (url.pathname === "/audio_query") {
                    const text = url.searchParams.get("text") ?? "";
                    let parsed = null;
                    try { parsed = JSON.parse(respBuf.toString("utf8")); } catch {}
                    activeCapture.audioQueries.push({
                        text,
                        status: upstream.status,
                        ms: elapsedMs,
                        kana: parsed?.kana ?? "",
                        phrases: parsed?.accent_phrases?.length ?? 0
                    });
                } else if (url.pathname === "/synthesis" && upstream.ok) {
                    const wav = measureWavSilence(new Uint8Array(respBuf));
                    activeCapture.syntheses.push({ status: upstream.status, ms: elapsedMs, bytes: respBuf.byteLength, wav });
                }
            }
            res.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") || "application/octet-stream" });
            return res.end(respBuf);
        }

        // 2. MHTML 展開配信 (/mhtml/<pageId>/ および /mhtml/<pageId>/res?u=...)
        if (url.pathname.startsWith("/mhtml/")) {
            const segs = url.pathname.slice("/mhtml/".length).split("/");
            const pageId = decodeURIComponent(segs[0] || "");
            const bundle = getMhtmlBundle(pageId);
            if (!bundle) return res.writeHead(404).end("MHTML Not Found");
            if (segs[1] === "res") {
                const u = url.searchParams.get("u") || "";
                const part = bundle.resources.get(u);
                if (!part) return res.writeHead(404).end();
                res.writeHead(200, { "Content-Type": part.contentType });
                return res.end(part.body);
            }
            res.writeHead(200, { "Content-Type": bundle.contentType });
            return res.end(bundle.html);
        }

        // 3. 実ページ/PDF切り出し画像の等倍表示ページ (/img-wrap/<rel>)
        if (url.pathname.startsWith("/img-wrap/")) {
            const rel = decodeURIComponent(url.pathname.slice("/img-wrap/".length)).replace(/^\/+/, "");
            const full = resolve(snapshotRoot, rel);
            if (!full.startsWith(snapshotRoot) || !existsSync(full)) return res.writeHead(404).end();
            const html = `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#fff"><img id="target" src="/snap/${encodeURI(rel)}" style="display:block;margin:0;border:0"></body>`;
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            return res.end(html);
        }

        // 4. ローカルスナップショット配信 (/snap/<relpath>)
        if (url.pathname.startsWith("/snap/")) {
            const rel = decodeURIComponent(url.pathname.slice("/snap/".length)).replace(/^\/+/, "");
            const full = resolve(snapshotRoot, rel);
            if (!full.startsWith(snapshotRoot) || !existsSync(full)) {
                return res.writeHead(404).end("Not Found");
            }
            const ext = extname(full).toLowerCase();
            res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
            return res.end(readFileSync(full));
        }

        res.writeHead(404).end();
    } catch (err) {
        res.writeHead(502).end(String(err?.message || err));
    }
});

async function waitUntil(check, label, timeoutMs = 70000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const val = await check();
        if (val) return val;
        await new Promise(r => setTimeout(r, 40));
    }
    throw new Error(`Timeout waiting for ${label}`);
}

await new Promise(r => server.listen(0, "127.0.0.1", r));
const serverPort = server.address().port;

let browser;
const results = [];

try {
    // Chrome で 127.0.0.1:50021 (VOICEVOX) への通信を確実に観測プロキシ経由にするため、
    // --proxy-server と --proxy-bypass-list=<-loopback> を併用する（test-illustrated-region-browser.mjs と同じ実証済み方式）。
    browser = await chromium.launchPersistentContext("", {
        executablePath: chromeExecutable,
        headless: false,
        ignoreDefaultArgs: ["--disable-extensions"],
        viewport: { width: 1280, height: 860 },
        deviceScaleFactor: 1,
        args: [
            ...(headed ? [] : ["--headless=new"]),
            "--enable-unsafe-extension-debugging",
            "--window-size=1320,960",
            "--autoplay-policy=no-user-gesture-required",
            "--mute-audio",
            "--lang=ja-JP",
            `--proxy-server=http://127.0.0.1:${serverPort}`,
            "--proxy-bypass-list=<-loopback>"
        ]
    });

    const browserCdp = await browser.browser().newBrowserCDPSession();
    const { id: extId } = await browserCdp.send("Extensions.loadUnpacked", { path: extPath });
    await browserCdp.detach();

    // Service Worker 起動確認と観測フックの仕掛け
    const wake = await browser.newPage();
    await wake.goto(`chrome-extension://${extId}/options.html`);
    await wake.evaluate(async ({ speakerId, speedScale }) => {
        await chrome.storage.local.set({
            speakerId,
            speedScale,
            pitchScale: 0,
            intonationScale: 1,
            volumeScale: 1.0,
            pauseLengthScale: 1,
            synthesisMode: "normal"
        });
        await chrome.runtime.sendMessage({ type: "CHECK_CONNECTION" });
    }, { speakerId, speedScale });
    await wake.close();

    const sw = browser.serviceWorkers()[0] || await browser.waitForEvent("serviceworker");
    await sw.evaluate(() => {
        globalThis.__evalEvents = [];
        chrome.runtime.onMessage.addListener((message) => {
            if (!message || !message.type) return;
            const watched = [
                "BEGIN_REGION", "CAPTURE_OCR_REGION", "GENERATE_VOICE",
                "ENQUEUE_TEXTS",
                "OCR_PROGRESS", "OCR_COMPLETE",
                "PLAYBACK_PREPARING", "PLAYBACK_STARTED", "PLAYBACK_ENDED",
                "PLAYBACK_STOPPED", "PLAYBACK_ERROR", "PLAYBACK_START_FAILED"
            ];
            if (watched.includes(message.type)) {
                globalThis.__evalEvents.push({
                    t: performance.now(),
                    type: message.type,
                    text: typeof message.text === "string" ? message.text : undefined,
                    texts: Array.isArray(message.texts) ? message.texts : undefined,
                    error: message.error,
                    hasMixed: !!message.mixed,
                    gridOnly: !!message.mixed?.gridOnly,
                    mixedImages: message.mixed?.images?.length ?? 0,
                    mixedParts: message.mixed?.parts
                });
            }
        });
    });

    const page = await browser.newPage();
    const pageCdp = await browser.newCDPSession(page);
    await pageCdp.send("Performance.enable");

    let lastLoadedTarget = null;
    let lastViewportKey = null;

    for (const item of cases) {
        const vp = item.viewport || { width: 1280, height: 860 };
        const zoom = item.zoom || 1.0;
        const scrollY = item.scrollY || 0;
        const scrollX = item.scrollX || 0;
        const targetUrl = item.mhtmlPageId
            ? `http://127.0.0.1:${serverPort}/mhtml/${encodeURIComponent(item.mhtmlPageId)}/`
            : item.imageWrapRel
            ? `http://127.0.0.1:${serverPort}/img-wrap/${item.imageWrapRel.replace(/\\/g, "/")}`
            : item.snapshotRel
            ? `http://127.0.0.1:${serverPort}/snap/${item.snapshotRel.replace(/\\/g, "/")}`
            : item.url;

        const vpKey = `${vp.width}x${vp.height}`;
        if (vpKey !== lastViewportKey) {
            await page.setViewportSize(vp);
            lastViewportKey = vpKey;
        }
        if (targetUrl !== lastLoadedTarget || item.reload) {
            await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
            await page.waitForLoadState("networkidle", { timeout: 2000 }).catch(() => {});
            await page.waitForTimeout(250);
            lastLoadedTarget = targetUrl;
        }

        // ズームとスクロールを設定（targetSelector / anchorSelector / anchorText があればその位置へ合わせる）
        await page.evaluate(({ zoom, scrollX, scrollY, targetSelector, anchorSelector, anchorText }) => {
            document.documentElement.style.zoom = zoom === 1 ? "" : String(zoom);
            const focusSel = targetSelector || anchorSelector;
            if (focusSel) {
                const el = document.querySelector(focusSel);
                if (el) { el.scrollIntoView({ block: "center", inline: "center" }); return; }
            }
            if (anchorText) {
                const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
                let n;
                while ((n = walker.nextNode())) {
                    if (n.nodeValue && n.nodeValue.includes(anchorText)) {
                        n.parentElement?.scrollIntoView({ block: "center" });
                        return;
                    }
                }
            }
            window.scrollTo(scrollX, scrollY);
        }, { zoom, scrollX, scrollY, targetSelector: item.targetSelector || null, anchorSelector: item.anchorSelector || null, anchorText: item.anchorText || null });
        await page.waitForTimeout(250);

        // 前の再生・未終了オーバーレイがあれば正規停止経路で必ずリセットする
        const hasOverlay = await page.locator("#vvradio-ocr-host").count();
        if (hasOverlay > 0) {
            await page.keyboard.press("Escape").catch(() => {});
            await page.waitForTimeout(80);
        }
        await sw.evaluate(async (u) => {
            globalThis.__evalEvents.length = 0;
            const tabs = await chrome.tabs.query({});
            const tab = tabs.find(t => t.url === u) || tabs.find(t => t.active);
            if (tab?.id != null) {
                try { await invalidatePendingOcr?.(tab.id); } catch {}
                try { await stopAllForTab?.(tab.id); } catch {}
            }
            try { await setPlaybackOwner?.(null); } catch {}
            try { await stopOffscreenAudioIfPresent?.(); } catch {}
            globalThis.__evalEvents.length = 0;
        }, page.url());
        await page.waitForTimeout(100);

        // 選択範囲の座標計算（targetSelector 優先、次いで固定 rect、selector、anchorText）
        let rect = item.rect;
        if (item.targetSelector) {
            const box = await page.evaluate(({ s1, s2, zoom }) => {
                const e1 = document.querySelector(s1);
                if (!e1) return null;
                const e2 = s2 ? document.querySelector(s2) : e1;
                if (!e2) return null;
                e1.scrollIntoView({ block: "center", inline: "center" });
                const r1 = e1.getBoundingClientRect();
                const r2 = e2.getBoundingClientRect();
                // CSS zoom が html に掛かっている場合、getBoundingClientRect は視覚(CSSビューポート)座標を返す。
                // 画面外に大きくはみ出す場合だけ微調整する。
                const left = Math.floor(Math.min(r1.left, r2.left));
                const top = Math.floor(Math.min(r1.top, r2.top));
                const right = Math.ceil(Math.max(r1.right, r2.right));
                const bottom = Math.ceil(Math.max(r1.bottom, r2.bottom));
                return { x: left, y: top, width: Math.max(16, right - left), height: Math.max(16, bottom - top) };
            }, { s1: item.targetSelector, s2: item.endSelector || null, zoom });
            if (box) {
                const d = item.rectDelta || { dx: 0, dy: 0, dw: 0, dh: 0 };
                rect = {
                    x: Math.max(1, box.x + (d.dx || 0)),
                    y: Math.max(1, box.y + (d.dy || 0)),
                    width: Math.max(16, box.width + (d.dw || 0)),
                    height: Math.max(16, box.height + (d.dh || 0))
                };
            }
        }
        if (!rect && item.selector) {
            const box = await page.locator(item.selector).first().boundingBox();
            if (!box) {
                results.push({ id: item.id, pageId: item.pageId, error: `Selector not found: ${item.selector}` });
                continue;
            }
            const pad = item.pad || { l: 0, t: 0, r: 0, b: 0 };
            rect = {
                x: Math.max(1, Math.round(box.x + (pad.l || 0))),
                y: Math.max(1, Math.round(box.y + (pad.t || 0))),
                width: Math.max(16, Math.round(box.width + (pad.r || 0) - (pad.l || 0))),
                height: Math.max(16, Math.round(box.height + (pad.b || 0) - (pad.t || 0)))
            };
        } else if (!rect && item.anchorText) {
            const box = await page.evaluate((t) => {
                const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
                let n;
                while ((n = walker.nextNode())) {
                    if (n.nodeValue && n.nodeValue.includes(t)) {
                        let el = n.parentElement;
                        while (el && el.getBoundingClientRect().width < 60 && el.parentElement) el = el.parentElement;
                        const r = el.getBoundingClientRect();
                        return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
                    }
                }
                return null;
            }, item.anchorText);
            if (!box) {
                results.push({ id: item.id, pageId: item.pageId, error: `AnchorText not found: ${item.anchorText}` });
                continue;
            }
            const pad = item.pad || { l: 0, t: 0, r: 0, b: 0 };
            rect = {
                x: Math.max(1, box.x + (pad.l || 0)),
                y: Math.max(1, box.y + (pad.t || 0)),
                width: Math.max(16, box.width + (pad.r || 0) - (pad.l || 0)),
                height: Math.max(16, box.height + (pad.b || 0) - (pad.t || 0))
            };
        }

        // 選択範囲の画面スクリーンショットの SHA-256 を記録（前後比較の同一入力保証）
        let cropSha256 = null;
        try {
            const clip = {
                x: Math.max(0, Math.min(rect.x, vp.width - 2)),
                y: Math.max(0, Math.min(rect.y, vp.height - 2)),
                width: Math.max(1, Math.min(rect.width, vp.width - Math.max(0, rect.x))),
                height: Math.max(1, Math.min(rect.height, vp.height - Math.max(0, rect.y)))
            };
            const png = await page.screenshot({ clip });
            cropSha256 = createHash("sha256").update(png).digest("hex").slice(0, 16);
        } catch {}

        // ブラウザ応答性・パフォーマンス計測開始
        const perfBefore = await pageCdp.send("Performance.getMetrics");
        const metricVal = (list, name) => list.metrics.find(m => m.name === name)?.value ?? 0;

        await page.evaluate(() => {
            window.__evalPulse = { maxGap: 0, gaps: [], last: performance.now() };
            window.__evalPulseTimer = setInterval(() => {
                const now = performance.now();
                const g = now - window.__evalPulse.last;
                window.__evalPulse.last = now;
                if (g > window.__evalPulse.maxGap) window.__evalPulse.maxGap = g;
                window.__evalPulse.gaps.push(g);
            }, 10);
        });

        activeCapture = { audioQueries: [], syntheses: [] };
        const startedAt = performance.now();
        let errorMsg = null;

        try {
            await page.bringToFront();
            const mode = item.mode || "region-drag";

            if (mode === "region-drag") {
                const tabId = await sw.evaluate(async (u) => {
                    globalThis.__evalEvents.length = 0;
                    const tabs = await chrome.tabs.query({});
                    const tab = tabs.find(t => t.url === u) || tabs.find(t => t.active);
                    await startCaptureOcr(tab);
                    return tab.id;
                }, page.url());

                await page.locator("#vvradio-ocr-host").waitFor({ state: "attached", timeout: 10000 });
                const x0 = Math.max(1, Math.min(rect.x, vp.width - 2));
                const y0 = Math.max(1, Math.min(rect.y, vp.height - 2));
                const x1 = Math.max(x0 + 14, Math.min(rect.x + rect.width, vp.width - 1));
                const y1 = Math.max(y0 + 14, Math.min(rect.y + rect.height, vp.height - 1));
                await page.mouse.move(x0, y0);
                await page.mouse.down();
                await page.mouse.move(x1, y1, { steps: 6 });
                await page.mouse.up();
            } else if (mode === "text-selection") {
                await pageCdp.send("Page.bringToFront");
                await page.bringToFront();
                await page.mouse.click(2, 2);
                const nthMatch = String(item.selector || "").match(/^(.*)\s+>>\s+nth=(\d+)$/);
                const cssSel = nthMatch ? nthMatch[1].trim() : item.selector;
                const nthIdx = nthMatch ? Number(nthMatch[2]) : 0;
                const hasFocus = await page.evaluate(({ sel, nth, startOffset, endOffset }) => {
                    const el = document.querySelectorAll(sel)[nth];
                    if (!el) throw new Error(`selection element not found: ${sel}[${nth}]`);
                    const r = document.createRange();
                    if (Number.isInteger(startOffset) && Number.isInteger(endOffset)) {
                        r.setStart(el, startOffset);
                        r.setEnd(el, endOffset);
                    } else {
                        r.selectNodeContents(el);
                    }
                    const s = window.getSelection();
                    s.removeAllRanges();
                    s.addRange(r);
                    window.focus();
                    return document.hasFocus();
                }, { sel: cssSel, nth: nthIdx, startOffset: item.startOffset, endOffset: item.endOffset });
                if (!hasFocus) await pageCdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
                await sw.evaluate(async (u) => {
                    globalThis.__evalEvents.length = 0;
                    const tabs = await chrome.tabs.query({});
                    const tab = tabs.find(t => t.url === u) || tabs.find(t => t.active);
                    await dispatchToggleReading(tab.id);
                }, page.url());
            }

            // 認識完了（OCR_COMPLETE または GENERATE_VOICE）を待機
            const firstDone = await waitUntil(async () => {
                const evs = await sw.evaluate(() => globalThis.__evalEvents);
                return evs.find(e => e.type === "OCR_COMPLETE" || e.type === "GENERATE_VOICE" || e.type === "PLAYBACK_ERROR");
            }, `${item.id} recognition`, 65000);

            const recognitionMs = Math.round(performance.now() - startedAt);
            const expectsEmpty = !item.expectedVariants || item.expectedVariants.every(v => v.length === 0);

            let ttfaMs = null;
            if (!expectsEmpty && !firstDone.error) {
                const playEv = await waitUntil(async () => {
                    const evs = await sw.evaluate(() => globalThis.__evalEvents);
                    return evs.find(e => e.type === "PLAYBACK_STARTED" || e.type === "PLAYBACK_ERROR" || e.type === "PLAYBACK_START_FAILED");
                }, `${item.id} playback start`, 45000);
                if (playEv.type === "PLAYBACK_STARTED") {
                    ttfaMs = Math.round(performance.now() - startedAt);
                    if (!skipPlaybackEnd) {
                        await waitUntil(async () => {
                            const evs = await sw.evaluate(() => globalThis.__evalEvents);
                            return evs.find(e => e.type === "PLAYBACK_ENDED" || e.type === "PLAYBACK_ERROR");
                        }, `${item.id} playback end`, 90000);
                    } else {
                        // 実WAV境界無音を計測するため、最大2件（1件のみなら1件）の synthesis 完了まで短時間待つ
                        const want = Math.min(2, Math.max(1, activeCapture.audioQueries.length));
                        const deadline = Date.now() + 1800;
                        while (Date.now() < deadline && activeCapture.syntheses.length < want) {
                            const ended = await sw.evaluate(() => globalThis.__evalEvents.some(e => e.type === "PLAYBACK_ENDED"));
                            if (ended) break;
                            await page.waitForTimeout(50);
                        }
                    }
                }
            } else {
                await page.waitForTimeout(400);
            }

            const events = await sw.evaluate(() => globalThis.__evalEvents.slice());
            const pulse = await page.evaluate(() => {
                clearInterval(window.__evalPulseTimer);
                return { maxTimerGapMs: Math.round(window.__evalPulse.maxGap * 10) / 10 };
            });
            const perfAfter = await pageCdp.send("Performance.getMetrics");

            // 停止して次のケースへクリーンに移る
            await sw.evaluate(async (u) => {
                const tabs = await chrome.tabs.query({});
                const tab = tabs.find(t => t.url === u) || tabs.find(t => t.active);
                if (tab?.id != null) {
                    try { await stopAllForTab?.(tab.id); } catch {}
                }
                try { await setPlaybackOwner?.(null); } catch {}
                try { await stopOffscreenAudioIfPresent?.(); } catch {}
            }, page.url());

            const ocrEv = events.find(e => e.type === "OCR_COMPLETE");
            const genEv = events.find(e => e.type === "GENERATE_VOICE");
            const capEv = events.find(e => e.type === "CAPTURE_OCR_REGION");
            const route = capEv
                ? (capEv.hasMixed ? (capEv.gridOnly ? "mixed-gridOnly" : "mixed-dom+img") : "ocr-full")
                : (genEv ? "dom-only" : "none");

            const rawProducedText = ocrEv?.text ?? genEv?.text ?? "";
            // 括弧候補確認の二次 audio_query（同じ文に対する重複送信）を除き、実際に合成対象となる主クエリ列を抽出
            // 注: offscreen-audio.js は括弧ありのとき元テキストと括弧なし候補の2回 audio_query を呼ぶため、
            // 実際のチャンク列は rawProducedText から background-speech.js の splitText で算出するか、
            // または synthesis 回数と照合する。ここでは audioQueries の生ログと、splitText 相当のチャンク両方を残す。
            const rawQueries = activeCapture.audioQueries;
            // 括弧あり元テキスト直後の「括弧除去候補」を除外して実発話チャンク列を復元
            const dedupedQueries = [];
            for (let i = 0; i < rawQueries.length; i++) {
                const cur = rawQueries[i];
                const prev = dedupedQueries.at(-1);
                if (prev && /[「」『』（）()【】［］\[\]]/.test(prev.text)
                    && !/[「」『』（）()【】［］\[\]]/.test(cur.text)
                    && prev.text.replace(/[「」『』（）()【】［］\[\]、\s]/g, "") === cur.text.replace(/[、\s]/g, "")) {
                    // 括弧除去後の採用クエリ情報（kana）で上書き
                    prev.kanaUsed = cur.kana;
                    continue;
                }
                dedupedQueries.push({ ...cur, kanaUsed: cur.kana });
            }

            const enqEv = events.find(e => e.type === "ENQUEUE_TEXTS" && Array.isArray(e.texts));
            // repeatGroup キャッシュにより同一文言の2回目以降は /audio_query を省略してキャッシュWAVを再生する。
            // 実際に再生されるチャンク列は SW→Offscreen の ENQUEUE_TEXTS（無ければ splitText(rawProducedText) または dedupedQueries）を使う。
            const swChunks = enqEv?.texts
                || (rawProducedText ? await sw.evaluate((t) => (typeof splitText === "function" ? splitText(t) : null), rawProducedText).catch(() => null) : null);
            const actualChunks = swChunks?.length
                ? swChunks
                : (dedupedQueries.length
                    ? dedupedQueries.map(q => q.text)
                    : (rawProducedText ? rawProducedText.split(/\n+/).map(s => s.trim()).filter(Boolean) : []));
            // キャッシュ再利用された繰り返しチャンクも含め、実音声と同じ順のモーラ列を再構築する
            const kanaByText = new Map();
            for (const q of dedupedQueries) {
                if (!kanaByText.has(q.text)) kanaByText.set(q.text, (q.kanaUsed || q.kana || "").replace(/['_/、。！？\s]/g, ""));
            }
            const actualMora = actualChunks.map(t => kanaByText.get(t) ?? "").join("")
                || dedupedQueries.map(q => (q.kanaUsed || q.kana || "").replace(/['_/、。！？\s]/g, "")).join("");

            let expectedMora = "";
            if (item.expectedVariants?.length) {
                const units = Array.isArray(item.expectedVariants[0])
                    ? item.expectedVariants[0] : item.expectedVariants;
                const moraParts = [];
                let buf = "";
                const flushBuf = async () => {
                    if (!buf) return;
                    moraParts.push(await fetchExpectedMora(buf));
                    buf = "";
                };
                for (const u of units) {
                    const seg = String(u || "").trim();
                    if (!seg) continue;
                    if (buf.length + seg.length + 1 > 200) await flushBuf();
                    if (seg.length > 200) {
                        for (let i = 0; i < seg.length; i += 200) {
                            moraParts.push(await fetchExpectedMora(seg.slice(i, i + 200)));
                        }
                    } else {
                        buf = buf ? `${buf}。${seg}` : seg;
                    }
                }
                await flushBuf();
                expectedMora = moraParts.join("");
            }

            const score = item.expectedVariants
                ? evaluateCase({
                    expectedVariants: item.expectedVariants,
                    actualChunks,
                    forbiddenTexts: item.forbiddenTexts || [],
                    columnIds: item.columnIds || null,
                    wavMetrics: activeCapture.syntheses.map(s => s.wav).filter(Boolean),
                    actualMora,
                    expectedMora
                })
                : null;

            const record = {
                id: item.id,
                pageId: item.pageId,
                field: item.field,
                split: item.split || "dev",
                category: item.category || "general",
                evalAxis: item.evalAxis || "generalization",
                ambiguity: item.ambiguity || "clear",
                mode,
                zoom,
                viewport: vp,
                scrollY,
                rect,
                cropSha256,
                route,
                recognitionMs,
                ttfaMs,
                maxTimerGapMs: pulse.maxTimerGapMs,
                heapUsedMB: Math.round((metricVal(perfAfter, "JSHeapUsedSize") / 1048576) * 100) / 100,
                taskDurationMs: Math.round((metricVal(perfAfter, "TaskDuration") - metricVal(perfBefore, "TaskDuration")) * 1000),
                rawProducedText,
                actualChunks,
                audioQueryCount: rawQueries.length,
                synthesisCount: activeCapture.syntheses.length,
                error: ocrEv?.error || events.find(e => e.type === "PLAYBACK_ERROR")?.error || null,
                score
            };
            results.push(record);
            if (results.length % 20 === 0) {
                writeFileSync(outPath + ".partial", JSON.stringify({ partialCount: results.length, results }, null, 2));
            }
            const cerStr = score ? `CER=${(score.cer * 100).toFixed(1)}% omit=${(score.omissionRate * 100).toFixed(1)}% ord=${(score.orderAccuracy * 100).toFixed(0)}% brkF1=${(score.boundaryF1 * 100).toFixed(0)}%` : "unscored";
            console.log(`[${record.route}] ${item.id} (${item.category}) ${cerStr} rec=${recognitionMs}ms ttfa=${ttfaMs ?? "-"}ms`);
        } catch (err) {
            errorMsg = err?.message || String(err);
            await page.evaluate(() => { try { clearInterval(window.__evalPulseTimer); } catch {} }).catch(() => {});
            results.push({
                id: item.id, pageId: item.pageId, field: item.field, split: item.split || "dev",
                category: item.category || "general", evalAxis: item.evalAxis || "generalization",
                ambiguity: item.ambiguity || "clear", rect, cropSha256, error: errorMsg
            });
            console.log(`[ERR] ${item.id}: ${errorMsg}`);
        } finally {
            activeCapture = null;
        }
    }
} finally {
    await browser?.close();
    await new Promise(r => server.close(r));
}

// 集計サマリー
const scored = results.filter(r => r.score && r.ambiguity === "clear");
const avg = (arr) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
const pct = (arr, p) => {
    if (!arr.length) return null;
    const s = arr.slice().sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(s.length * p))];
};

const summary = {
    generatedAt: new Date().toISOString(),
    extPath,
    engineVersion,
    speakerId,
    speedScale,
    totalCases: results.length,
    scoredClearCases: scored.length,
    ambiguousCases: results.filter(r => r.ambiguity !== "clear").length,
    errorCases: results.filter(r => r.error).length,
    overall: {
        avgCer: avg(scored.map(r => r.score.cer)),
        medianCer: pct(scored.map(r => r.score.cer), 0.5),
        p95Cer: pct(scored.map(r => r.score.cer), 0.95),
        maxCer: pct(scored.map(r => r.score.cer), 1),
        avgOmissionRate: avg(scored.map(r => r.score.omissionRate)),
        avgDuplicationRate: avg(scored.map(r => r.score.duplicationRate)),
        avgContaminationRate: avg(scored.map(r => r.score.contaminationRate)),
        avgOrderAccuracy: avg(scored.map(r => r.score.orderAccuracy)),
        avgBoundaryF1: avg(scored.map(r => r.score.boundaryF1)),
        totalMergedItems: scored.reduce((s, r) => s + r.score.mergedItems, 0),
        totalUnnaturalStops: scored.reduce((s, r) => s + r.score.unnaturalStops, 0),
        totalCrossColumnInterleaves: scored.reduce((s, r) => s + r.score.crossColumnInterleaves, 0),
        avgRecognitionMs: avg(scored.map(r => r.recognitionMs).filter(Number.isFinite)),
        medianRecognitionMs: pct(scored.map(r => r.recognitionMs).filter(Number.isFinite), 0.5),
        avgTtfaMs: avg(scored.map(r => r.ttfaMs).filter(Number.isFinite)),
        maxTimerGapMs: pct(scored.map(r => r.maxTimerGapMs).filter(Number.isFinite), 1)
    }
};

writeFileSync(outPath, JSON.stringify({ summary, results }, null, 2));
console.log("\n===== EVAL SUMMARY =====");
console.log(JSON.stringify(summary.overall, null, 2));
