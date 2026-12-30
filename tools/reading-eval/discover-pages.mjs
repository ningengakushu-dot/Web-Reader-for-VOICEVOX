// 一般公開されている多様な日本語Webページを自律探索・スキャンし、
// コンテンツ特性（本文・複数カラム・縦書き・各種表・結合セル・SVG・Canvas・図表画像・PDFリンク）を
// 実Chromeで計測してカタログ JSON を生成するスクリプト。
// 第三者コンテンツ（画像・HTML本文等）はリポジトリ外のローカルキャッシュへ保存し、公開リポジトリへ同梱しない。
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromeExecutable as chromePath, chromium } from "./deps.mjs";
const rawOutDir = process.argv[2] || process.env.READING_EVAL_CACHE;
if (!rawOutDir) {
    console.error("Usage: node tools/reading-eval/discover-pages.mjs <outDir> [--full] (or set READING_EVAL_CACHE)");
    process.exit(1);
}
const outDir = resolve(rawOutDir);
const mode = process.argv.includes("--full") ? "full" : "pilot";
mkdirSync(outDir, { recursive: true });

// 12分野・30サイト以上・60ページ超の候補リスト（split: "dev" | "holdout" をサイト単位で分離）
// 同じドメイン・共通テンプレートは必ず同一 split に割り当て、リークを防ぐ。
const CANDIDATES = [
    // === 1. 官公庁・自治体 ===
    { id: "gov-jma-alert", domain: "jma.go.jp", field: "官公庁", split: "dev", pilot: true,
      url: "https://www.jma.go.jp/jma/kishou/know/bosai/alertlevel.html", note: "警戒レベル表・図解・色付きヘッダー" },
    { id: "gov-jma-shindo", domain: "jma.go.jp", field: "官公庁", split: "dev",
      url: "https://www.jma.go.jp/jma/kishou/know/shindo/index.html", note: "震度階級解説・図表" },
    { id: "gov-jma-kaisetsu", domain: "jma.go.jp", field: "官公庁", split: "dev",
      url: "https://www.jma.go.jp/jma/kishou/know/faq/faq1.html", note: "気象FAQ・箇条書き・表" },
    { id: "gov-digital-myna", domain: "digital.go.jp", field: "官公庁", split: "dev", pilot: true,
      url: "https://www.digital.go.jp/policies/mynumber", note: "マイナンバー制度・構造化レイアウト・PDFリンク" },
    { id: "gov-digital-faq", domain: "digital.go.jp", field: "官公庁", split: "dev",
      url: "https://www.digital.go.jp/policies/mynumber/faq-doc", note: "FAQ・箇条書き・手続き表" },
    { id: "gov-nta-taxrate", domain: "nta.go.jp", field: "官公庁", split: "dev",
      url: "https://www.nta.go.jp/taxes/shiraberu/taxanswer/shotoku/2260.htm", note: "所得税率速算表・数値・記号" },
    { id: "gov-nta-deduction", domain: "nta.go.jp", field: "官公庁", split: "dev",
      url: "https://www.nta.go.jp/taxes/shiraberu/taxanswer/shotoku/1199.htm", note: "基礎控除表・注釈" },
    { id: "gov-caa-food", domain: "caa.go.jp", field: "官公庁", split: "holdout",
      url: "https://www.caa.go.jp/policies/policy/food_labeling/food_labeling_act/", note: "食品表示法・表・PDF" },
    { id: "gov-mhlw-roudou", domain: "mhlw.go.jp", field: "官公庁", split: "holdout",
      url: "https://www.mhlw.go.jp/stf/seisakunitsuite/bunya/koyou_roudou/roudoukijun/roudouzikan/index.html", note: "労働時間制度・図表・PDF" },

    // === 2. 大学・教育・公的研究機関 ===
    { id: "edu-ipa-10threats", domain: "ipa.go.jp", field: "教育・研究", split: "dev", pilot: true,
      url: "https://www.ipa.go.jp/security/10threats/10threats2025.html", note: "情報セキュリティ10大脅威・表・PDF・図解" },
    { id: "edu-ipa-sec", domain: "ipa.go.jp", field: "教育・研究", split: "dev",
      url: "https://www.ipa.go.jp/security/guide/sme/about.html", note: "中小企業セキュリティガイドライン・図解・PDF" },
    { id: "edu-utokyo-data", domain: "u-tokyo.ac.jp", field: "教育・研究", split: "dev",
      url: "https://www.u-tokyo.ac.jp/ja/about/overview/index.html", note: "東京大学概要・カード・表" },
    { id: "edu-nii-about", domain: "nii.ac.jp", field: "教育・研究", split: "dev",
      url: "https://www.nii.ac.jp/about/overview/", note: "国立情報学研究所・組織・図表" },
    { id: "edu-kyotou-about", domain: "kyoto-u.ac.jp", field: "教育・研究", split: "holdout",
      url: "https://www.kyoto-u.ac.jp/ja/about/foundation", note: "京都大学・理念・構成" },
    { id: "edu-ouj-about", domain: "ouj.ac.jp", field: "教育・研究", split: "holdout",
      url: "https://www.ouj.ac.jp/about/ouj/", note: "放送大学・仕組み図解・表" },

    // === 3. 技術解説・開発者ドキュメント ===
    { id: "tech-mdn-grid", domain: "developer.mozilla.org", field: "技術解説", split: "dev", pilot: true,
      url: "https://developer.mozilla.org/ja/docs/Web/CSS/CSS_grid_layout/Basic_concepts", note: "CSS Grid解説・図・コード・複数カラムUI" },
    { id: "tech-mdn-table", domain: "developer.mozilla.org", field: "技術解説", split: "dev",
      url: "https://developer.mozilla.org/ja/docs/Web/HTML/Element/table", note: "HTML Table仕様・日英混在・表" },
    { id: "tech-mdn-svg", domain: "developer.mozilla.org", field: "技術解説", split: "dev",
      url: "https://developer.mozilla.org/ja/docs/Web/SVG/Tutorial/Basic_Shapes", note: "SVG基本図形・インラインSVG・コード" },
    { id: "tech-mdn-writing", domain: "developer.mozilla.org", field: "技術解説", split: "dev",
      url: "https://developer.mozilla.org/ja/docs/Web/CSS/writing-mode", note: "縦書きwriting-mode解説・縦書きデモ" },
    { id: "tech-python-types", domain: "docs.python.org", field: "技術解説", split: "dev",
      url: "https://docs.python.org/ja/3/library/stdtypes.html", note: "Python組み込み型・複雑な仕様表・コード" },
    { id: "tech-python-ds", domain: "docs.python.org", field: "技術解説", split: "dev",
      url: "https://docs.python.org/ja/3/tutorial/datastructures.html", note: "データ構造・箇条書き・コード・記号" },
    { id: "tech-w3c-jlreq", domain: "w3.org", field: "技術解説", split: "dev", pilot: true,
      url: "https://www.w3.org/TR/jlreq/ja/", note: "W3C日本語組版要件・縦書き/横書き図版・注釈・ルビ・表" },
    { id: "tech-github-actions", domain: "docs.github.com", field: "技術解説", split: "holdout",
      url: "https://docs.github.com/ja/actions/about-github-actions/understanding-github-actions", note: "GitHub Actions図解・本文・箇条書き" },
    { id: "tech-github-git", domain: "docs.github.com", field: "技術解説", split: "holdout",
      url: "https://docs.github.com/ja/get-started/using-git/about-git", note: "Git解説・コード・日英混在" },

    // === 4. 百科事典・リファレンス（結合セル表・SVG相関図/階層図・フローチャート） ===
    { id: "ref-wiki-pref", domain: "ja.wikipedia.org", field: "百科事典", split: "dev", pilot: true,
      url: "https://ja.wikipedia.org/wiki/%E6%97%A5%E6%9C%AC%E3%81%AE%E9%83%BD%E9%81%93%E5%BA%9C%E7%9C%8C%E3%81%AE%E4%BA%BA%E5%8F%A3%E4%B8%80%E8%A6%A7", note: "結合ヘッダー多列数値表・ソート表・脚注" },
    { id: "ref-wiki-osi", domain: "ja.wikipedia.org", field: "百科事典", split: "dev", pilot: true,
      url: "https://ja.wikipedia.org/wiki/OSI%E5%8F%82%E7%85%A7%E3%83%A2%E3%83%87%E3%83%AB", note: "rowspan/colspan結合セル表・階層構造" },
    { id: "ref-wiki-flow", domain: "ja.wikipedia.org", field: "百科事典", split: "dev",
      url: "https://ja.wikipedia.org/wiki/%E3%83%95%E3%83%AD%E3%83%BC%E3%83%81%E3%83%A3%E3%83%BC%E3%83%88", note: "フローチャート画像・記号一覧表" },
    { id: "ref-wiki-http", domain: "ja.wikipedia.org", field: "百科事典", split: "dev",
      url: "https://ja.wikipedia.org/wiki/HTTP%E3%82%B9%E3%83%86%E3%83%BC%E3%82%BF%E3%82%B9%E3%82%B3%E3%83%BC%E3%83%89", note: "定義リスト・英数字記号・コード番号" },
    { id: "ref-wiki-tate", domain: "ja.wikipedia.org", field: "百科事典", split: "dev",
      url: "https://ja.wikipedia.org/wiki/%E7%B8%A6%E6%9B%B8%E3%81%8D%E3%81%A8%E6%A8%AA%E6%9B%B8%E3%81%8D", note: "縦書き図版・キャプション・本文混在" },
    { id: "ref-wiki-gov", domain: "ja.wikipedia.org", field: "百科事典", split: "dev",
      url: "https://ja.wikipedia.org/wiki/%E6%97%A5%E6%9C%AC%E3%81%AE%E8%A1%8C%E6%94%BF%E6%A9%9F%E9%96%A2", note: "行政機構図・階層リスト・表" },

    // === 5. ニュース・報道（複数カラム・写真キャプション・箇条書き） ===
    { id: "news-nhk-top", domain: "www3.nhk.or.jp", field: "ニュース", split: "dev",
      url: "https://www3.nhk.or.jp/news/", note: "NHKニュース・複数カラム・リスト・見出し" },
    { id: "news-pcwatch", domain: "pc.watch.impress.co.jp", field: "ニュース", split: "dev",
      url: "https://pc.watch.impress.co.jp/", note: "ITニュース・複数カラム・カード・画像キャプション" },
    { id: "news-itmedia", domain: "itmedia.co.jp", field: "ニュース", split: "holdout",
      url: "https://www.itmedia.co.jp/news/", note: "ITmediaニュース・複数カラム・ランキング" },
    { id: "news-gigazine", domain: "gigazine.net", field: "ニュース", split: "holdout",
      url: "https://gigazine.net/", note: "GIGAZINE・カードグリッド・画像混在" },

    // === 6. 文学・縦書き・ルビ ===
    { id: "lit-aozora-rashomon", domain: "aozora.gr.jp", field: "文学・縦書き", split: "dev", pilot: true,
      url: "https://www.aozora.gr.jp/cards/000879/files/127_15260.html", note: "羅生門・ルビ<ruby>・旧字・ダッシュ" },
    { id: "lit-aozora-melos", domain: "aozora.gr.jp", field: "文学・縦書き", split: "dev",
      url: "https://www.aozora.gr.jp/cards/000035/files/1567_14913.html", note: "走れメロス・ルビ・会話括弧・長文" },
    { id: "lit-aozora-neko", domain: "aozora.gr.jp", field: "文学・縦書き", split: "dev",
      url: "https://www.aozora.gr.jp/cards/000148/files/789_14547.html", note: "吾輩は猫である・ルビ・長大DOM" },
    { id: "lit-tategaki-web", domain: "tategaki.github.io", field: "文学・縦書き", split: "holdout",
      url: "https://tategaki.github.io/", note: "縦書きWebレイアウト実ページ・縦書きDOM" },

    // === 7. 企業・料金比較・クラウド構成 ===
    { id: "corp-jpost-fee", domain: "post.japanpost.jp", field: "企業・料金", split: "dev", pilot: true,
      url: "https://www.post.japanpost.jp/send/fee/kokunai/one_two.html", note: "日本郵便料金表・結合セル・サイズイラスト" },
    { id: "corp-jpost-compare", domain: "post.japanpost.jp", field: "企業・料金", split: "dev",
      url: "https://www.post.japanpost.jp/service/standard/one_price.html", note: "サービス比較表・アイコン・注釈" },
    { id: "corp-aws-s3", domain: "aws.amazon.com", field: "企業・料金", split: "dev", pilot: true,
      url: "https://aws.amazon.com/jp/s3/storage-classes/", note: "AWS S3比較表・数値記号(%, >=, 日数)・複数列" },
    { id: "corp-sakura-rs", domain: "rs.sakura.ad.jp", field: "企業・料金", split: "dev",
      url: "https://rs.sakura.ad.jp/plan/", note: "さくらレンタルサーバ料金比較表・カードUI" },
    { id: "corp-kintone-price", domain: "kintone.cybozu.co.jp", field: "企業・料金", split: "holdout",
      url: "https://kintone.cybozu.co.jp/price/", note: "kintone料金比較表・アイコン・注釈" },

    // === 8. EC・製品仕様 ===
    { id: "ec-nintendo-cmp", domain: "nintendo.com", field: "EC・製品仕様", split: "dev",
      url: "https://www.nintendo.com/jp/hardware/switch/compare/index.html", note: "Switch仕様比較表・画像＋スペック" },
    { id: "ec-sony-hp", domain: "sony.jp", field: "EC・製品仕様", split: "dev",
      url: "https://www.sony.jp/headphone/lineup/", note: "製品ラインナップ比較・アイコン・スペック" },
    { id: "ec-buffalo-wifi", domain: "buffalo.jp", field: "EC・製品仕様", split: "holdout",
      url: "https://www.buffalo.jp/contents/topics/knowledge/wi-fi-standard/", note: "Wi-Fi規格比較表・図解・数値単位" },

    // === 9. マニュアル・サポート・FAQ ===
    { id: "man-mozilla-kb", domain: "support.mozilla.org", field: "マニュアル", split: "dev",
      url: "https://support.mozilla.org/ja/kb/keyboard-shortcuts-perform-firefox-tasks-quickly", note: "ショートカット一覧表・記号・キー表記" },
    { id: "man-google-chrome", domain: "support.google.com", field: "マニュアル", split: "dev",
      url: "https://support.google.com/chrome/answer/95414?hl=ja", note: "Chromeヘルプ・手順リスト・アコーディオン" },
    { id: "man-ms-win", domain: "support.microsoft.com", field: "マニュアル", split: "holdout",
      url: "https://support.microsoft.com/ja-jp/windows/windows-%E3%81%AE%E3%82%AD%E3%83%BC%E3%83%9C%E3%83%BC%E3%83%89-%E3%82%B7%E3%83%A7%E3%83%BC%E3%83%88%E3%82%AB%E3%83%83%E3%83%88-dcc61a57-8ff0-cffe-9796-cb9706c75eec", note: "Windowsショートカット表・大量表" },

    // === 10. 統計・白書・グラフ・チャート ===
    { id: "stat-jinsui", domain: "stat.go.jp", field: "統計・グラフ", split: "dev", pilot: true,
      url: "https://www.stat.go.jp/data/jinsui/new.html", note: "人口推計・統計グラフ画像・表・PDFリンク" },
    { id: "stat-cpi", domain: "stat.go.jp", field: "統計・グラフ", split: "dev",
      url: "https://www.stat.go.jp/data/cpi/sokuhou/tsuki/index-z.html", note: "消費者物価指数・グラフ画像・数値表" },
    { id: "stat-boj-a01", domain: "boj.or.jp", field: "統計・グラフ", split: "dev",
      url: "https://www.boj.or.jp/about/education/oshiete/outline/a01.htm", note: "日本銀行・金融の仕組み図解・相関図" },
    { id: "stat-boj-f01", domain: "boj.or.jp", field: "統計・グラフ", split: "dev",
      url: "https://www.boj.or.jp/about/education/oshiete/seisaku/b01.htm", note: "金融政策の仕組み・矢印図・フロー図" },
    { id: "stat-chartjs-bar", domain: "chartjs.org", field: "統計・グラフ", split: "dev", pilot: true,
      url: "https://www.chartjs.org/docs/latest/samples/bar/vertical.html", note: "Canvas棒グラフ・凡例・軸目盛り" },
    { id: "stat-echarts-line", domain: "echarts.apache.org", field: "統計・グラフ", split: "dev",
      url: "https://echarts.apache.org/examples/en/editor.html?c=line-stack", note: "Canvas/SVG折れ線グラフ・凡例" },
    { id: "stat-enecho", domain: "enecho.meti.go.jp", field: "統計・グラフ", split: "holdout",
      url: "https://www.enecho.meti.go.jp/about/whitepaper/", note: "エネルギー白書・図表・グラフ・PDF" },

    // === 11. 交通・医療・法律 ===
    { id: "life-ganjoho", domain: "ganjoho.jp", field: "医療・交通・法律", split: "dev",
      url: "https://ganjoho.jp/reg_stat/statistics/stat/summary.html", note: "がん統計・グラフ画像・多列表・注釈" },
    { id: "life-courts-minji", domain: "courts.go.jp", field: "医療・交通・法律", split: "dev",
      url: "https://www.courts.go.jp/saiban/syurui/syurui_minzi/minzi_04_02_01/index.html", note: "民事裁判手続き・フロー図・解説" },
    { id: "life-jreast-fare", domain: "jreast.co.jp", field: "医療・交通・法律", split: "holdout",
      url: "https://www.jreast.co.jp/kippu/02.html", note: "JR運賃表・区間表・注釈" },
    { id: "life-jaf-qa", domain: "jaf.or.jp", field: "医療・交通・法律", split: "holdout",
      url: "https://jaf.or.jp/common/kuruma-qa/category-drive/subcategory-rule/faq119", note: "交通ルール図解・吹き出し・イラスト" }
];

const targets = mode === "full" ? CANDIDATES : CANDIDATES.filter(c => c.pilot);

const browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: ["--lang=ja-JP"]
});

const catalog = [];
const discoveredPdfs = [];

try {
    const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
        locale: "ja-JP",
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    });
    const page = await context.newPage();

    let consecutiveNetErrors = 0;
    for (const item of targets) {
        const started = Date.now();
        try {
            const resp = await page.goto(item.url, { waitUntil: "domcontentloaded", timeout: 25000 });
            consecutiveNetErrors = 0;
            await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
            await page.waitForTimeout(800);
            const status = resp?.status() ?? 0;
            const info = await page.evaluate(() => {
                const title = document.title;
                const textLen = (document.body?.innerText || "").replace(/\s/g, "").length;
                const tables = [...document.querySelectorAll("table")].map(t => {
                    const r = t.getBoundingClientRect();
                    const cells = t.querySelectorAll("td,th");
                    const merged = [...cells].some(c => (c.colSpan || 1) > 1 || (c.rowSpan || 1) > 1);
                    return { w: Math.round(r.width), h: Math.round(r.height), cells: cells.length, merged };
                }).filter(t => t.w >= 120 && t.h >= 40);
                const svgs = [...document.querySelectorAll("svg")].map(s => {
                    const r = s.getBoundingClientRect();
                    const texts = s.querySelectorAll("text,tspan").length;
                    return { w: Math.round(r.width), h: Math.round(r.height), texts };
                }).filter(s => s.w >= 80 && s.h >= 50);
                const canvases = [...document.querySelectorAll("canvas")].map(c => {
                    const r = c.getBoundingClientRect();
                    return { w: Math.round(r.width), h: Math.round(r.height) };
                }).filter(c => c.w >= 80 && c.h >= 50);
                const imgs = [...document.querySelectorAll("img")].map(img => {
                    const r = img.getBoundingClientRect();
                    return { w: Math.round(r.width), h: Math.round(r.height), nw: img.naturalWidth, nh: img.naturalHeight,
                        alt: (img.alt || "").slice(0, 60), src: (img.currentSrc || img.src || "").slice(0, 120) };
                }).filter(i => i.w >= 180 && i.h >= 80 && i.nw > 0);
                const rubies = document.querySelectorAll("ruby").length;
                let verticalNodes = 0;
                for (const el of document.querySelectorAll("body, main, article, section, div, p")) {
                    const wm = getComputedStyle(el).writingMode;
                    if (wm && wm.startsWith("vertical")) { verticalNodes++; break; }
                }
                // 複数カラム検出（可視段落/ブロックの左端X座標クラスタ）
                const lefts = [];
                for (const el of document.querySelectorAll("p, li, td, th, h1, h2, h3, article, aside")) {
                    const r = el.getBoundingClientRect();
                    if (r.width >= 80 && r.height >= 14 && r.top >= 0 && r.top < 2500) {
                        lefts.push(Math.round(r.left / 80) * 80);
                    }
                }
                const distinctCols = new Set(lefts).size;
                const pdfs = [...document.querySelectorAll('a[href$=".pdf"], a[href*=".pdf?"]')]
                    .map(a => ({ href: a.href, text: (a.innerText || "").trim().slice(0, 60) }))
                    .filter(p => /^https?:/i.test(p.href))
                    .slice(0, 5);
                return {
                    title, textLen,
                    tableCount: tables.length,
                    mergedTableCount: tables.filter(t => t.merged).length,
                    svgCount: svgs.length,
                    svgWithTextCount: svgs.filter(s => s.texts > 0).length,
                    canvasCount: canvases.length,
                    largeImgCount: imgs.length,
                    sampleImgs: imgs.slice(0, 4),
                    rubies, verticalNodes, distinctCols, pdfs
                };
            });
            const entry = {
                ...item,
                ok: status >= 200 && status < 400 && info.textLen > 100,
                status,
                finalUrl: page.url(),
                ms: Date.now() - started,
                ...info
            };
            catalog.push(entry);
            for (const p of info.pdfs) {
                discoveredPdfs.push({ fromId: item.id, field: "PDF文書", domain: item.domain, split: item.split, ...p });
            }
            console.log(`[${entry.ok ? "OK" : "NG"} ${status}] ${item.id} (${item.field}/${item.split}) txt=${info.textLen} tbl=${info.tableCount}(m=${info.mergedTableCount}) svg=${info.svgCount}(t=${info.svgWithTextCount}) cvs=${info.canvasCount} img=${info.largeImgCount} ruby=${info.rubies} vert=${info.verticalNodes} pdf=${info.pdfs.length}`);
        } catch (err) {
            const firstLine = err.message.split("\n")[0];
            catalog.push({ ...item, ok: false, error: firstLine, ms: Date.now() - started });
            console.log(`[ERR] ${item.id}: ${firstLine}`);
            if (/ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_REFUSED|ERR_ADDRESS_UNREACHABLE/.test(firstLine)) {
                consecutiveNetErrors++;
                if (consecutiveNetErrors >= 2 && catalog.every(c => !c.ok)) {
                    console.error("Network unreachable; aborting discovery early.");
                    process.exitCode = 2;
                    break;
                }
            }
        }
    }
} finally {
    await browser.close();
}

const outPath = resolve(outDir, `discovered-${mode}.json`);
writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), mode, catalog, discoveredPdfs }, null, 2));
console.log(`\nSaved ${catalog.length} pages (${catalog.filter(c => c.ok).length} OK, ${discoveredPdfs.length} PDFs) -> ${outPath}`);
