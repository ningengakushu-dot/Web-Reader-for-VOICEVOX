import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const baselineIndex = process.argv.indexOf("--baseline");
const baselineRef = baselineIndex >= 0 ? process.argv[baselineIndex + 1] : null;

function findChrome() {
    const candidates = [
        process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe"),
        process.env["PROGRAMFILES(X86)"]
            && join(process.env["PROGRAMFILES(X86)"], "Google", "Chrome", "Application", "chrome.exe"),
        process.env.LOCALAPPDATA
            && join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    ].filter(Boolean);
    for (const candidate of candidates) {
        try {
            execFileSync(candidate, ["--version"], { stdio: "ignore" });
            return candidate;
        } catch {
            // 次の候補を試す
        }
    }
    throw new Error("Google Chrome が見つかりません");
}

function escapeScript(source) {
    return source.replace(/<\/script/gi, "<\\/script");
}

const { chromium } = createRequire(new URL("./ocr-e2e/package.json", import.meta.url))("playwright-core");

async function runDomCase(chrome, source, name) {
    const html = `<!doctype html>
<meta charset="utf-8">
<style>
  body { margin: 0; font: 16px sans-serif; }
  #selected { position: relative; z-index: 2; width: 520px; margin: 16px; background: white; }
  #load { margin-top: 300px; }
  p { margin: 2px 0; }
</style>
<div id="selected">
  <p>精度確認用の文章一。</p>
  <p aria-hidden="true">読み上げてはいけない隠し文章。</p>
  <p>精度確認用の文章二。</p>
</div>
<div id="load"></div>
<script type="module">
${escapeScript(source)}

  const load = document.getElementById("load");
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < 12000; i++) {
    const p = document.createElement("p");
    p.textContent = "選択範囲外の負荷確認用文章 " + i;
    fragment.appendChild(p);
  }
  load.appendChild(fragment);

  // 初回レイアウトのコストはDOM抽出そのものではないため、計測開始前に確定させる。
  const box = document.getElementById("selected").getBoundingClientRect();
  // 初回描画待ちが yield 中に入り、走査を止めた間だけで250msを超えた。
  // レイアウト確定だけでなく描画の機会を挟んでから実時計で測る。
  await document.fonts.ready;
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  let pulseCount = 0;
  let maxPulseGapMs = 0;
  let lastPulse = performance.now();
  const pulse = setInterval(() => {
    const now = performance.now();
    maxPulseGapMs = Math.max(maxPulseGapMs, now - lastPulse);
    lastPulse = now;
    pulseCount++;
  }, 1);

  const started = performance.now();
  const result = await Promise.resolve(VVRadioDomText.collectRegionText({
    x: box.left,
    y: box.top,
    width: box.width,
    height: box.height
  }));
  const elapsedMs = performance.now() - started;
  maxPulseGapMs = Math.max(maxPulseGapMs, performance.now() - lastPulse);
  clearInterval(pulse);

  const report = {
    ok: result.ok,
    text: result.text,
    chars: result.chars,
    elapsedMs,
    pulseCount,
    maxPulseGapMs
  };
  const pre = document.createElement("pre");
  pre.id = "result";
  pre.textContent = JSON.stringify(report);
  document.body.replaceChildren(pre);
</script>`;
    // 仮想時計では同期処理中に performance.now() が進まず、時間分割自体が無効になる。
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    try {
        const page = await browser.newPage();
        page.on("pageerror", error => console.error(name, error));
        await page.setContent(html);
        return JSON.parse(await page.locator("#result").textContent({ timeout: 60000 }));
    } finally {
        await browser.close();
    }
}

async function testAudioBackpressure() {
    const source = readFileSync(join(root, "offscreen.js"), "utf8");
    let listener = null;
    let synthesisRequests = 0;
    let createdUrls = 0;
    let revokedUrls = 0;
    const audioInstances = [];

    class MockAudio {
        constructor(url) {
            this.url = url;
            this.onended = null;
            this.onerror = null;
            audioInstances.push(this);
        }
        play() { return Promise.resolve(); }
        pause() {}
        removeAttribute() {}
        load() {}
    }

    const context = vm.createContext({
        console,
        setTimeout,
        clearTimeout,
        Audio: MockAudio,
        URL: {
            createObjectURL() {
                createdUrls++;
                return `blob:test-${createdUrls}`;
            },
            revokeObjectURL() {
                revokedUrls++;
            }
        },
        chrome: {
            runtime: {
                id: "test-extension",
                onMessage: {
                    addListener(fn) { listener = fn; }
                },
                sendMessage() { return Promise.resolve(); }
            }
        },
        createOcrWorkerPool() {
            return {
                get() { return Promise.resolve(); },
                terminate() {}
            };
        },
        createPrimaryOcrProgressTracker() {
            return { reset() {}, update() { return null; } };
        },
        cropToOcrCanvas() {},
        recognizeWithOrientation() {},
        withOcrTimeout() {},
        cleanForSpeech(value) { return value; },
        normalizeOcrText(value) { return value; },
        OCR_RECOGNIZE_TIMEOUT_MS: 60000,
        OCR_WORKER_IDLE_RELEASE_MS: 300000,
        VOICEVOX_BASE_URL: "http://127.0.0.1:50021",
        VOICEVOX_FETCH_TIMEOUT_MS: 15000,
        VOICEVOX_SYNTHESIS_TIMEOUT_MS: 60000,
        async readJsonResponseWithLimit(response) { return response.json(); },
        async readBlobResponseWithLimit(response) { return response.blob(); },
        async fetchWithTimeout(url) {
            if (url.includes("/audio_query")) {
                // 1件 = 音声10秒相当（先読みの秒数上限が効くことを確かめる）
                return {
                    ok: true,
                    async json() {
                        return { prePhonemeLength: 0.1, postPhonemeLength: 0.1,
                            accent_phrases: [{ moras: [{ vowel_length: 9.8, consonant_length: 0 }] }] };
                    }
                };
            }
            synthesisRequests++;
            return {
                ok: true,
                async blob() { return {}; }
            };
        }
    });
    vm.runInContext(source, context, { filename: "offscreen.js" });
    assert.equal(typeof listener, "function", "offscreen のメッセージリスナーが登録される");

    listener({
        target: "offscreen",
        type: "ENQUEUE_TEXTS",
        texts: Array.from({ length: 10 }, (_, i) => `文章${i}`),
        settings: {
            speakerId: 1,
            speedScale: 1,
            pitchScale: 0,
            intonationScale: 1,
            volumeScale: 1,
            pauseLengthScale: 1
        }
    }, { id: "test-extension" }, () => {});

    await new Promise((resolve) => setTimeout(resolve, 30));
    // 再生中1件＋完成済み音声が45秒分（10秒×5件）に達したら、それ以上は合成しない
    assert.equal(synthesisRequests, 6, "先読みは完成済み音声の秒数上限（45秒）で止まる");
    assert.equal(audioInstances.length, 1, "先頭の音声だけを再生する");

    audioInstances[0].onended();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(synthesisRequests, 7, "再生が進んで空きができたら次の1件を合成する");
    assert.equal(audioInstances.length, 2, "次の音声へ途切れず進む");

    listener({ target: "offscreen", type: "STOP_AUDIO" },
        { id: "test-extension" }, () => {});
    assert.ok(revokedUrls >= 7, "停止時に再生中・待機中のBlob URLを解放する");
}

const chrome = findChrome();
const currentSource = readFileSync(join(root, "dom-text.js"), "utf8");
const current = await runDomCase(chrome, currentSource, "current");
assert.equal(current.ok, true);
assert.equal(current.text, "精度確認用の文章一。\n精度確認用の文章二。");
assert.ok(current.pulseCount > 0, "長いDOM抽出中もブラウザへ処理を返す");
assert.ok(current.maxPulseGapMs < 250,
    `タイマーの実行間隔が長すぎます: ${current.maxPulseGapMs.toFixed(1)}ms`);

if (baselineRef) {
    const baselineSource = execFileSync(
        "git", ["show", `${baselineRef}:dom-text.js`],
        { cwd: root, encoding: "utf8", maxBuffer: 2 * 1024 * 1024 }
    );
    const baseline = await runDomCase(chrome, baselineSource, "baseline");
    assert.equal(current.text, baseline.text, "変更前後で抽出テキストが一致する");
    assert.equal(current.chars, baseline.chars, "変更前後で抽出文字数が一致する");
    console.log(JSON.stringify({ baseline, current }, null, 2));
} else {
    console.log(JSON.stringify({ current }, null, 2));
}

await testAudioBackpressure();
console.log("reading performance tests: OK");
