import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = process.env.OCR_EXTENSION_PATH || fileURLToPath(new URL("../", import.meta.url));
const { chromium } = createRequire(new URL("./ocr-e2e/package.json", import.meta.url))("playwright-core");
const engine = new URL("http://127.0.0.1:50021");
const engineVersion = await (await fetch(new URL("/version", engine))).json();
const fixture = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="430" viewBox="0 0 900 430">',
    '<rect width="900" height="430" fill="#fcfcfc"/>',
    '<rect x="36" y="80" width="828" height="275" rx="28" fill="none" stroke="#303030" stroke-width="2"/>',
    '<rect x="47" y="91" width="806" height="60" rx="9" fill="#303030"/>',
    '<g fill="none" stroke="#111" stroke-width="4">',
    '<ellipse cx="149" cy="214" rx="47" ry="34"/><ellipse cx="149" cy="214" rx="36" ry="25"/>',
    '<path d="M125 225 149 196 174 225 M304 232 349 174 394 232 349 250Z"/>',
    '<ellipse cx="349" cy="215" rx="19" ry="19"/><path d="M328 214h42"/>',
    '<rect x="503" y="178" width="96" height="70" rx="17"/>',
    '<circle cx="528" cy="214" r="9"/><circle cx="551" cy="214" r="9"/><circle cx="574" cy="214" r="9"/>',
    '<path d="M706 243V207L751 176 796 207V243Z M724 231V211H775V231Z M751 211V231"/>',
    '</g>',
    '<g font-family="Yu Gothic, sans-serif" font-weight="bold" font-size="26" text-anchor="middle" fill="#141414">',
    '<text x="450" y="130" font-size="30" fill="white">展示の案内</text>',
    '<text x="149" y="294">入口</text><text x="349" y="294">音声案内</text>',
    '<text x="551" y="294">展示室</text><text x="751" y="294">出口</text>',
    '<text x="37" y="44" font-size="24" text-anchor="start">開館時間は午前九時です。</text>',
    '<text x="37" y="399" font-size="24" text-anchor="start">お帰りの際は足元にご注意ください。</text>',
    '</g></svg>'
].join("");

// Keep the body selectable but bake the label into the pixels. A single
// screenshot fixture cannot exercise the DOM-first path.
const inset = fixture.replace('width="900" height="430" viewBox="0 0 900 430"',
    'width="200" height="150" viewBox="249 160 200 150"');
const mixedText = ["本日の担当者です。", "受付係", "展示係", "音声案内", "以上です。"];
// The second speaker starts slightly higher. Sorting all lines by their
// baselines would interleave the two sentences.
const dialogue = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="760" height="340">',
    '<rect width="760" height="340" fill="#fafafa"/>',
    '<g fill="none" stroke="#55394c" stroke-width="3">',
    '<path d="M120 180Q375 -150 650 180V255H120Z"/>',
    '<circle cx="202" cy="208" r="30"/><circle cx="551" cy="208" r="30"/></g>',
    '<g fill="#523046"><rect x="36" y="86" width="295" height="94" rx="10"/>',
    '<rect x="410" y="77" width="300" height="94" rx="10"/>',
    '<path d="M235 170L256 201L286 170ZM490 160L502 192L532 160Z"/></g>',
    '<g font-family="Yu Gothic, sans-serif" font-size="24" font-weight="bold" fill="white">',
    '<text x="60" y="122">明日の集合場所は</text><text x="60" y="157">どこですか。</text>',
    '<text x="434" y="113">駅の東口に</text><text x="434" y="148">集合しましょう。</text>',
    '<text x="35" y="40" fill="#222">出発の準備です。</text>',
    '<text x="35" y="314" fill="#222">時間を守りましょう。</text></g></svg>'
].join("");
const replies = ["明日の集合場所はどこですか。", "駅の東口に集合しましょう。"];
const conversation = ["出発の準備です。", ...replies, "時間を守りましょう。"];

const headings = "展示の案内、入口、音声案内、展示室、出口";
const bodyBefore = "開館時間は午前九時です。";
const bodyAfter = "お帰りの際は足元にご注意ください。";
const grid = '<svg xmlns="http://www.w3.org/2000/svg" width="520" height="180">'
    + '<rect width="520" height="180" fill="white"/>'
    + '<path d="M10 10H510V170H10Z M10 60H510 M240 10V170" fill="none" stroke="#444" stroke-width="2"/>'
    + '<g font-family="Meiryo" font-size="22">'
    + '<text x="24" y="43">集合場所</text><text x="255" y="43">開始時間</text>'
    + '<text x="24" y="99">市役所の</text><text x="24" y="137">正面玄関</text>'
    + '<text x="255" y="119">午前九時</text></g></svg>';
const gridCells = ["集合場所", "開始時間", "市役所の正面玄関", "午前九時"];
const singleRow = '<svg xmlns="http://www.w3.org/2000/svg" width="530" height="58">'
    + '<rect width="530" height="58" fill="white"/>'
    + '<g font-family="Meiryo" font-size="18">'
    + '<text x="12" y="36">集合場所</text>'
    + '<text x="170" y="24">市役所の</text><text x="170" y="48">正面玄関</text>'
    + '<text x="380" y="36">午前九時</text></g></svg>';
const rowCells = ["集合場所", "市役所の正面玄関", "午前九時"];
const gridWithBody = [bodyBefore, ...gridCells, bodyAfter];
const vertical = '<svg xmlns="http://www.w3.org/2000/svg" width="150" height="430">'
    + '<rect width="150" height="430" fill="white"/>'
    + '<g font-family="Yu Mincho" font-size="29" fill="#111" writing-mode="vertical-rl">'
    + '<text x="105" y="20">今日は朝から晴れです。</text><text x="48" y="20">明日も良い天気です。</text></g></svg>';
function processDiagram(edges) {
    const labels = ["書類確認", "申請受付", "本人確認", "書類保管", "処理完了", "結果通知"];
    const point = i => [95 + (i % 3) * 260, i < 3 ? 55 : 235];
    const frames = labels.map((label, i) => {
        const [x, y] = point(i);
        return `<rect x="${x - 80}" y="${y - 40}" width="160" height="80" fill="none" stroke="black" stroke-width="2"/>`
            + `<text x="${x}" y="${y + 9}" text-anchor="middle">${label}</text>`;
    });
    for (const [a, b] of edges) {
        const [x, y] = point(a), [u, v] = point(b);
        const angle = Math.atan2(v - y, u - x) * 180 / Math.PI, start = y === v ? 86 : 46;
        frames.push(`<path transform="translate(${x} ${y}) rotate(${angle})" d="M${start} 0h88l-16 -10m16 10l-16 10"`
            + ' stroke="black" fill="none" stroke-width="3"/>');
    }
    return frames.join("");
}
const forkEdges = [[1, 0], [1, 2], [0, 3], [2, 5], [3, 4], [5, 4]];
const snakeEdges = [[2, 1], [1, 0], [0, 3], [3, 4], [4, 5]];

const sections = ["受付", "展示", "休憩", "出口"];
const cards = sections.map((label, i) =>
    `<g transform="translate(${10 + i % 2 * 250} ${10 + Math.floor(i / 2) * 110})">
        <rect width="220" height="86" rx="16" stroke="#1576ec" stroke-dasharray="2 2" fill="#ddf2ff"/>
        <g fill="none" stroke="#223344" stroke-width="2">
            <rect x="22" y="18" width="50" height="50"/><circle cx="47" cy="43" r="${10 + i}"/>
        </g><text x="100" y="53">${label}</text></g>`).join("");
const captions = ["入場券を購入する", "展示室を見学する", "出口へ移動する"];
const steps = captions.map((label, i) =>
    `<g transform="translate(${90 + i * 220} 0)" text-anchor="middle">
        <circle cx="0" cy="130" r="54" fill="none" stroke="#145ee0" stroke-width="6"/>
        <rect x="-27" y="103" width="54" height="54" stroke="#222" stroke-width="3" fill="none"/>
        <text y="${i === 1 ? 30 : 225}">${label.slice(0, 4)}</text>
        <text y="${i === 1 ? 60 : 255}">${label.slice(4)}</text></g>`).join("");
const figures = {
    cards: cards + '<path d="M32 230v25h110 M468 230v25H358" fill="none" stroke="#333" stroke-width="2"/><text x="181" y="262">館内案内</text>',
    steps,
    fork: processDiagram(forkEdges),
    reverse: processDiagram(forkEdges.map(([a, b]) => [b, a])),
    snake: processDiagram(snakeEdges),
    graph: '<rect x="36" y="85" width="95" height="55" fill="#5085bf"/><rect x="325" y="20" width="95" height="120" fill="#5085bf"/><path d="M8 140H490" stroke="black"/><text x="30" y="174">前年度</text><text x="320" y="174">今年度</text>',
    flow: '<rect x="9" y="9" width="200" height="166" fill="none" stroke="#333"/><rect x="300" y="9" width="190" height="166" fill="none" stroke="#333"/><path d="M215 90H290l-16 -10m16 10l-16 10" stroke="black" fill="none" stroke-width="3"/><text x="46" y="87">申請書を</text><text x="46" y="119">記入する</text><text x="353" y="103">提出する</text>',
    ui: '<rect width="500" height="48" fill="#e0e8ff"/><text x="18" y="32">通知設定</text><text x="18" y="104">新着情報を</text><text x="18" y="136">通知する</text><text x="350" y="120">有効</text>'
};
const cases = [
    { name: "icons beside labels", grid: "cards", rect: [0, 0, 500, 290], queries: [...sections, "館内案内"] },
    { name: "only top pair", grid: "cards", rect: [4, 6, 490, 104], queries: sections.slice(0, 2) },
    { name: "only left column", grid: "cards", rect: [4, 6, 240, 218], queries: [sections[0], sections[2]] },
    { name: "alternating wrapped captions", grid: "steps", rect: [0, 0, 650, 290], queries: captions },
    { name: "cards between paragraphs", grid: "cards", mixed: true, rect: [0, 0, 800, 710],
        queries: [bodyBefore, ...sections, "館内案内", bodyAfter] },
    { name: "wrapped then centered", grid: "row", rect: [150, 0, 530, 58], queries: rowCells.slice(1) },
    { name: "centered then wrapped", grid: "row", rect: [0, 0, 310, 58], queries: rowCells.slice(0, 2) },
    { name: "bar chart", grid: "graph", rect: [0, 0, 500, 190], queries: ["前年度", "今年度"] },
    { name: "axis labels", grid: "graph", rect: [10, 144, 480, 186], queries: ["前年度", "今年度"] },
    { name: "branch and join", grid: "fork", rect: [0, 0, 710, 290],
        queries: ["申請受付", "書類確認", "本人確認", "書類保管", "結果通知", "処理完了"] },
    { name: "fork only", grid: "fork", rect: [0, 0, 710, 110], queries: ["申請受付", "書類確認", "本人確認"] },
    { name: "reverse flow", grid: "reverse", rect: [0, 0, 710, 290],
        queries: ["処理完了", "書類保管", "結果通知", "書類確認", "本人確認", "申請受付"] },
    { name: "snake", grid: "snake", rect: [0, 0, 710, 290],
        queries: ["本人確認", "申請受付", "書類確認", "書類保管", "処理完了", "結果通知"] },
    { name: "flow", grid: "flow", rect: [0, 0, 500, 190], queries: ["申請書を記入する", "提出する"] },
    { name: "one step", grid: "flow", rect: [19, 52, 198, 139], queries: ["申請書を記入する"] },
    { name: "settings", grid: "ui", rect: [0, 0, 500, 190], queries: ["通知設定", "新着情報を通知する", "有効"] },
    { name: "settings value", grid: "ui", rect: [6, 65, 466, 158], queries: ["新着情報を通知する", "有効"] },
    { name: "single row with wrapped cell", grid: "row", rect: [0, 0, 530, 58],
        text: rowCells.join("\n"), queries: rowCells },
    { name: "short vertical columns", vertical: true, rect: [0, 0, 150, 430],
        text: "今日は朝から晴れです。明日も良い天気です。", queries: ["今日は朝から晴れです。", "明日も良い天気です。"] },
    { name: "multiline grid", grid: true, rect: [0, 0, 520, 180],
        text: gridCells.join("\n"), queries: gridCells },
    { name: "grid between paragraphs", grid: true, mixed: true, rect: [0, 0, 800, 710],
        text: gridWithBody.join("\n"), queries: gridWithBody },
    { name: "open left grid", grid: "left", rect: [0, 0, 520, 180],
        text: gridCells.join("\n"), queries: gridCells },
    { name: "open right grid", grid: "right", rect: [0, 0, 520, 180],
        text: gridCells.join("\n"), queries: gridCells },
    { name: "open grid between paragraphs", grid: "left", mixed: true, rect: [0, 0, 800, 710],
        text: gridWithBody.join("\n"), queries: gridWithBody },
    { name: "panel with margins", rect: [11, 65, 890, 370], text: headings },
    { name: "tight panel at 118%", rect: [29, 74, 875, 359], scale: 1.18, text: headings },
    { name: "one icon and caption", rect: [92, 168, 204, 308], text: "入口" },
    { name: "icon alone", rect: [90, 162, 208, 259], text: "" },
    { name: "panel with surrounding text", rect: [0, 0, 900, 430],
        text: bodyBefore + headings + "、" + bodyAfter, queries: [bodyBefore, headings + "、" + bodyAfter] },
    { name: "embedded caption between DOM blocks", mixed: true, rect: [0, 0, 805, 490],
        text: mixedText.join("\n"), queries: mixedText },
    { name: "offset dialogue with surrounding paragraphs", dialogue: true, rect: [0, 0, 760, 340],
        text: conversation.join(""), queries: conversation },
    { name: "tight offset dialogue at 118%", dialogue: true, rect: [10, 58, 733, 211], scale: 1.18,
        text: replies.join(""), queries: replies },
    { name: "dialogue inside DOM", mixed: true, dialogue: true, rect: [0, 0, 800, 710],
        text: [bodyBefore, conversation.join(""), bodyAfter].join("\n"),
        queries: [bodyBefore, ...conversation, bodyAfter] },
    { name: "nested image description is not visible text", nested: true, rect: [0, 0, 800, 510],
        text: bodyBefore, queries: [bodyBefore] },
    { name: "stop during OCR", rect: [11, 65, 890, 370], stop: true },
    { name: "cancel drag", rect: [11, 65, 890, 370], cancel: true }
];

const audioQueries = [];
const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    try {
        if (url.origin === engine.origin) {
            let target;
            if (url.pathname === "/version") target = new URL("/version", engine);
            if (url.pathname === "/audio_query") target = new URL("/audio_query", engine);
            if (url.pathname === "/synthesis") target = new URL("/synthesis", engine);
            if (!target) return res.writeHead(404).end();
            if (target.pathname === "/audio_query") {
                const text = url.searchParams.get("text") ?? "";
                audioQueries.push(text);
                target.searchParams.set("text", text);
            }
            if (target.pathname !== "/version") {
                target.searchParams.set("speaker", url.searchParams.get("speaker") ?? "1");
            }
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const response = await fetch(target, {
                method: target.pathname === "/version" ? "GET" : "POST",
                headers: { "Content-Type": "application/json" },
                body: chunks.length ? Buffer.concat(chunks) : undefined
            });
            res.writeHead(response.status, { "Content-Type": response.headers.get("content-type") });
            return res.end(Buffer.from(await response.arrayBuffer()));
        }
        if (url.pathname === "/vertical.svg") return res.writeHead(200, { "Content-Type": "image/svg+xml" }).end(vertical);
        if (url.pathname === "/grid.svg") {
            const open = url.searchParams.get("open");
            const size = ["fork", "reverse", "snake", "cards", "steps"].includes(open)
                ? 'width="710" height="290"' : 'width="500" height="190"';
            const svg = Object.hasOwn(figures, open)
                ? '<svg xmlns="http://www.w3.org/2000/svg" ' + size + '>'
                    + '<rect ' + size + ' fill="white"/><g font-family="Meiryo" font-size="24">'
                    + figures[open] + '</g></svg>'
                : open === "row" ? singleRow : open === "left" ? grid.replace("H10Z", "H10")
                : open === "right" ? grid.replace("M10 10H510V170H10Z", "M510 10H10V170H510") : grid;
            return res.writeHead(200, { "Content-Type": "image/svg+xml" }).end(svg);
        }
        if (url.pathname === "/inset.svg") return res.writeHead(200, { "Content-Type": "image/svg+xml" }).end(inset);
        if (url.pathname === "/outer" || url.pathname === "/inner") {
            const src = url.pathname === "/outer" ? "/inner" : "/lesson";
            return res.writeHead(200, { "Content-Type": "text/html" })
                .end('<body style="margin:0"><iframe style="border:0;width:100%;height:100%" src="' + src + '"></iframe>');
        }
        if (url.pathname === "/lesson") {
            return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
                .end('<!doctype html><body style="margin:100px"><p>' + bodyBefore + '</p>'
                    + '<img width="320" height="180" alt="図の中を列車が進んでいます。" src="/drawing.svg"></body>');
        }
        if (url.pathname === "/drawing.svg") {
            return res.writeHead(200, { "Content-Type": "image/svg+xml" })
                .end('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180">'
                    + '<path d="M10 140L180 30H230L310 140Z" fill="#568"/></svg>');
        }
        const diagram = url.searchParams.has("grid") ? "/grid.svg?open=" + encodeURIComponent(url.searchParams.get("grid"))
            : url.searchParams.has("vertical") ? "/vertical.svg"
            : url.searchParams.has("dialogue") ? "/dialogue.svg" : null;
        if (url.pathname === "/mixed" && diagram) {
            return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
                .end('<!doctype html><body style="margin:0;background:#fcfcfc">'
                    + '<p style="position:absolute;top:100px;left:100px">' + bodyBefore + '</p>'
                    + '<img style="position:absolute;top:200px;left:60px" alt="二人が会話をしています。" src="' + diagram + '">'
                    + '<p style="position:absolute;top:600px;left:100px">' + bodyAfter + '</p>');
        }
        if (url.pathname === "/mixed") {
            return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
                .end('<!doctype html><body style="margin:90px;font-size:21px">本日の担当者です。'
                    + '<ul><li>受付係</li><li>展示係</li></ul>'
                    + '<img style="display:block;margin-left:245px" alt="" src="/inset.svg"><p>以上です。</p>');
        }
        if (url.pathname === "/dialogue.svg") return res.writeHead(200, { "Content-Type": "image/svg+xml" }).end(dialogue);
        if (url.pathname === "/fixture.svg") return res.writeHead(200, { "Content-Type": "image/svg+xml" }).end(fixture);
        if (url.pathname === "/fixture") {
            const scale = url.searchParams.get("scale") === "1.18" ? 1.18 : 1;
            const src = diagram || "/fixture.svg";
            const style = 'position:absolute;left:60px;top:65px;transform-origin:top left;transform:scale(' + scale + ')';
            return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
                .end('<!doctype html><body style="margin:0;background:#fcfcfc"><img alt="" style="' + style + '" src="' + src + '">');
        }
        res.writeHead(204).end();
    } catch {
        res.writeHead(502).end();
    }
});

async function until(check, name, ms = 65000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        const result = await check();
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 35));
    }
    throw new Error("Timed out waiting for " + name);
}

let browser;
try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const loadViaCdp = process.env.OCR_LOAD_VIA_CDP === "1";
    const extensionArgs = loadViaCdp ? ["--enable-unsafe-extension-debugging"]
        : ["--disable-extensions-except=" + root, "--load-extension=" + root];
    browser = await chromium.launchPersistentContext("", {
        executablePath: process.env.OCR_CHROMIUM || chromium.executablePath(),
        headless: process.env.OCR_HEADED !== "1",
        ignoreDefaultArgs: loadViaCdp ? ["--disable-extensions", "--mute-audio"] : ["--mute-audio"],
        viewport: { width: 1240, height: 800 },
        deviceScaleFactor: 1,
        args: [...extensionArgs, "--window-size=1260,920", "--autoplay-policy=no-user-gesture-required",
            "--proxy-server=http://127.0.0.1:" + port, "--proxy-bypass-list=<-loopback>"]
    });
    if (loadViaCdp) {
        const cdp = await browser.browser().newBrowserCDPSession();
        const { id } = await cdp.send("Extensions.loadUnpacked", { path: root });
        await cdp.detach();
        const wake = await browser.newPage();
        await wake.goto("chrome-extension://" + id + "/capture.html");
        await wake.evaluate(() => chrome.runtime.sendMessage({ type: "CHECK_CONNECTION" }));
        await wake.close();
    }
    const worker = browser.serviceWorkers()[0] || await browser.waitForEvent("serviceworker");
    await worker.evaluate(async () => {
        globalThis.illustrationTestEvents = [];
        chrome.runtime.onMessage.addListener(message => {
            if (["OCR_PROGRESS", "OCR_COMPLETE", "PLAYBACK_STARTED", "PLAYBACK_ENDED", "PLAYBACK_ERROR"]
                .includes(message.type)) illustrationTestEvents.push(message);
        });
        await chrome.storage.local.set({ speakerId: 1 });
    });
    const readEvent = type => worker.evaluate(type => illustrationTestEvents.find(message => message.type === type), type);
    const page = await browser.newPage();
    for (const sample of cases) {
        sample.text ??= sample.queries?.join("\n");
        const scale = sample.scale ?? 1;
        const url = new URL(sample.nested ? "/outer" : sample.mixed ? "/mixed" : "/fixture", "http://127.0.0.1:" + port);
        url.searchParams.set("scale", scale);
        if (sample.grid) url.searchParams.set("grid", sample.grid);
        if (sample.vertical) url.searchParams.set("vertical", "1");
        if (sample.dialogue) url.searchParams.set("dialogue", "1");
        await page.goto(url.href);
        const lesson = sample.nested ? page.frameLocator("iframe").frameLocator("iframe") : page;
        await lesson.locator("img").evaluate(img => img.decode());
        await page.bringToFront();
        const tabId = await worker.evaluate(async url => {
            illustrationTestEvents.length = 0;
            const tab = (await chrome.tabs.query({})).find(item => item.url === url);
            await startCaptureOcr(tab);
            return tab.id;
        }, page.url());
        audioQueries.length = 0;
        await page.locator("#vvradio-ocr-host").waitFor({ state: "attached" });
        const [x0, y0, x1, y1] = sample.rect;
        await page.mouse.move(60 + x0 * scale, 65 + y0 * scale);
        await page.mouse.down();
        await page.mouse.move(60 + x1 * scale, 65 + y1 * scale, { steps: 6 });
        if (sample.cancel) await page.keyboard.press("Escape");
        const started = performance.now();
        await page.mouse.up();

        if (sample.cancel) {
            await page.locator("#vvradio-ocr-host").waitFor({ state: "detached" });
            await page.waitForTimeout(500);
            assert.equal(await readEvent("OCR_PROGRESS"), undefined);
            assert.equal(await readEvent("OCR_COMPLETE"), undefined);
        } else {
            if (sample.stop) {
                await until(() => readEvent("OCR_PROGRESS"), "OCR progress before stop");
                const result = await worker.evaluate(async id => {
                    const [execution] = await chrome.scripting.executeScript({
                        target: { tabId: id },
                        func: () => chrome.runtime.sendMessage({ type: "STOP_ALL" })
                    });
                    return execution.result;
                }, tabId);
                assert.equal(result.success, true);
            }
            const completed = await until(() => readEvent("OCR_COMPLETE"), sample.name + " OCR");
            assert.equal(completed.text ?? "", sample.stop ? headings : sample.text, sample.name);
            if (sample.text) {
                await until(() => readEvent("PLAYBACK_ENDED"), sample.name + " playback");
                assert.ok(await readEvent("PLAYBACK_STARTED"));
            } else {
                await page.waitForTimeout(400);
                assert.equal(await readEvent("PLAYBACK_STARTED"), undefined);
            }
        }
        assert.deepEqual(audioQueries, sample.queries ?? (sample.text ? [sample.text] : []), sample.name);
        console.log(sample.name + ": passed (" + Math.round(performance.now() - started) + " ms)");
    }
    console.log("VOICEVOX " + engineVersion + ": drag, OCR input and playback checked");
} finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
}
