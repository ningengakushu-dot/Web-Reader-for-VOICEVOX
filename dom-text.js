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
const DOM_TEXT_FULL_LINE_RATIO = 0.92;
const DOM_TEXT_EMPTY_LINE_RATIO = 0.02;

// 選択枠ぎりぎりのジャスト選択でサブピクセル誤差・負のサイドベアリングによる
// 先頭・末尾文字（1, I, A, B, 「 等）の脱落を防ぐ微小許容（CSS px）。
const DOM_TEXT_EDGE_TOLERANCE_PX = 2;

// 文字単位の線形切り出しを行う上限。これを超える長大テキストノードでも
// 行単位丸投げにせず二分探索で境界行だけを O(log N) で正確クリップする。
const DOM_TEXT_CHAR_CLIP_MAX = 600;

// 小さいインライン装飾アイコン（箇条書き横の記号画像・SVGアイコン等）は
// 「文字を読ませたい図版」ではないため、不透明メディア面積に計上しない。
const DOM_TEXT_ICON_MAX_PX = 32;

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
    "TABLE", "ADDRESS", "HR"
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

// 要素のタグ名を常に大文字で得る（HTML文書内の SVG 要素は小文字 "svg" を返すため）。
function upperTag(el) {
    return el && el.tagName ? String(el.tagName).toUpperCase() : "";
}

// 要素が視覚的に存在しているか。スクリーンリーダーが読まないものは読まない。
function isElementReadable(el, context) {
    if (!el || el.nodeType !== 1) return false;
    if (DOM_TEXT_SKIP_TAGS.has(upperTag(el))) return false;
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
    // 不可視のドロップダウンメニュー（opacity:0 / visibility:hidden / display:none 等）は
    // 背景色指定があっても実際には後ろの本文を一切隠さない。
    if (typeof el.checkVisibility === "function") {
        if (!el.checkVisibility({
            checkOpacity: true,
            checkVisibilityCSS: true,
            contentVisibilityAuto: true
        })) {
            return false;
        }
    } else {
        for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
            const st = cachedStyle(cur, context);
            if (!st) break;
            if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) <= 0.05) {
                return false;
            }
        }
    }
    const tag = upperTag(el);
    // 中身を描画する可視要素は無条件で隠すとみなす
    if (tag === "IFRAME" || tag === "IMG" || tag === "VIDEO"
        || tag === "CANVAS" || tag === "OBJECT" || tag === "EMBED") {
        return true;
    }
    const style = cachedStyle(el, context);
    if (!style) return true;
    if (Number(style.opacity) <= 0.05) return false;
    if (style.backgroundImage && style.backgroundImage !== "none") return true;
    const bg = (style.backgroundColor || "").trim();
    if (!bg || bg === "transparent") return false;
    const rgba = /^rgba?\(([^)]+)\)/.exec(bg);
    if (rgba) {
        const slash = rgba[1].split("/");
        if (slash.length === 2) {
            const a = slash[1].trim();
            return (a.endsWith("%") ? parseFloat(a) / 100 : parseFloat(a)) > 0.05;
        }
        const parts = rgba[1].split(",").map((v) => parseFloat(v));
        return parts.length < 4 || parts[3] > 0.05;
    }
    // CSS Color Level 4 (oklch / lab / lch / color(srgb ...) 等) の背景塗装にも対応
    const slashAlpha = /\/\s*([0-9.]+%?)\s*\)$/.exec(bg);
    if (slashAlpha) {
        const raw = slashAlpha[1];
        return (raw.endsWith("%") ? parseFloat(raw) / 100 : parseFloat(raw)) > 0.05;
    }
    return true;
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
//
// ただし <html> / <body> は文書ルート（ビューポートそのもの）であり、height:100% +
// overflow-y:scroll を持つページではスクロール後に getBoundingClientRect() が負の座標に
// なる。ルートをクリッピング枠に含めるとスクロール後の本文が全滅するため必ず除外する。
// また overflow-x / overflow-y は軸別に扱い、position:fixed は通常フローのクリップから抜ける。
function clipRectsByAncestorOverflow(rects, el, offset, context) {
    // 同じ親を持つテキストノードが多数あるため、祖先の切り取り枠は覚えておく
    let boxes = context.clipBoxCache.get(el);
    if (!boxes) {
        boxes = [];
        const doc = el?.ownerDocument;
        for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
            // 文書ルート (HTML / BODY) のボックスはビューポート自体であり、
            // 選択範囲 sel もビューポート基準なのでルートでの切り取りは行わない。
            if (node === doc?.documentElement || node === doc?.body
                || upperTag(node) === "HTML" || upperTag(node) === "BODY") {
                break;
            }
            const style = cachedStyle(node, context);
            if (style) {
                const ox = style.overflowX || style.overflow || "visible";
                const oy = style.overflowY || style.overflow || "visible";
                const clipX = ox !== "visible";
                const clipY = oy !== "visible";
                if (clipX || clipY) {
                    const r = offsetRect(node.getBoundingClientRect(), offset);
                    boxes.push({
                        left: clipX ? r.left : -Infinity,
                        right: clipX ? r.right : Infinity,
                        top: clipY ? r.top : -Infinity,
                        bottom: clipY ? r.bottom : Infinity
                    });
                }
                // position: fixed の包含ブロックはビューポート（祖先 overflow に切られない）
                if (style.position === "fixed") break;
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

// 1文字の矩形 r が選択矩形 sel に含まれるか。
// 単純な中心点 (cx, cy) 判定では、左端ジャスト選択の細い文字（1, I, A, B, 「 等）が
// サブピクセルや負のサイドベアリングで 1px 外れただけで脱落する。
// 水平・垂直それぞれの重なり率（または微小許容 2px 以内）で判定することで、
// 境界ジャストの文字を救いつつ、隣接行・隣接列の掠り混入を防ぐ。
function isCharRectSelected(r, sel) {
    const rw = r.right - r.left;
    const rh = r.bottom - r.top;
    if (rw <= 0 || rh <= 0) return false;
    const ovX = Math.min(r.right, sel.right) - Math.max(r.left, sel.left);
    const ovY = Math.min(r.bottom, sel.bottom) - Math.max(r.top, sel.top);
    if (ovX <= 0 || ovY <= 0) return false;
    if (ovY / rh < 0.45) return false;
    if (ovX / rw >= 0.40) return true;
    const cx = (r.left + r.right) / 2;
    return cx >= sel.left - DOM_TEXT_EDGE_TOLERANCE_PX && cx <= sel.right + DOM_TEXT_EDGE_TOLERANCE_PX;
}

// 長大テキストノード（> DOM_TEXT_CHAR_CLIP_MAX）向けの O(log N) 二分探索文字切り出し。
async function clipTextRangeBinary(node, value, lo, hi, sel, offset, range, context, parts) {
    if (lo >= hi) return;
    if (shouldYieldWork(context)) await yieldWork(context);
    try {
        range.setStart(node, lo);
        range.setEnd(node, hi);
    } catch {
        return;
    }
    const b = offsetRect(range.getBoundingClientRect(), offset);
    if (rectArea(b) <= 0) {
        if (parts.length) parts.push(value.slice(lo, hi));
        return;
    }
    if (rectIntersectionArea(b, sel) <= 0) return;
    // 区間全体が選択枠（微小許容含む）に収まるなら丸ごと採用
    if (b.left >= sel.left - DOM_TEXT_EDGE_TOLERANCE_PX
        && b.right <= sel.right + DOM_TEXT_EDGE_TOLERANCE_PX
        && b.top >= sel.top - DOM_TEXT_EDGE_TOLERANCE_PX
        && b.bottom <= sel.bottom + DOM_TEXT_EDGE_TOLERANCE_PX) {
        parts.push(value.slice(lo, hi));
        return;
    }
    if (hi - lo === 1) {
        if (isCharRectSelected(b, sel)) parts.push(value[lo]);
        return;
    }
    const mid = (lo + hi) >> 1;
    await clipTextRangeBinary(node, value, lo, mid, sel, offset, range, context, parts);
    await clipTextRangeBinary(node, value, mid, hi, sel, offset, range, context, parts);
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
    const bounds = offsetRect(range.getBoundingClientRect(), offset);
    if (rectArea(bounds) <= 0 || rectIntersectionArea(bounds, sel) <= 0) return empty;
    const rawRects = Array.from(range.getClientRects())
        .map((r) => offsetRect(r, offset))
        .filter((r) => rectArea(r) > 0);
    if (!rawRects.length) return empty;

    // 祖先の overflow で切り取られて画面に出ていない部分を落とす。
    const lineRects = clipRectsByAncestorOverflow(rawRects, node.parentElement, offset, context);
    if (!lineRects.length) return empty;

    let fullyInside = 0;
    let partial = false;
    const overlappingRects = [];
    for (const r of lineRects) {
        const inter = rectIntersectionArea(r, sel);
        if (inter <= 0) continue;
        const ratio = inter / rectArea(r);
        const withinTolerance = r.left >= sel.left - DOM_TEXT_EDGE_TOLERANCE_PX
            && r.right <= sel.right + DOM_TEXT_EDGE_TOLERANCE_PX
            && r.top >= sel.top - DOM_TEXT_EDGE_TOLERANCE_PX
            && r.bottom <= sel.bottom + DOM_TEXT_EDGE_TOLERANCE_PX;
        if (ratio >= DOM_TEXT_FULL_LINE_RATIO || withinTolerance) {
            fullyInside++;
            overlappingRects.push(r);
        } else if (ratio > DOM_TEXT_EMPTY_LINE_RATIO) {
            partial = true;
            overlappingRects.push(r);
        }
    }

    // 全ての行が完全に入っている → そのまま
    if (fullyInside === lineRects.length) return { text: value, lineRects: overlappingRects };
    // どの行も掠っていない → 対象外
    if (!fullyInside && !partial) return empty;

    // 長大ノードでも二分探索で O(log N) 正確クリップする
    if (value.length > DOM_TEXT_CHAR_CLIP_MAX) {
        const parts = [];
        await clipTextRangeBinary(node, value, 0, value.length, sel, offset, range, context, parts);
        return { text: parts.join(""), lineRects: overlappingRects };
    }

    // 文字単位で切り出す。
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
        if (isCharRectSelected(r, sel)) {
            out += value[i];
        }
    }
    return { text: out, lineRects: overlappingRects };
}

// 範囲読み上げでは表示された文字だけが対象。alt や aria-label は図の解説を
// 含み得るため、OCR失敗時の本文にも入れず、画像の位置だけを残す。
function addMediaUnit(out, box, sel) {
    const x = Math.max(box.left, sel.left), y = Math.max(box.top, sel.top);
    const width = Math.min(box.right, sel.right) - x;
    const height = Math.min(box.bottom, sel.bottom) - y;
    const media = width >= 36 && height >= 32 ? { x, y, width, height } : null;
    if (media) out.units.push({ text: "", rect: box, media });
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
        images.push({ rect: unit.media });
        start = i + 1;
    }
    parts.push(joinTextUnits(units.slice(start)));
    return { images, parts };
}

/**
 * 画像・フレーム・canvas など「文字として取り出せない要素」を処理する。
 *
 * 面積を out に積み、画像内の文字を確認する位置を記録する。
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
// インライン <svg> 内の <text> / <foreignObject> を視覚座標順（上→下、同一帯は左→右）で抽出する。
// Mermaid・D3 等の図版SVGでは DOM 順がエッジラベル群→ノード群になり読み順が破綻するため、
// 視覚座標で整列する。テキスト要素が無い純図形 SVG のみ従来の不透明メディア扱いとする。
function collectFromSvgElement(svgEl, box, overlap, sel, offset, out, context) {
    if (typeof svgEl.querySelectorAll !== "function") return false;
    const candidates = svgEl.querySelectorAll("text, foreignObject");
    if (!candidates.length) return false;
    const items = [];
    for (const el of candidates) {
        if (el.closest?.('[aria-hidden="true"]')) continue;
        const st = cachedStyle(el, context);
        if (st && (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) <= 0.05)) continue;
        const r = offsetRect(el.getBoundingClientRect(), offset);
        const area = rectArea(r);
        if (area <= 0) continue;
        const inter = rectIntersectionArea(r, sel);
        if (inter / area < 0.35) continue;
        let txt = "";
        let useRect = r;
        if (inter / area >= 0.9) {
            txt = (el.textContent || "").replace(/\s+/g, " ").trim();
        } else {
            // 部分選択された SVG テキストは文字単位で選択矩形にクリップし、範囲外の混入を防ぐ
            const doc = el.ownerDocument;
            if (doc && typeof doc.createTreeWalker === "function" && typeof doc.createRange === "function") {
                const tw = doc.createTreeWalker(el, globalThis.NodeFilter?.SHOW_TEXT ?? 4);
                const clipped = [];
                let tn = tw.nextNode();
                while (tn) {
                    const piece = clipTextNode(tn, sel, offset, doc.createRange(), false);
                    if (piece && piece.text.trim()) {
                        clipped.push(piece);
                    }
                    tn = tw.nextNode();
                }
                if (clipped.length) {
                    txt = clipped.map(p => p.text).join("").replace(/\s+/g, " ").trim();
                    useRect = {
                        left: Math.min(...clipped.map(p => p.rect.left)),
                        top: Math.min(...clipped.map(p => p.rect.top)),
                        right: Math.max(...clipped.map(p => p.rect.right)),
                        bottom: Math.max(...clipped.map(p => p.rect.bottom))
                    };
                }
            } else {
                // 文字クリップできない環境での部分重なりは全体丸読みせず OCR フォールバックへ譲る
                return false;
            }
        }
        if (!txt) continue;
        items.push({ text: txt, rect: useRect, cx: (useRect.left + useRect.right) / 2, cy: (useRect.top + useRect.bottom) / 2 });
    }
    if (!items.length) return false;
    // Y帯（高さの45%以上重なるか Y中心差<=14px）ごとに上→下、同一帯内は左→右へ整列
    items.sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
    const tiers = [];
    for (const it of items) {
        let placed = false;
        for (const tier of tiers) {
            const ovY = Math.min(tier.bottom, it.rect.bottom) - Math.max(tier.top, it.rect.top);
            const minH = Math.min(tier.bottom - tier.top, it.rect.bottom - it.rect.top);
            if (ovY >= Math.max(3, minH * 0.4) || Math.abs(it.cy - tier.cy) <= 14) {
                tier.items.push(it);
                tier.top = Math.min(tier.top, it.rect.top);
                tier.bottom = Math.max(tier.bottom, it.rect.bottom);
                placed = true;
                break;
            }
        }
        if (!placed) tiers.push({ top: it.rect.top, bottom: it.rect.bottom, cy: it.cy, items: [it] });
    }
    tiers.sort((a, b) => a.top - b.top);
    const seen = new Set();
    for (const tier of tiers) {
        tier.items.sort((a, b) => a.rect.left - b.rect.left || a.rect.top - b.rect.top);
        for (const it of tier.items) {
            const dupKey = `${it.text}@${Math.round(it.rect.left / 4)},${Math.round(it.rect.top / 4)}`;
            if (seen.has(dupKey)) continue;
            seen.add(dupKey);
            out.textArea += rectIntersectionArea(it.rect, sel);
            out.units.push({ text: it.text, rect: it.rect, kind: "text", pre: false, block: {} });
        }
    }
    return true;
}

async function collectFromMediaElement(el, sel, offset, out, win, context) {
    const tag = upperTag(el);
    const box = offsetRect(el.getBoundingClientRect(), offset);
    const overlap = rectIntersectionArea(box, sel);
    // 手前が別の要素で塞がれている画像・フレームは、面積も位置も
    // 一切採用しない。ライトボックスや折りたたみの裏にある広告の文言が
    // 読み上げに混入するのを防ぐ（実機で報告された不具合の直接の原因）。
    if (overlap > 0 && !isBoxVisiblyOnTop(el, box, sel, offset, context)) return true;

    if (tag === "IFRAME") {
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

    if (tag === "SVG") {
        if (overlap > 0) {
            // 小さい装飾アイコンSVGは不透明メディア面積に計上せず素通りさせる
            const isSmallIcon = box.width <= DOM_TEXT_ICON_MAX_PX && box.height <= DOM_TEXT_ICON_MAX_PX;
            if (!isSmallIcon) {
                const extractedSvg = collectFromSvgElement(el, box, overlap, sel, offset, out, context);
                if (!extractedSvg) {
                    out.opaqueArea += overlap;
                    addMediaUnit(out, box, sel);
                }
            }
        }
        return true;
    }

    if (overlap > 0 && (tag === "CANVAS" || tag === "VIDEO")) {
        const isSmallIcon = box.width <= DOM_TEXT_ICON_MAX_PX && box.height <= DOM_TEXT_ICON_MAX_PX;
        if (!isSmallIcon) {
            out.opaqueArea += overlap;
            if (tag === "CANVAS") addMediaUnit(out, box, sel);
        }
        return true;
    }

    // 「選択範囲にかからない部分木をまとめて飛ばす」最適化は入れない。
    // 親要素の矩形には、浮動要素や絶対配置の子孫が含まれないことがあり
    // （実測: Wikipedia の infobox が丸ごと落ちた）、安全に飛ばせないため。
    if (tag === "IMG" && overlap > 0) {
        if (isElementReadable(el, context)) {
            const isSmallIcon = box.width <= DOM_TEXT_ICON_MAX_PX && box.height <= DOM_TEXT_ICON_MAX_PX;
            if (!isSmallIcon) {
                out.opaqueArea += overlap;
                addMediaUnit(out, box, sel);
            }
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
                const tag = upperTag(node);
                if (DOM_TEXT_SKIP_TAGS.has(tag)) {
                    // iframe / canvas / video / svg は専用ハンドラで処理する
                    if (tag === "IFRAME" || tag === "CANVAS" || tag === "VIDEO" || tag === "SVG") {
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

    let previousText = null;
    while (node) {
        if (shouldYieldWork(context)) await yieldWork(context);

        if (node.nodeType === 1) {
            const el = node;
            const tag = upperTag(el);

            // <br> はテキストの祖先にならない。行末が選択矩形の外でも、
            // 前後の文字が選ばれたら改行を残す。aria-hidden でも行は分かれ、display:none は行を作らない。
            if (tag === "BR" && previousText && !previousText.breakAfter
                && el.getClientRects().length) {
                previousText.breakAfter = true;
            }

            // open な Shadow Root は中へ潜る。closed なものは読めない（OCR行き）。
            if (el.shadowRoot) {
                await collectFromDocument(el.shadowRoot, doc, sel, offset, out, context);
            }

            // 矩形の取得はレイアウト計算を伴うため、必要な要素だけで行う。
            // 通常の要素は素通りさせ、テキストノード側の行矩形だけで判定する。
            const isMedia = tag === "IFRAME" || tag === "IMG"
                || tag === "CANVAS" || tag === "SVG" || tag === "VIDEO";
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
            previousText = {
                text: clipped.text,
                rect: clipped.lineRects[0],
                kind: "text",
                // <pre> のように空白と改行が有意な要素かどうか。整形済みテキストの表や
                // ログでは、改行と桁揃えの空白が唯一の区切りなので潰してはいけない。
                pre: /^pre/.test(cachedStyle(parent, context)?.whiteSpace || ""),
                block: blockAncestorOf(node, context)
            };
            out.units.push(previousText);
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
    let prevRect = null;
    let afterBreak = false;
    for (let i = 0; i < units.length; i++) {
        const unit = units[i];
        const text = unit.pre
            ? unit.text.replace(/[^\S\n]{2,}/g, "\n").replace(/[^\S\n]+/g, " ")
            : unit.text.replace(/\s+/g, " ");
        if (!text.trim()) continue;
        // 支援技術向けの二重配置見出し（同一ブロック内、または視覚矩形が重なる重複要素）だけを
        // 1回に畳む。表の隣接セル（「48万円」「48万円」や「ミリ秒」「ミリ秒」）は
        // 別のブロックかつ視覚矩形も離れているため正当な独立データとして保持する。
        const key = text.replace(/\s/g, "");
        const curBlock = unit.block !== undefined ? unit.block : null;
        const visuallyOverlaps = !!(unit.rect && prevRect
            && rectArea(unit.rect) > 0 && rectArea(prevRect) > 0
            && rectIntersectionArea(unit.rect, prevRect) / Math.min(rectArea(unit.rect), rectArea(prevRect)) >= 0.5);
        if (key.length >= 4 && key === prevKey && (curBlock === prevBlock || visuallyOverlaps)) {
            if (unit.breakAfter) afterBreak = true;
            continue;
        }
        prevKey = key;
        prevRect = unit.rect || null;
        const startsBlock = !parts.length || afterBreak || curBlock !== prevBlock;
        afterBreak = unit.breakAfter;
        if (parts.length && startsBlock) parts.push("\n");
        parts.push(text);
        prevBlock = curBlock;
        if (startsBlock && isLabelUnit(text, unit, units[i + 1], prevBlock)) parts.push("\n");
    }
    return parts.join("")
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
    // 範囲内に画像・canvas・別オリジンフレームが無い純DOM選択（短い表セル・1単語等）は
    // 1文字以上取れていれば強制OCRへ落とさず正確なDOM文字をそのまま使う。
    const pureDomSelection = stats.opaqueRatio < 0.15 && stats.foreignRatio === 0;
    const minRequiredChars = pureDomSelection ? 1 : DOM_TEXT_MIN_CHARS;
    if (chars < minRequiredChars) {
        return { ok: false, text, chars, reason: "テキストが見つからない（画像・canvas等）", stats };
    }
    // 選択範囲の大半が画像で、文字はその周りに少しあるだけ（キャプションや
    // 見出しだけ）の場合は、画像の中の文字こそが読みたいものと考えられる。
    // ページ内テキストだけを読むと肝心の中身を飛ばすため、OCRへ回す。
    const mixed = out.textArea > 0 ? mixedRegion(out.units) : undefined;
    if (stats.opaqueRatio >= DOM_TEXT_IMAGE_DOMINANT_RATIO
        && out.textArea * DOM_TEXT_IMAGE_VS_TEXT_RATIO < opaqueArea) {
        // 表を確定できた場合のみ周囲のDOMを再利用し、それ以外は従来の全面OCRへ戻す。
        const gridOnly = mixed?.images.length === 1 && out.foreignArea === 0;
        return { ok: false, text, chars, reason: "選択範囲の大半が画像", stats,
            mixed: gridOnly ? { ...mixed, gridOnly: true } : undefined };
    }
    return { ok: true, text, chars, reason: "", stats, mixed };
}

// 拡張機能内（content script）と検証用スクリプトの両方から使えるように公開する
globalThis.VVRadioDomText = { collectRegionText, DOM_TEXT_MIN_CHARS };

})();
