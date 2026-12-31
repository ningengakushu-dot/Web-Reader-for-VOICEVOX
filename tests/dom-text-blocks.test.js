// dom-text.js（範囲ドラッグ読み上げのページ内テキスト抽出）の段落境界の回帰検査。
//
// 2026-08-18 の監査で見つかった2件を固定する:
//  - display:flex で横に並べた SPAN/A のナビが1つの塊になり、素のテキスト選択より
//    劣化していた（タグ名の一覧だけで段落境界を決めていたため）
//  - <pre> の整形済みテキスト（表・ログ）で改行と桁揃えの空白が潰れ、行も列も融合していた
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'dom-text.js'), 'utf8')
    .replace('globalThis.VVRadioDomText = { collectRegionText, DOM_TEXT_MIN_CHARS };',
        'globalThis.VVRadioDomText = { collectRegionText, DOM_TEXT_MIN_CHARS,'
        + ' blockAncestorOf, joinTextUnits, createWorkContext, addMediaUnit, mixedRegion,'
        + ' paintsBackground, clipRectsByAncestorOverflow, isCharRectSelected, collectFromSvgElement };');

const context = vm.createContext({
    globalThis: null, console, setTimeout, clearTimeout, Map, Set, RegExp, Math, Date,
    performance: { now: () => 0 }
});
context.globalThis = context;
vm.runInContext(source, context);
const api = context.VVRadioDomText;

// --- 最小限の偽DOM。getComputedStyle は要素に持たせた display / whiteSpace を返す ---
function makeTree(spec) {
    const view = { getComputedStyle: (el) => el.__style };
    const document = { defaultView: view };
    const build = (node, parent) => {
        const el = {
            tagName: node.tag,
            parentElement: parent,
            ownerDocument: document,
            __style: { display: node.display || 'block', whiteSpace: node.whiteSpace || 'normal' }
        };
        el.children = (node.children || []).map((child) => build(child, el));
        // テキストノードは parentElement だけを持てばよい
        el.textNode = { parentElement: el };
        return el;
    };
    return build(spec, null);
}

// 同一段落の明示改行は、重複を除いた後も次の読み上げ位置に残す。
{
    const block = {};
    const title = { block, text: '更新の適用', breakAfter: true };
    const body = { block, text: 'ABCサービスの説明です。' };
    const expected = title.text + '\n' + body.text;
    assert.equal(api.joinTextUnits([title, body]), expected);
    assert.equal(api.joinTextUnits([{ block, text: title.text }, title, body]), expected);
    assert.equal(api.joinTextUnits([title, { ...body, block: {} }]), expected);
}

// --- display:flex の子（CSS が表示値を block へ変える）は段落の切れ目になる ---
{
    const nav = makeTree({
        tag: 'NAV', display: 'flex',
        children: [
            { tag: 'SPAN', display: 'block' },
            { tag: 'SPAN', display: 'block' },
            { tag: 'A', display: 'block' }
        ]
    });
    const ctx = api.createWorkContext();
    const blocks = nav.children.map((child) => api.blockAncestorOf(child.textNode, ctx));
    assert.equal(blocks[0], nav.children[0], 'flexの子SPANはそれ自体が段落の箱');
    assert.notEqual(blocks[0], blocks[1], '項目ごとに別の箱になる');
    assert.notEqual(blocks[1], blocks[2], '項目ごとに別の箱になる');

    const units = nav.children.map((child, index) => ({
        text: ['会社概要', 'サービス一覧', 'お問い合わせ'][index], block: blocks[index] }));
    assert.equal(api.joinTextUnits(units), '会社概要\nサービス一覧\nお問い合わせ',
        '項目の間に区切りが入る（素のテキスト選択と同じ）');
}

// --- 文中の SPAN（display:inline）は文を割らない ---
{
    const para = makeTree({
        tag: 'P', display: 'block',
        children: [{ tag: 'SPAN', display: 'inline' }, { tag: 'EM', display: 'inline' }]
    });
    const ctx = api.createWorkContext();
    const blocks = para.children.map((child) => api.blockAncestorOf(child.textNode, ctx));
    assert.equal(blocks[0], para, 'インラインの祖先は段落そのもの');
    assert.equal(blocks[0], blocks[1], '同じ段落なら箱も同じ');
    assert.equal(
        api.joinTextUnits([{ text: 'これは', block: blocks[0] },
            { text: '強調', block: blocks[1] }, { text: 'です。', block: para }]),
        'これは強調です。', '文の途中で切らない');
}

// --- inline-block は文中のバッジにも使われるので、従来どおり文を割らない ---
{
    const para = makeTree({
        tag: 'P', display: 'block',
        children: [{ tag: 'SPAN', display: 'inline-block' }]
    });
    const ctx = api.createWorkContext();
    assert.equal(api.blockAncestorOf(para.children[0].textNode, ctx), para);
}

// --- <pre> の整形済みテキストは改行と桁揃えの空白を区切りとして残す ---
{
    const pre = makeTree({ tag: 'PRE', display: 'block', whiteSpace: 'pre' });
    const ctx = api.createWorkContext();
    const block = api.blockAncestorOf(pre.textNode, ctx);
    const text = '氏名   部署     内線\n佐藤   営業部   101\n鈴木   開発部   202';
    const joined = api.joinTextUnits([{ text, block, pre: true }]);
    assert.ok(!/氏名部署/.test(joined), '列が融合しない');
    assert.ok(!/101\s*鈴木/.test(joined) || /101\n鈴木/.test(joined), '行が融合しない');
    assert.equal(joined,
        '氏名\n部署\n内線\n佐藤\n営業部\n101\n鈴木\n開発部\n202');
}

// --- 通常の要素では従来どおり空白と改行を潰す（回帰防止） ---
{
    const para = makeTree({ tag: 'P', display: 'block' });
    const ctx = api.createWorkContext();
    const block = api.blockAncestorOf(para.textNode, ctx);
    assert.equal(
        api.joinTextUnits([{ text: '  この段落は\n  途中で折り返されている  ', block }]),
        'この段落は途中で折り返されている');
}

// --- タグ名で拾える箱は表示値を見るまでもなく境界にする（従来の境界を減らさない） ---
// 表示値だけで決めると、実ページで境界が減る方向に働く（562個減・増0を実測）。
{
    const list = makeTree({
        tag: 'UL', display: 'block',
        children: [
            { tag: 'LI', display: 'inline' },
            { tag: 'LI', display: 'inline' }
        ]
    });
    const ctx = api.createWorkContext();
    const blocks = list.children.map((child) => api.blockAncestorOf(child.textNode, ctx));
    assert.equal(blocks[0], list.children[0], 'display:inline のLIでも項目ごとに分ける');
    assert.notEqual(blocks[0], blocks[1]);
}

// --- 表示値が取れない環境ではタグ名で判定する（従来動作の保持） ---
{
    const view = null;
    const document = { defaultView: view };
    const div = { tagName: 'DIV', parentElement: null, ownerDocument: document };
    const span = { tagName: 'SPAN', parentElement: div, ownerDocument: document };
    const node = { parentElement: span };
    const ctx = api.createWorkContext();
    assert.equal(api.blockAncestorOf(node, ctx), div, 'SPANは飛ばしてDIVを段落とみなす');
}

{
    const out = { units: [{ text: '本文です。', block: 1 }] };
    const sel = { left: 10, top: 0, right: 300, bottom: 200 };
    api.addMediaUnit(out, { left: 5, top: 80, right: 170, bottom: 230 }, sel);
    out.units.push({ text: '次の説明です。', block: 2 });
    const plan = api.mixedRegion(out.units);
    assert.equal(api.joinTextUnits(out.units), '本文です。\n次の説明です。');
    assert.deepEqual(Array.from(plan.parts), ['本文です。', '次の説明です。']);
    assert.deepEqual({ ...plan.images[0].rect }, { x: 10, y: 80, width: 160, height: 120 });
    assert.equal(api.mixedRegion([{ text: '本文のみ' }]), undefined);
}

// --- 表の隣接セルにある連続同一4文字以上文言は重複見出しと誤認して消さない ---
{
    const td1 = { tagName: 'TD' }, td2 = { tagName: 'TD' }, td3 = { tagName: 'TD' };
    const units = [
        { text: '48万円', block: td1, rect: { left: 100, top: 10, right: 160, bottom: 30, width: 60, height: 20 } },
        { text: '48万円', block: td2, rect: { left: 170, top: 10, right: 230, bottom: 30, width: 60, height: 20 } },
        { text: '48万円', block: td3, rect: { left: 240, top: 10, right: 300, bottom: 30, width: 60, height: 20 } }
    ];
    assert.equal(api.joinTextUnits(units), '48万円\n48万円\n48万円',
        '視覚的に別位置にある別セルの同一金額を消さない');
    // 同じ位置に二重配置された見出し（視覚矩形が重なる）は従来通り1回に畳む
    const overlay = [
        { text: '見出しタイトル', block: {}, rect: { left: 10, top: 10, right: 120, bottom: 30, width: 110, height: 20 } },
        { text: '見出しタイトル', block: {}, rect: { left: 10, top: 10, right: 120, bottom: 30, width: 110, height: 20 } }
    ];
    assert.equal(api.joinTextUnits(overlay), '見出しタイトル', '重なり合う二重見出しは1回だけ読む');
}

// --- paintsBackground: 非表示オーバーレイ（opacity:0 / visibility:hidden）を遮蔽物と誤認しない ---
{
    const ctx = api.createWorkContext();
    const doc = { defaultView: { getComputedStyle: (el) => el.__style } };
    const hiddenMenu = {
        nodeType: 1, tagName: 'DIV', ownerDocument: doc, parentElement: null,
        __style: { display: 'block', visibility: 'visible', opacity: '0', backgroundColor: 'rgb(255, 255, 255)' },
        checkVisibility: () => false
    };
    const visibleModal = {
        nodeType: 1, tagName: 'DIV', ownerDocument: doc, parentElement: null,
        __style: { display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'oklch(0.95 0.02 200)' },
        checkVisibility: () => true
    };
    assert.equal(api.paintsBackground(hiddenMenu, ctx), false, '閉じた透明メニューは裏の本文を隠さない');
    assert.equal(api.paintsBackground(visibleModal, ctx), true, 'CSS Color 4 (oklch) の可視背景は遮蔽物として扱う');
}

// --- clipRectsByAncestorOverflow: HTML/BODY のスクロール後負座標で本文を全滅させない ---
{
    const ctx = api.createWorkContext();
    const html = {
        nodeType: 1, tagName: 'HTML', parentElement: null,
        __style: { overflow: 'scroll', overflowX: 'visible', overflowY: 'scroll' },
        getBoundingClientRect: () => ({ left: 0, top: -977, right: 1280, bottom: -117, width: 1280, height: 860 })
    };
    const body = {
        nodeType: 1, tagName: 'BODY', parentElement: html,
        __style: { overflow: 'visible', overflowX: 'visible', overflowY: 'visible' },
        getBoundingClientRect: () => ({ left: 0, top: -977, right: 1280, bottom: 2000, width: 1280, height: 2977 })
    };
    const td = {
        nodeType: 1, tagName: 'TD', parentElement: body,
        __style: { overflow: 'visible', overflowX: 'visible', overflowY: 'visible' }
    };
    const doc = { documentElement: html, body, defaultView: { getComputedStyle: (el) => el.__style } };
    html.ownerDocument = body.ownerDocument = td.ownerDocument = doc;
    const line = [{ left: 30, top: 100, right: 200, bottom: 120, width: 170, height: 20 }];
    const clipped = api.clipRectsByAncestorOverflow(line, td, null, ctx);
    assert.equal(clipped.length, 1, 'html の overflow-y:scroll の負座標で可視本文を切らない');
}

// --- isCharRectSelected: 左端ジャスト選択の細い先頭文字（1, I 等）を落とさず、隣接行は混ぜない ---
{
    const sel = { left: 100, top: 50, right: 300, bottom: 72 };
    const leadingOne = { left: 98.5, right: 103.5, top: 52, bottom: 70 };
    const outsidePrev = { left: 85, right: 94, top: 52, bottom: 70 };
    const grazedAbove = { left: 120, right: 136, top: 32, bottom: 52 };
    assert.equal(api.isCharRectSelected(leadingOne, sel), true, '境界に2px以内で接する細い先頭文字を救う');
    assert.equal(api.isCharRectSelected(outsidePrev, sel), false, '選択枠の外側の文字は拾わない');
    assert.equal(api.isCharRectSelected(grazedAbove, sel), false, '上端に数pxだけ掠った別行は拾わない');
}

// --- collectFromSvgElement: DOM順が逆転したインラインSVG要素を視覚座標順で抽出する ---
{
    const ctx = api.createWorkContext();
    const doc = { defaultView: { getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) } };
    const mk = (text, left, top, width, height) => ({
        textContent: text, ownerDocument: doc,
        getBoundingClientRect: () => ({ left, top, right: left + width, bottom: top + height, width, height })
    });
    // DOM順はエッジラベル(Yes/No)が先、ノード(Start/Check/End)が後ろのMermaid型配置
    const svg = {
        querySelectorAll: () => [
            mk('Yes', 240, 20, 30, 18),
            mk('No', 240, 90, 30, 18),
            mk('Write a draft', 10, 50, 100, 20),
            mk('Approved?', 130, 50, 80, 20),
            mk('Publish', 300, 20, 60, 20),
            mk('Revise', 300, 90, 60, 20)
        ]
    };
    const out = { units: [], textArea: 0 };
    const sel = { left: 0, top: 0, right: 400, bottom: 150, width: 400, height: 150 };
    assert.equal(api.collectFromSvgElement(svg, sel, 60000, sel, null, out, ctx), true);
    assert.deepEqual(out.units.map(u => u.text), ['Yes', 'Publish', 'Write a draft', 'Approved?', 'No', 'Revise']);
}

console.log('dom-text-blocks: ok');
