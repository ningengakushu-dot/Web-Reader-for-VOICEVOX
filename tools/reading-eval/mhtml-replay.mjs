// Chrome の Page.captureSnapshot (MHTML) を解析し、http://127.0.0.1 上で
// 外部通信なしに元の DOM・CSS・画像を完全再現配信するためのパーサー兼リゾルバー。
import { readFileSync } from "node:fs";

function decodeQuotedPrintable(str) {
    const joined = str.replace(/=\r?\n/g, "");
    const bytes = [];
    for (let i = 0; i < joined.length; i++) {
        if (joined[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(joined.slice(i + 1, i + 3))) {
            bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
            i += 2;
        } else {
            bytes.push(joined.charCodeAt(i) & 0xff);
        }
    }
    return Buffer.from(bytes);
}

/**
 * MHTML ファイルをパート一覧（HTML本体 + サブリソース Map）に分解する。
 * @param {string} filePath
 */
export function parseMhtml(filePath) {
    const raw = readFileSync(filePath, "latin1");
    const boundaryMatch = raw.match(/boundary="([^"]+)"|boundary=([^\s;]+)/i);
    if (!boundaryMatch) throw new Error(`MHTML boundary not found: ${filePath}`);
    const boundary = boundaryMatch[1] || boundaryMatch[2];
    const partsRaw = raw.split("--" + boundary);
    const resources = new Map();
    let mainPart = null;

    for (const chunk of partsRaw.slice(1)) {
        if (chunk.startsWith("--")) break;
        const sep = chunk.indexOf("\r\n\r\n");
        const sepAlt = sep >= 0 ? sep : chunk.indexOf("\n\n");
        if (sepAlt < 0) continue;
        const headerLen = sep >= 0 ? 4 : 2;
        const headerBlock = chunk.slice(0, sepAlt);
        const bodyRaw = chunk.slice(sepAlt + headerLen).replace(/\r?\n$/, "");

        const headers = {};
        for (const line of headerBlock.split(/\r?\n/)) {
            const idx = line.indexOf(":");
            if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
        const contentType = headers["content-type"] || "application/octet-stream";
        const encoding = (headers["content-transfer-encoding"] || "").toLowerCase();
        const location = headers["content-location"] || "";
        const contentId = (headers["content-id"] || "").replace(/^<|>$/g, "");

        let body;
        if (encoding === "base64") body = Buffer.from(bodyRaw.replace(/\s+/g, ""), "base64");
        else if (encoding === "quoted-printable") body = decodeQuotedPrintable(bodyRaw);
        else body = Buffer.from(bodyRaw, "latin1");

        const part = { contentType, location, contentId, body };
        if (!mainPart && contentType.toLowerCase().includes("text/html")) {
            mainPart = part;
        }
        if (location) resources.set(location, part);
        if (contentId) resources.set(`cid:${contentId}`, part);
    }
    if (!mainPart) throw new Error(`No HTML part in MHTML: ${filePath}`);
    return { mainPart, resources };
}

/**
 * MHTML 内の HTML と CSS 中のサブリソース参照を、ローカル配信 URL (`/mhtml/<id>/res?u=...`) へ書き換えて返す。
 */
export function buildReplayBundle(filePath, prefix) {
    const { mainPart, resources } = parseMhtml(filePath);
    const baseUrl = mainPart.location || "http://example.invalid/";

    const mapUrl = (rawUrl) => {
        if (!rawUrl) return rawUrl;
        const trimmed = rawUrl.trim();
        if (/^(?:data:|javascript:|vbscript:|#)/i.test(trimmed)) return rawUrl;
        if (resources.has(trimmed)) return `${prefix}/res?u=${encodeURIComponent(trimmed)}`;
        try {
            const abs = new URL(trimmed, baseUrl).href;
            if (resources.has(abs)) return `${prefix}/res?u=${encodeURIComponent(abs)}`;
        } catch {}
        return rawUrl;
    };

    const rewriteCss = (cssText, cssBaseUrl) => cssText.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (m, q, u) => {
        if (u.startsWith("data:")) return m;
        if (resources.has(u)) return `url("${prefix}/res?u=${encodeURIComponent(u)}")`;
        try {
            const abs = new URL(u, cssBaseUrl || baseUrl).href;
            if (resources.has(abs)) return `url("${prefix}/res?u=${encodeURIComponent(abs)}")`;
        } catch {}
        return m;
    });

    // HTML の文字コード（Shift_JIS / EUC-JP / UTF-8 等）をヘッダーおよび meta タグから判定して正しくデコードする。
    const headerCharset = (mainPart.contentType.match(/charset\s*=\s*["']?([^"';\s]+)/i) || [])[1];
    const headLatin = mainPart.body.subarray(0, Math.min(4096, mainPart.body.length)).toString("latin1");
    const metaCharset = (headLatin.match(/charset\s*=\s*["']?([A-Za-z0-9_\-]+)/i) || [])[1];
    const charset = (headerCharset || metaCharset || "utf-8").toLowerCase();
    let html;
    try {
        html = new TextDecoder(charset).decode(mainPart.body);
    } catch {
        html = mainPart.body.toString("utf8");
    }
    // UTF-8 として配信するため、meta の旧 charset 宣言（Shift_JIS 等）を UTF-8 に統一する
    html = html.replace(/charset\s*=\s*["']?(?:shift_jis|shift-jis|sjis|x-sjis|euc-jp|iso-2022-jp)["']?/gi, "charset=utf-8");
    // MHTML オフライン再現時の副作用を防ぐため <script> 要素を安全に除去する
    const stripScriptElements = (input) => {
        let out = input;
        while (true) {
            const lower = out.toLowerCase();
            const start = lower.indexOf("<script");
            if (start < 0) break;
            const endTag = lower.indexOf("</script", start + 7);
            if (endTag < 0) {
                out = out.slice(0, start);
                break;
            }
            const closeGt = lower.indexOf(">", endTag + 8);
            out = out.slice(0, start) + (closeGt >= 0 ? out.slice(closeGt + 1) : "");
        }
        return out;
    };
    html = stripScriptElements(html);
    html = html.replace(/(<(?:img|link|source|image)\b[^>]*?\s(?:src|href|xlink:href)\s*=\s*)(["'])([^"']+)\2/gi,
        (m, pre, q, u) => `${pre}${q}${mapUrl(u)}${q}`);
    html = html.replace(/(\ssrcset\s*=\s*)(["'])([^"']+)\2/gi, (m, pre, q, val) => {
        const mapped = val.split(",").map(item => {
            const parts = item.trim().split(/\s+/);
            if (!parts[0]) return item;
            parts[0] = mapUrl(parts[0]);
            return parts.join(" ");
        }).join(", ");
        return `${pre}${q}${mapped}${q}`;
    });
    html = html.replace(/style=(["'])([\s\S]*?)\1/gi, (m, q, s) => `style=${q}${rewriteCss(s, baseUrl)}${q}`);
    html = html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi,
        (m, a, s, b) => `${a}${rewriteCss(s, baseUrl)}${b}`);

    const rewrittenResources = new Map();
    for (const [key, part] of resources.entries()) {
        if (part.contentType.toLowerCase().includes("text/css")) {
            const css = rewriteCss(part.body.toString("utf8"), part.location || baseUrl);
            rewrittenResources.set(key, { contentType: part.contentType, body: Buffer.from(css, "utf8") });
        } else {
            rewrittenResources.set(key, { contentType: part.contentType, body: part.body });
        }
    }

    return {
        html: Buffer.from(html, "utf8"),
        contentType: "text/html; charset=utf-8",
        resources: rewrittenResources
    };
}
