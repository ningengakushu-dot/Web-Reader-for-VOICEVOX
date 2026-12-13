// 選択範囲から「ページが持っている文字データ」を直接取り出す経路（Tier 0）。
//
// 通常のWebページでは、読み上げたい文字は最初からテキストとしてDOMに存在する。
// それを一度ピクセルへ落として画像認識で復元するのは、情報を捨ててから復元する
// のと同じで、精度・速度の両面で不利になる。ここでは選択矩形をDOMのRangeへ
// 逆引きして、文字を文字のまま取り出す。
//
// 取り出せない領域（画像内の文字・canvas描画・closedなShadow DOM・
// クロスオリジンiframe）だけが、従来のOCR経路へ回る。
//
// このファイルは chrome.* API を一切使わない純粋なDOM処理にしてある
// （拡張機能の外でも同じコードを実行して検証できるようにするため）。
//
// content.js と同じく、再注入で最上位の const が衝突しないよう全体を IIFE で包み、
// globalThis 経由でのみ公開する。
(() => {

// 選択範囲内でこの文字数を下回る場合はテキストが取れなかったとみなし、OCRへ回す。
// 「画像だけを選択した」場合に、周囲のわずかな文字だけを読み上げてしまうのを防ぐ。
const DOM_TEXT_MIN_CHARS = 8;

// 行矩形と選択矩形の重なりがこの割合以上なら、その行は丸ごと選択されたとみなす。
// これ未満かつ極小でもない場合のみ、文字単位の切り出しを行う（コストを局所化する）。
const DOM_TEXT_FULL_LINE_RATIO = 0.98;
const DOM_TEXT_EMPTY_LINE_RATIO = 0.02;

// 文字単位の切り出しを行う上限。これを超える長さのテキストノードが境界に
// かかった場合は、行単位の判定（重なり50%以上なら採用）で妥協する。
const DOM_TEXT_CHAR_CLIP_MAX = 600;

// クロスオリジンiframeが選択範囲のこの割合以上を占める場合、
// 中身を読めないためTier 0を諦めてOCRへ回す。
const DOM_TEXT_FOREIGN_FRAME_RATIO = 0.25;

// 画像が選択範囲を占める割合がこれ以上で、かつ文字の占める面積が
// 画像面積の 1/4 に満たない場合は「画像を読ませたい選択」とみなしてOCRへ回す。
// 実測した実サイト10件の最大は 42%（楽天）で、いずれもこの条件には該当しない。
const DOM_TEXT_IMAGE_DOMINANT_RATIO = 0.5;
const DOM_TEXT_IMAGE_VS_TEXT_RATIO = 4;

// DOM走査がこの時間以上メインスレッドを使い続けたら、いったんブラウザへ処理を返す。
// 判定処理や走査順は変えず、長いページでも描画・入力・ブラウザの応答確認を
// 処理できるようにする。短いページでは一度も yield しないため従来の速度を保てる。
const DOM_TEXT_WORK_SLICE_MS = 12;
const DOM_TEXT_CHAR_YIELD_STEP = 32;

// 画像の代替テキストを読むのは、その画像がこの割合以上選択範囲に入っているときだけ。
const DOM_TEXT_LABEL_MIN_INSIDE_RATIO = 0.6;

// 読み上げ対象にしないタグ
const DOM_TEXT_SKIP_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TITLE", "META", "LINK",
    "SVG", "CANVAS", "AUDIO", "VIDEO", "IFRAME", "OBJECT", "EMBED"
]);

// 段落の区切りとして扱うブロック要素。この境界で「間」を入れる。
const DOM_TEXT_BLOCK_TAGS = new Set([
    "P", "DIV", "SECTION", "ARTICLE", "ASIDE", "HEADER", "FOOTER", "MAIN", "NAV",
    "H1", "H2", "H3", "H4", "H5", "H6", "LI", "TD", "TH", "TR", "DT", "DD",
    "BLOCKQUOTE", "PRE", "FIGCAPTION", "FIGURE", "FORM", "UL", "OL", "DL",
    "TABLE", "ADDRESS", "HR", "BR"
]);

function workNow() {
    return globalThis.performance && typeof globalThis.performance.now === "function"
        ? globalThis.performance.now()
        : Date.now();
}

function createWorkContext() {
    return {
        // getComputedStyle と overflow の切り取り枠はレイアウト情報の読み出しを伴うため、
        // 1回の抽出内だけキャッシュする。呼び出しごとに独立させ、非同期走査が
        // 重なっても別の抽出結果を壊さないようにする。
        styleCache: new Map(),
        clipBoxCache: new Map(),
        sliceStarted: workNow()
    };
}

function shouldYieldWork(context) {
    return workNow() - context.sliceStarted >= DOM_TEXT_WORK_SLICE_MS;
}

async function yieldWork(context) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    context.sliceStarted = workNow();
}

function cachedStyle(el, context) {
    let style = context.styleCache.get(el);
    if (style === undefined) {
        const view = el.ownerDocument.defaultView;
        style = view ? view.getComputedStyle(el) : null;
        context.styleCache.set(el, style);
    }
    return style;
}

// TreeWalker で現在のノードの部分木を飛ばして次へ進む。
// nextSibling() は次の兄弟が無いとき現在位置を動かさないため、
// そのまま nextNode() を呼ぶと飛ばしたはずの子へ降りてしまう。
function skipSubtree(walker) {
    const next = walker.nextSibling();
    if (next) return next;
    while (walker.parentNode()) {
        const sibling = walker.nextSibling();
        if (sibling) return sibling;
    }
    return null;
}

function rectIntersectionArea(a, b) {
    const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return w > 0 && h > 0 ? w * h : 0;
}

function rectArea(r) {
    return Math.max(0, r.width) * Math.max(0, r.height);
}

// その要素が選択範囲に「しっかり入っている」か。
// 代替テキストは要素全体を表す文言なので、端に少し掛かっただけで採用すると
// 範囲外の内容を丸ごと読み上げることになる。
function isMostlyInside(box, sel, overlap) {
    const area = rectArea(box);
    if (area <= 0) return false;
    return overlap / area >= DOM_TEXT_LABEL_MIN_INSIDE_RATIO;
}

// フレームのオフセットを足して、最上位ビューポート座標へ変換する
function offsetRect(rect, offset) {
    if (!offset || (offset.x === 0 && offset.y === 0)) return rect;
    return {
        left: rect.left + offset.x,
        top: rect.top + offset.y,
        right: rect.right + offset.x,
        bottom: rect.bottom + offset.y,
        width: rect.width,
        height: rect.height
    };
}

// 画面には出さず支援技術にだけ読ませる「視覚的隠しテキスト」を見分ける。
// （例: Wikipedia のセクション開閉ボタンに付く「◯◯サブセクションを切り替えます」）
//
// 1px の箱に押し込めて overflow:hidden する／clip で潰す、という定型手法が使われる。
// これらはレイアウト上の矩形が通常サイズのまま残るため、行矩形の大きさでは判別できず、
// 祖先の指定を見る必要がある。本アプリは「画面で見えている範囲」を読み上げるため、
// 目に見えない補助ラベルは読まない（OCR経路の挙動とも揃う）。
function isVisuallyHiddenText(el, context) {
    let node = el;
    // 定型手法は数階層以内に収まるため、遡る範囲を限定してコストを抑える
    for (let depth = 0; node && node.nodeType === 1 && depth < 5; depth++, node = node.parentElement) {
        const style = cachedStyle(node, context);
        if (!style) return false;
        const clip = style.clip || "";
        if (/^rect\(\s*(0px,\s*){3}0px\s*\)$/.test(clip.replace(/\s+/g, " ").trim())) return true;
        const clipPath = style.clipPath || "";
        if (/inset\(\s*(50|100)%/.test(clipPath)) return true;
        if (style.overflow !== "visible") {
            const w = parseFloat(style.width);
            const h = parseFloat(style.height);
            if ((w > 0 && w <= 1) || (h > 0 && h <= 1)) return true;
        }
    }
    return false;
}

// 要素が視覚的に存在しているか。スクリーンリーダーが読まないものは読まない。
function isElementReadable(el, context) {
    if (!el || el.nodeType !== 1) return false;
    if (DOM_TEXT_SKIP_TAGS.has(el.tagName)) return false;
    // aria-hidden の配下は支援技術から隠されている＝読み上げ対象外
    if (typeof el.closest === "function" && el.closest('[aria-hidden="true"]')) return false;
    // checkVisibility は display:none / visibility:hidden / opacity:0 /
    // content-visibility による非表示をまとめて判定できる（Chrome 125+）。
    if (typeof el.checkVisibility === "function") {
        return el.checkVisibility({
            checkOpacity: true,
            checkVisibilityCSS: true,
            contentVisibilityAuto: true
        });
    }
    const style = cachedStyle(el, context);
    if (!style) return true;
    return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0.1;
}

// その要素が背景を塗っているか（＝後ろのものを実際に隠すか）。
function paintsBackground(el, context) {
    // 中身を描画する要素は無条件で隠すとみなす
    if (el.tagName === "IFRAME" || el.tagName === "IMG" || el.tagName === "VIDEO"
        || el.tagName === "CANVAS" || el.tagName === "OBJECT" || el.tagName === "EMBED") {
        return true;
    }
    const style = cachedStyle(el, context);
    if (!style) return true;
    if (style.backgroundImage && style.backgroundImage !== "none") return true;
    const match = /^rgba?\(([^)]+)\)/.exec(style.backgroundColor || "");
    if (!match) return false;
    const parts = match[1].split(",").map((v) => parseFloat(v));
    // rgb(...) は不透明、rgba(...) はアルファで判断する
    return parts.length < 4 || parts[3] > 0.05;
}

// その座標でテキストが実際に見えているかを、重なり全体をたどって判定する。
//
// 最前面の1要素だけを見る方法では判定を誤る。
// - カード全体をリンクにする実装（透明な <a> を重ねる手法）では、透明な要素が
//   最前面に来るため、見えている本文を「覆われている」と誤判定する。
// - 逆に、サンプル閲覧などのライトボックスでは、最前面が透明な当たり判定用の
//   要素だと「覆われていない」と誤判定し、その裏にある別の内容を読み上げてしまう
//   （実機で「Amazonの価格設定と割引について」が読み上げられた原因）。
//
// そこで、手前から順に要素をたどり、自分に到達する前に「背景を塗る要素」が
// あれば覆われているとみなす。透明な要素は何枚あっても素通しにする。
function isTopMostAt(el, x, y, context) {
    const root = el.getRootNode();
    // Shadow DOM 内の要素は、その ShadowRoot 側で判定しないと常にホストが返る
    const picker = root && typeof root.elementsFromPoint === "function" ? root : el.ownerDocument;
    let stack;
    try {
        stack = picker.elementsFromPoint(x, y);
    } catch (e) {
        return true; // 判定できない場合は読む側に倒す
    }
    if (!stack || !stack.length) return false;
    for (const node of stack) {
        // 自分（またはその祖先・子孫）に到達した＝手前に遮るものが無かった
        if (node === el || el.contains(node) || node.contains(el)) return true;
        if (paintsBackground(node, context)) return false;
    }
    // 重なりの中に自分が現れない＝別の階層に隠れている
    return false;
}

// テキストが実際に見えているかを、行ごとに複数点で確かめる。
//
// 折り返した複数行のテキストは、外接矩形の中心が行間の隙間や隣のカードに
// 当たることが多い。そこを1点だけ見て判定すると、覆われてもいないテキストを
// 大量に捨てることになる（実測: note・朝日・NHKの取りこぼしのほぼ全てがこれだった）。
// 行矩形ごとに幅方向の3点を見て、1つでも通れば見えているとみなす。
function isTextVisiblyOnTop(el, lineRects, sel, offset, context) {
    const ox = offset ? offset.x : 0;
    const oy = offset ? offset.y : 0;
    let checked = 0;
    for (const r of lineRects) {
        if (rectIntersectionArea(r, sel) <= 0) continue;
        // 選択範囲と重なっている部分の中でサンプリングする
        const left = Math.max(r.left, sel.left);
        const right = Math.min(r.right, sel.right);
        const top = Math.max(r.top, sel.top);
        const bottom = Math.min(r.bottom, sel.bottom);
        if (right - left < 1 || bottom - top < 1) continue;
        const cy = (top + bottom) / 2 - oy;
        for (const t of [0.25, 0.5, 0.75]) {
            const cx = left + (right - left) * t - ox;
            checked++;
            if (isTopMostAt(el, cx, cy, context)) return true;
        }
        // 行数が多い場合は先頭の数行だけで判断する（コスト抑制）
        if (checked >= 12) break;
    }
    // 一度も判定できなかった（範囲外など）場合は読む側に倒す
    return checked === 0;
}

// 画像・canvas・フレームが実際に見えているかを確かめる。
//
// テキストと違い、これらは1つの矩形しか持たない。選択範囲と重なっている部分を
// 3×3で見て、1点でも手前に出ていれば見えているとみなす。
// この判定を怠ると、ライトボックスや折りたたみの裏に隠れている広告バナーの
// 代替テキストが、そのまま読み上げに混ざる（実機で報告された不具合の原因）。
function isBoxVisiblyOnTop(el, box, sel, offset, context) {
    const ox = offset ? offset.x : 0;
    const oy = offset ? offset.y : 0;
    const left = Math.max(box.left, sel.left);
    const right = Math.min(box.right, sel.right);
    const top = Math.max(box.top, sel.top);
    const bottom = Math.min(box.bottom, sel.bottom);
    if (right - left < 1 || bottom - top < 1) return false;
    for (const ty of [0.25, 0.5, 0.75]) {
        const y = top + (bottom - top) * ty - oy;
        for (const tx of [0.25, 0.5, 0.75]) {
            const x = left + (right - left) * tx - ox;
            if (isTopMostAt(el, x, y, context)) return true;
        }
    }
    return false;
}

// DOMのルビは本文（親文字）だけを読み、読み仮名 rt と表示補助の括弧 rp は読まない。
// 同じ内容を二重に読み上げないためのHTML構造上の処理であり、OCR補正は行わない。
function rubyRoleOf(node) {
    let el = node.parentElement;
    while (el) {
        const tag = el.tagName;
        if (tag === "RT") return "reading";
        if (tag === "RP") return "paren";      // ルビ非対応ブラウザ向けの括弧。常に読まない
        if (tag === "RUBY") return "base";
        el = el.parentElement;
    }
    return null;
}

// 文中の一部として横に並ぶ表示値。これ以外（block / flex / grid / list-item /
// table-cell など）は視覚的に独立した箱なので、段落の切れ目として扱う。
// inline-block は「文の途中に置かれた小さな箱」（強調のバッジ等）にも使われるため、
// 文を割らない側に倒して従来どおりインライン扱いにする。
const DOM_TEXT_INLINE_DISPLAYS = new Set([
    "inline", "inline-block", "inline-flex", "inline-grid", "inline-table",
    "contents", "ruby", "ruby-base", "ruby-text",
    "ruby-base-container", "ruby-text-container"
]);

// 直近のブロック要素。ここが変わったら段落の切れ目とみなす。
//
// タグ名だけで判定すると、SPAN や A を横並びにしたナビゲーション（display:flex の子）で
// 全項目の祖先が同じ NAV になり、「会社概要サービス一覧お問い合わせ採用情報」のように
// 区切り無しで読み上げられていた。同じHTMLを素のテキスト選択で取ると項目ごとに改行が
// 入るので、この経路だけがブラウザ既定より劣っていたことになる。
// flex / grid の子要素は CSS 側で表示値が block へ変わる（blockification）ため、
// 実際の表示値を見ればタグ名の一覧に頼らずに視覚的な箱の切れ目を拾える。
//
// **判定はタグ名と表示値の「和」にする**。表示値だけで決める版も試したが、実ページ
// （ja.wikipedia.org、可視テキスト6441ノード）で境界が **562個減り、増加は0** だった
// ＝これまで分かれていた箇所が融合する方向で、意図と逆だった。和にすると同じページで
// 増減ゼロ（従来と完全一致）のまま、横並びナビだけが項目ごとに分かれる。
// 走査のコストは 6441ノードで 2ms → 8ms（要素ごとの getComputedStyle は context の
// styleCache で1回だけ）。
function blockAncestorOf(node, context) {
    let el = node.parentElement;
    while (el) {
        // 従来のタグ名判定。ここで返る限り境界は減らない
        if (DOM_TEXT_BLOCK_TAGS.has(el.tagName)) return el;
        // タグ名では拾えない「視覚的に独立した箱」（flex/grid の子など）を表示値で拾う。
        // 表示値が取れない（切り離された文書・window が無い）ときは従来どおり素通りする
        const display = context ? cachedStyle(el, context)?.display : null;
        if (display && display !== "none" && !DOM_TEXT_INLINE_DISPLAYS.has(display)) return el;
        el = el.parentElement;
    }
    return null;
}

// 祖先の overflow による切り取りを行矩形に反映する。
//
// 折りたたみ（max-height:0 + overflow:hidden）やカルーセルでは、画面に出ていない
// 文字の行矩形が、はみ出した位置＝別の内容の上に重なって返ってくる。そのまま扱うと
// 「画面に無い文章が読み上げられる」ことになるため、実際に見えている部分だけに絞る。
function clipRectsByAncestorOverflow(rects, el, offset, context) {
    // 同じ親を持つテキストノードが多数あるため、祖先の切り取り枠は覚えておく
    let boxes = context.clipBoxCache.get(el);
    if (!boxes) {
        boxes = [];
        for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
            const style = cachedStyle(node, context);
            if (style && style.overflow && style.overflow !== "visible") {
                boxes.push(offsetRect(node.getBoundingClientRect(), offset));
            }
        }
        context.clipBoxCache.set(el, boxes);
    }
    let clipped = rects;
    for (const box of boxes) {
        if (!clipped.length) break;
        clipped = clipped
            .map((r) => {
                const left = Math.max(r.left, box.left);
                const top = Math.max(r.top, box.top);
                const right = Math.min(r.right, box.right);
                const bottom = Math.min(r.bottom, box.bottom);
                return { left, top, right, bottom, width: right - left, height: bottom - top };
            })
            .filter((r) => r.width > 0.5 && r.height > 0.5);
    }
    return clipped;
}

// テキストノードのうち、選択矩形に入っている部分だけを取り出す。
// 行矩形との重なりで粗く判定し、境界にかかった行だけ文字単位で切り出す。
async function clipTextNode(node, sel, offset, doc, context) {
    const empty = { text: "", lineRects: [] };
    const value = node.nodeValue;
    if (!value || !value.trim()) return empty;

    const range = doc.createRange();
    range.selectNodeContents(node);
    // 大半のテキストノードは選択範囲外にある。まず外接矩形1個だけで安全に
    // 粗判定し、範囲外なら行矩形配列・祖先スタイル・重なり判定を一切行わない。
    // 行のどれかが選択範囲と交差するなら外接矩形も必ず交差するため、
    // 採用対象を落とすことはない（隙間による偽陽性は後段の従来判定で除外する）。
    const bounds = offsetRect(range.getBoundingClientRect(), offset);
    if (rectArea(bounds) <= 0 || rectIntersectionArea(bounds, sel) <= 0) return empty;
    const rawRects = Array.from(range.getClientRects())
        .map((r) => offsetRect(r, offset))
        .filter((r) => rectArea(r) > 0);
    if (!rawRects.length) return empty;

    // 祖先の overflow で切り取られて画面に出ていない部分を落とす。
    // これをしないと、折りたたみやカルーセルの中の見えない文字が
    // 別の内容の上に重なった矩形として拾われてしまう。
    const lineRects = clipRectsByAncestorOverflow(rawRects, node.parentElement, offset, context);
    if (!lineRects.length) return empty;

    let fullyInside = 0;
    let partial = false;
    for (const r of lineRects) {
        const ratio = rectIntersectionArea(r, sel) / rectArea(r);
        if (ratio >= DOM_TEXT_FULL_LINE_RATIO) fullyInside++;
        else if (ratio > DOM_TEXT_EMPTY_LINE_RATIO) partial = true;
    }

    // 全ての行が完全に入っている → そのまま
    if (fullyInside === lineRects.length) return { text: value, lineRects };
    // どの行も掠っていない → 対象外
    if (!fullyInside && !partial) return empty;

    // 境界にかかっている。長すぎる場合は行単位の判定で妥協する
    if (value.length > DOM_TEXT_CHAR_CLIP_MAX) {
        let inside = 0;
        for (const r of lineRects) {
            if (rectIntersectionArea(r, sel) / rectArea(r) >= 0.5) inside++;
        }
        return inside >= lineRects.length / 2 ? { text: value, lineRects } : empty;
    }

    // 文字単位で切り出す。文字の中心が選択範囲に入っているものだけを残す。
    let out = "";
    for (let i = 0; i < value.length; i++) {
        if (i > 0 && i % DOM_TEXT_CHAR_YIELD_STEP === 0 && shouldYieldWork(context)) {
            await yieldWork(context);
        }
        try {
            range.setStart(node, i);
            range.setEnd(node, i + 1);
        } catch (e) {
            break;
        }
        const r = offsetRect(range.getBoundingClientRect(), offset);
        if (rectArea(r) === 0) {
            // 改行・折り返し位置の空白等。前後が採用されていれば残す
            if (out) out += value[i];
            continue;
        }
        const cx = (r.left + r.right) / 2;
        const cy = (r.top + r.bottom) / 2;
        if (cx >= sel.left && cx <= sel.right && cy >= sel.top && cy <= sel.bottom) {
            out += value[i];
        }
    }
    return { text: out, lineRects };
}

// DOMで取得できる代替テキスト。画像内の文字を確認できない場合にも使う。
// alt が空文字の画像は「装飾用」と明示されたものなので読まない（HTML仕様）。
function imageAltOf(el) {
    if (el.tagName === "IMG") {
        const role = el.getAttribute("role");
        if (role === "presentation" || role === "none") return "";
        const label = el.getAttribute("aria-label");
        if (label && label.trim()) return label.trim();
        // alt 属性が存在しない場合と空文字は区別する（空文字＝装飾用）
        if (el.hasAttribute("alt")) return el.getAttribute("alt").trim();
        return "";
    }
    const label = el.getAttribute("aria-label");
    return label && label.trim() ? label.trim() : "";
}

// Keep the position even without alt text. An image can contain a caption
// while covering only a small part of a selection with several paragraphs.
function addMediaUnit(out, box, sel, text, kind) {
    const x = Math.max(box.left, sel.left), y = Math.max(box.top, sel.top);
    const width = Math.min(box.right, sel.right) - x;
    const height = Math.min(box.bottom, sel.bottom) - y;
    const media = width >= 36 && height >= 32 ? { x, y, width, height } : null;
    if (text || media) out.units.push({ text: text || "", rect: box, kind, media });
}

function mixedRegion(units) {
    // Prefer substantial figures over small leading icons, then restore
    // document order before splitting the surrounding paragraphs.
    const candidates = units.filter(unit => unit.media);
    if (!candidates.length) return undefined;
    const selected = new Set(candidates.sort((a, b) => rectArea(b.media) - rectArea(a.media)).slice(0, 4));
    const images = [];
    const parts = [];
    let start = 0;
    for (const [i, unit] of units.entries()) {
        if (!selected.has(unit)) continue;
        parts.push(joinTextUnits(units.slice(start, i)));
        images.push({ rect: unit.media, alt: unit.text });
        start = i + 1;
    }
    parts.push(joinTextUnits(units.slice(start)));
    return { images, parts };
}

/**
 * 画像・フレーム・canvas など「文字として取り出せない要素」を処理する。
 *
 * 面積を out に積み、読める代替テキストがあれば単位として追加する。
 * 同一オリジンの iframe だけは中身をそのまま辿れるので再帰する。
 *
 * @param {Element} el
 * @param {{left:number,top:number,right:number,bottom:number}} sel 選択矩形（最上位ビューポート基準）
 * @param {{x:number,y:number}|null} offset フレームのオフセット
 * @param {{units: object[], foreignArea: number, opaqueArea: number, textArea: number}} out
 * @param {Window} win
 * @param {object} context 抽出ごとのキャッシュと協調スケジューラ
 * @returns {Promise<boolean>} true ならこの要素の部分木をまとめて飛ばす
 */
async function collectFromMediaElement(el, sel, offset, out, win, context) {
    const box = offsetRect(el.getBoundingClientRect(), offset);
    const overlap = rectIntersectionArea(box, sel);
    // 手前が別の要素で塞がれている画像・フレームは、面積も代替テキストも
    // 一切採用しない。ライトボックスや折りたたみの裏にある広告の文言が
    // 読み上げに混入するのを防ぐ（実機で報告された不具合の直接の原因）。
    if (overlap > 0 && !isBoxVisiblyOnTop(el, box, sel, offset, context)) return true;

    if (el.tagName === "IFRAME") {
        if (overlap > 0) {
            let inner = null;
            try {
                inner = el.contentDocument;
            } catch (e) {
                inner = null; // クロスオリジン
            }
            if (inner && inner.body) {
                // 同一オリジンなら中身をそのまま辿れる。
                // 枠線とパディングの分だけ内側の原点がずれる。
                const cs = cachedStyle(el, context) || win.getComputedStyle(el);
                const childOffset = {
                    x: box.left + parseFloat(cs.borderLeftWidth || 0) + parseFloat(cs.paddingLeft || 0),
                    y: box.top + parseFloat(cs.borderTopWidth || 0) + parseFloat(cs.paddingTop || 0)
                };
                await collectFromDocument(inner.body, inner, sel, childOffset, out, context);
            } else if (isElementReadable(el, context) !== false) {
                out.foreignArea += overlap;
            }
        }
        return true;
    }

    if (overlap > 0 && (el.tagName === "CANVAS" || el.tagName === "SVG" || el.tagName === "VIDEO")) {
        // 中身が文字かどうかは分からないので、代替テキストの有無に関わらず
        // 「文字として取り出せていない面積」として数える。
        out.opaqueArea += overlap;
        const label = isMostlyInside(box, sel, overlap) ? imageAltOf(el) : "";
        if (el.tagName === "CANVAS") addMediaUnit(out, box, sel, label, "label");
        else if (label) out.units.push({ text: label, rect: box, kind: "label" });
        return true;
    }

    // 「選択範囲にかからない部分木をまとめて飛ばす」最適化は入れない。
    // 親要素の矩形には、浮動要素や絶対配置の子孫が含まれないことがあり
    // （実測: Wikipedia の infobox が丸ごと落ちた）、安全に飛ばせないため。
    if (el.tagName === "IMG" && overlap > 0) {
        if (isElementReadable(el, context)) {
            // 代替テキストの有無に関わらず、画像は「文字として取り出せていない
            // 面積」として数える。代替テキストがあっても、それが画像の中身を
            // 表しているとは限らないため（広告バナー等）。
            out.opaqueArea += overlap;
            // 代替テキストを読むのは、その画像が選択範囲にしっかり入っている
            // ときだけにする。端に少し掛かっただけの隣の広告の文言を丸ごと
            // 読み上げてしまう事故を防ぐ。
            const alt = isMostlyInside(box, sel, overlap) ? imageAltOf(el) : "";
            addMediaUnit(out, box, sel, alt, "alt");
        }
        return true;
    }

    return false;
}

/**
 * 1つの文書（トップ文書・同一オリジンiframe・open な Shadow Root）を走査して、
 * 選択矩形に入っているテキスト断片を収集する。
 * 座標は全て最上位ビューポート基準に揃える（offset で補正）。
 */
async function collectFromDocument(root, doc, sel, offset, out, context) {
    const win = doc.defaultView;
    if (!win) return;

    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
        acceptNode(node) {
            if (node.nodeType === 1) {
                if (DOM_TEXT_SKIP_TAGS.has(node.tagName)) {
                    // iframe と canvas は「読めない領域」として面積だけ記録する
                    if (node.tagName === "IFRAME" || node.tagName === "CANVAS"
                        || node.tagName === "VIDEO" || node.tagName === "SVG") {
                        return NodeFilter.FILTER_ACCEPT;
                    }
                    return NodeFilter.FILTER_REJECT;
                }
                return NodeFilter.FILTER_ACCEPT;
            }
            return node.nodeValue && node.nodeValue.trim()
                ? NodeFilter.FILTER_ACCEPT
                : NodeFilter.FILTER_REJECT;
        }
    });

    let node = walker.currentNode && walker.currentNode.nodeType === 3 ? walker.currentNode : walker.nextNode();
    // TreeWalker は root 自身から始まるため、明示的に先頭へ進める
    if (node === root) node = walker.nextNode();

    while (node) {
        if (shouldYieldWork(context)) await yieldWork(context);

        if (node.nodeType === 1) {
            const el = node;

            // open な Shadow Root は中へ潜る。closed なものは読めない（OCR行き）。
            if (el.shadowRoot) {
                await collectFromDocument(el.shadowRoot, doc, sel, offset, out, context);
            }

            // 矩形の取得はレイアウト計算を伴うため、必要な要素だけで行う。
            // 通常の要素は素通りさせ、テキストノード側の行矩形だけで判定する。
            const isMedia = el.tagName === "IFRAME" || el.tagName === "IMG"
                || el.tagName === "CANVAS" || el.tagName === "SVG" || el.tagName === "VIDEO";
            if (!isMedia) {
                node = walker.nextNode();
                continue;
            }
            node = await collectFromMediaElement(el, sel, offset, out, win, context)
                ? skipSubtree(walker)
                : walker.nextNode();
            continue;
        }

        // --- テキストノード ---
        const parent = node.parentElement;
        if (!parent) {
            node = walker.nextNode();
            continue;
        }

        const role = rubyRoleOf(node);
        if (role === "paren" || role === "reading") {
            node = walker.nextNode();
            continue;
        }

        // 先に矩形で選択範囲外を落とす。従来は全テキストノードについて
        // checkVisibility と最大5階層の getComputedStyle を実行していたため、
        // 長いページでは範囲外の判定が処理時間の大半を占めていた。
        const clipped = await clipTextNode(node, sel, offset, doc, context);
        if (!clipped.text || !clipped.text.trim()) {
            node = walker.nextNode();
            continue;
        }

        // 可視性・視覚的隠しテキスト・重なりの判定内容は従来どおり。
        // 順番だけを範囲判定の後へ移し、精度を変えず対象ノード数を絞る。
        if (!isElementReadable(parent, context) || isVisuallyHiddenText(parent, context)) {
            node = walker.nextNode();
            continue;
        }

        if (clipped.text && clipped.text.trim()
            && isTextVisiblyOnTop(parent, clipped.lineRects, sel, offset, context)) {
            for (const r of clipped.lineRects) out.textArea += rectIntersectionArea(r, sel);
            out.units.push({
                text: clipped.text,
                rect: clipped.lineRects[0],
                kind: "text",
                // <pre> のように空白と改行が有意な要素かどうか。整形済みテキストの表や
                // ログでは、改行と桁揃えの空白が唯一の区切りなので潰してはいけない。
                pre: /^pre/.test(cachedStyle(parent, context)?.whiteSpace || ""),
                block: blockAncestorOf(node, context)
            });
        }
        node = walker.nextNode();
    }
}

// 収集した断片を、段落の切れ目を保ったまま1つのテキストへ組み立てる。
// 並び順は文書順（＝著者が意図した順序であり、スクリーンリーダーが読む順序）。
// 選択肢・箇条書きの記号。ブロックの先頭にこれだけが単独で置かれている場合、
// 続く本文との間に「間」を入れる（「アキーワード検索の…」と続けて読まれるのを防ぐ）。
//
// 記号のうち、語の一部になり得ないもの（丸数字・括弧付き・区切り付き）。
// これらは見た目の間隔に関わらず記号として扱える。
// 数字と漢数字は、区切り記号か括弧が付いているものだけを記号とみなす
// （「3」「時に集合」のように分かれているだけの並びを切らないため）。
const DOM_TEXT_LABEL_CLEAR_RE = new RegExp(
    "^(?:"
    + "[\\u2460-\\u2473\\u3251-\\u325F]"                    // 丸数字
    + "|[(（\\[［{｛【]\\s*[0-9０-９A-Za-z\\u30A1-\\u30F6一二三四五六七八九十]{1,3}\\s*[)）\\]］}｝】]"
    + "|[0-9０-９一二三四五六七八九十]{1,3}\\s*[.．、,，)）:：]"
    + ")$");

// 語の一部にもなり得る裸の1文字（ア・A など）。こちらは見た目の間隔がある場合だけ
// 記号とみなす。検索結果のハイライト（例: <mark>ア</mark>ジア）のように隙間なく
// 続いている分割まで切ると、語そのものが壊れてしまうため。
const DOM_TEXT_LABEL_BARE_RE = new RegExp(
    "^(?:[\\u30A1-\\u30F6]|[A-Za-z\\uFF21-\\uFF3A\\uFF41-\\uFF5A])$");

// 記号と本文の間に必要な、見た目の隙間（画素）
const DOM_TEXT_LABEL_MIN_GAP_PX = 3;

function isLabelUnit(text, unit, next, block) {
    if (!next || !next.text || !next.text.trim()) return false;
    // 段落が変わるなら、そこで既に「間」が入る
    if ((next.block !== undefined ? next.block : null) !== block) return false;
    const label = text.trim();
    if (DOM_TEXT_LABEL_CLEAR_RE.test(label)) return true;
    if (!DOM_TEXT_LABEL_BARE_RE.test(label)) return false;
    const a = unit.rect;
    const b = next.rect;
    if (!a || !b) return false;
    // 本文が下の行から始まる＝見た目にも別の要素
    if (b.top >= a.bottom - 1) return true;
    return b.left - a.right >= DOM_TEXT_LABEL_MIN_GAP_PX;
}

function joinTextUnits(units) {
    const parts = [];
    let prevBlock = null;
    let prevKey = null;
    for (let i = 0; i < units.length; i++) {
        const unit = units[i];
        // HTMLの字下げによる改行や連続空白は文章としての意味を持たないので潰す。
        // 段落の「間」はブロック要素の境界だけで表す。
        // ただし <pre>（white-space: pre*）では改行と桁揃えの空白が唯一の区切りで、
        // 潰すと「氏名 部署 内線 佐藤 営業部 101 鈴木…」のように行も列も融合し、
        // どの数値が誰のものか分からなくなる。改行と2つ以上の空白は切れ目として残す。
        const text = unit.pre
            ? unit.text.replace(/[^\S\n]{2,}/g, "\n").replace(/[^\S\n]+/g, " ")
            : unit.text.replace(/\s+/g, " ");
        if (!text.trim()) continue;
        // 同じ文言が連続する場合は1回だけ読む。
        // 画像の代替テキストとリンクの文字列が同一のカード（ニュース一覧で頻出）や、
        // 支援技術向けに同じ見出しを重複して持つページで、二度読みになるのを防ぐ。
        const key = text.replace(/\s/g, "");
        if (key.length >= 4 && key === prevKey) continue;
        prevKey = key;
        const startsBlock = !parts.length || unit.block !== prevBlock;
        if (parts.length && unit.block !== prevBlock) parts.push("\n");
        parts.push(text);
        prevBlock = unit.block !== undefined ? unit.block : null;
        // 選択肢や箇条書きの記号のあとに「間」を入れる。
        // 「ア」と本文が同じブロックに入っている作りだと、そのままでは
        // 「アキーワード検索の…」と続けて読まれてしまう。
        if (startsBlock && isLabelUnit(text, unit, units[i + 1], prevBlock)) parts.push("\n");
    }
    return parts.join("")
        // 日本語の文字どうしの間に入った空白は組版上の区切りでしかないため取り除く
        // （読み上げでは不自然な間として現れてしまう）
        .replace(/([\u3000-\u9FFF\uF900-\uFAFF\uFF66-\uFF9F]) +(?=[\u3000-\u9FFF\uF900-\uFAFF\uFF66-\uFF9F])/g, "$1")
        .replace(/[ \t]*\n[ \t]*/g, "\n")
        .replace(/\n{2,}/g, "\n")
        .trim();
}

/**
 * 選択矩形（ビューポートCSS座標）からページのテキストを取り出す。
 *
 * @returns {{ok: boolean, text: string, chars: number, reason: string, stats: object}}
 *   ok=false のときは OCR 経路へ回すべきことを示し、reason にその理由が入る。
 */
async function collectRegionText(rect) {
    const started = Date.now();
    const sel = {
        left: rect.x,
        top: rect.y,
        right: rect.x + rect.width,
        bottom: rect.y + rect.height,
        width: rect.width,
        height: rect.height
    };
    const selArea = rectArea(sel);
    const out = { units: [], foreignArea: 0, opaqueArea: 0, textArea: 0 };
    const context = createWorkContext();

    try {
        await collectFromDocument(
            document.body || document.documentElement,
            document,
            sel,
            null,
            out,
            context
        );
    } catch (err) {
        return {
            ok: false,
            text: "",
            chars: 0,
            reason: `抽出中のエラー: ${err.message}`,
            stats: { ms: Date.now() - started }
        };
    }

    const text = joinTextUnits(out.units);
    const chars = text.replace(/\s/g, "").length;
    // 画像同士が重なると面積が二重に積まれるため、選択範囲を超えないよう抑える
    const opaqueArea = Math.min(out.opaqueArea, selArea);
    const stats = {
        ms: Date.now() - started,
        units: out.units.length,
        chars,
        foreignRatio: selArea > 0 ? out.foreignArea / selArea : 0,
        opaqueRatio: selArea > 0 ? opaqueArea / selArea : 0,
        textRatio: selArea > 0 ? Math.min(out.textArea, selArea) / selArea : 0
    };

    // クロスオリジンiframeが選択範囲の大部分を占めるなら、
    // 取れた分だけを読むと内容が欠けるので、画面全体をOCRした方が正しい。
    if (stats.foreignRatio >= DOM_TEXT_FOREIGN_FRAME_RATIO) {
        return { ok: false, text, chars, reason: "別オリジンのフレームが範囲の大半を占める", stats };
    }
    if (chars < DOM_TEXT_MIN_CHARS) {
        return { ok: false, text, chars, reason: "テキストが見つからない（画像・canvas等）", stats };
    }
    // 選択範囲の大半が画像で、文字はその周りに少しあるだけ（キャプションや
    // 見出しだけ）の場合は、画像の中の文字こそが読みたいものと考えられる。
    // ページ内テキストだけを読むと肝心の中身を飛ばすため、OCRへ回す。
    if (stats.opaqueRatio >= DOM_TEXT_IMAGE_DOMINANT_RATIO
        && out.textArea * DOM_TEXT_IMAGE_VS_TEXT_RATIO < opaqueArea) {
        return { ok: false, text, chars, reason: "選択範囲の大半が画像", stats };
    }
    const mixed = out.textArea > 0 ? mixedRegion(out.units) : undefined;
    return { ok: true, text, chars, reason: "", stats, mixed };
}

// 拡張機能内（content script）と検証用スクリプトの両方から使えるように公開する
globalThis.VVRadioDomText = { collectRegionText, DOM_TEXT_MIN_CHARS };

})();
