import { loadCapture } from './client-chunks.ts';
import { SHARE_MAX_MEDIA } from './turn-share-model.ts';

export function readShareSurfaceStyles(surface: HTMLElement): Readonly<Record<string, string>> {
    const computed = getComputedStyle(surface), styles: Record<string, string> = {};
    for (const key of computed) if (key.startsWith('--')) styles[key] = computed.getPropertyValue(key);
    for (const key of ['font-family', 'font-size', 'line-height', 'color', 'color-scheme']) styles[key] = computed.getPropertyValue(key);
    return styles;
}

export async function inlineShareImageUrl(
    original: string,
    signal: AbortSignal,
    sourceFetch: typeof fetch = fetch,
): Promise<string> {
    if (original.startsWith('data:')) return original;
    try {
        const url = new URL(original, location.href);
        if (!['blob:', 'data:', 'https:', 'http:'].includes(url.protocol)) return original;
        const fetchImage = url.origin === location.origin && (url.protocol === 'https:' || url.protocol === 'http:') ? sourceFetch : fetch;
        const response = await fetchImage(url, { signal, mode: 'cors', credentials: 'same-origin' });
        if (!response.ok) return original;
        const blob = await response.blob();
        if (blob.size > SHARE_MAX_MEDIA) return original;
        return await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            const cleanup = () => { signal.removeEventListener('abort', onAbort); };
            const onAbort = () => { reader.abort(); };
            reader.onload = () => { cleanup(); resolve(String(reader.result)); };
            reader.onerror = () => { cleanup(); resolve(original); };
            reader.onabort = () => { cleanup(); reject(signal.reason ?? new DOMException('Export aborted.', 'AbortError')); };
            if (signal.aborted) { onAbort(); return; }
            signal.addEventListener('abort', onAbort, { once: true });
            reader.readAsDataURL(blob);
        });
    } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') throw err;
        return original;
    }
}

let cachedCssSignature = '';
let cachedDedupedCss = '';

function collectDedupedDocumentCss(): string {
    const sheets = document.styleSheets;
    let sig = `${sheets.length}:`;
    for (let i = 0; i < sheets.length; i++) {
        const sheet = sheets[i]!;
        const owner = sheet.ownerNode as HTMLElement | null;
        sig += `${sheet.href ?? owner?.textContent?.length ?? 0},`;
    }
    if (sig === cachedCssSignature && cachedDedupedCss) return cachedDedupedCss;

    const seenSheets = new Set<string>();
    const chunks: string[] = [];
    for (let i = 0; i < sheets.length; i++) {
        const sheet = sheets[i]!;
        let rules: CSSRuleList;
        try {
            rules = sheet.cssRules;
        } catch {
            continue;
        }
        const parts: string[] = [];
        for (let j = 0; j < rules.length; j++) {
            const text = rules[j]!.cssText;
            if (!text || text.startsWith('@import')) continue;
            parts.push(text);
        }
        if (parts.length === 0) continue;
        const joined = parts.join('\n');
        if (seenSheets.has(joined)) continue;
        seenSheets.add(joined);
        chunks.push(joined);
    }
    cachedCssSignature = sig;
    cachedDedupedCss = chunks.join('\n');
    return cachedDedupedCss;
}

function escapeCdata(css: string): string {
    return css.replace(/\]\]>/gu, ']]]]><![CDATA[>');
}

function resolveBackgroundColor(node: HTMLElement): string {
    const bg = getComputedStyle(node).backgroundColor;
    if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') return bg;
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    if (bodyBg && bodyBg !== 'rgba(0, 0, 0, 0)' && bodyBg !== 'transparent') return bodyBg;
    return '#ffffff';
}

function canUseNativeSvgRasterizer(): boolean {
    if (typeof XMLSerializer !== 'function' || typeof Image !== 'function') return false;
    if (typeof navigator !== 'undefined' && /jsdom/iu.test(navigator.userAgent)) return false;
    try {
        const probe = document.createElement('canvas');
        probe.width = 1;
        probe.height = 1;
        return Boolean(probe.getContext('2d'));
    } catch {
        return false;
    }
}

async function renderViaNativeSvgForeignObject(
    node: HTMLElement,
    width: number,
    height: number,
    scale: number,
): Promise<Blob> {
    const css = escapeCdata(collectDedupedDocumentCss());
    const clone = node.cloneNode(true) as HTMLElement;
    const bg = resolveBackgroundColor(node);
    // Preserve computed typography & theme tokens on the cloned root so foreignObject matches live view.
    clone.style.width = `${width}px`;
    clone.style.minHeight = `${height}px`;
    clone.style.margin = '0';
    clone.style.backgroundColor = bg;

    const rootEl = document.documentElement;
    const rootAttrs: string[] = ['xmlns="http://www.w3.org/1999/xhtml"'];
    if (rootEl.className) rootAttrs.push(`class="${rootEl.className.replace(/"/gu, '&quot;')}"`);
    if (rootEl.dir) rootAttrs.push(`dir="${rootEl.dir.replace(/"/gu, '&quot;')}"`);
    const theme = rootEl.getAttribute('data-theme');
    if (theme) rootAttrs.push(`data-theme="${theme.replace(/"/gu, '&quot;')}"`);
    const colorScheme = getComputedStyle(rootEl).colorScheme;
    const wrapStyle = `width:${width}px;height:${height}px;margin:0;padding:0;background:${bg};${colorScheme ? `color-scheme:${colorScheme};` : ''}`;
    rootAttrs.push(`style="${wrapStyle.replace(/"/gu, '&quot;')}"`);

    const xhtml = new XMLSerializer().serializeToString(clone);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><style><![CDATA[${css}]]></style><foreignObject x="0" y="0" width="${width}" height="${height}"><div ${rootAttrs.join(' ')}>${xhtml}</div></foreignObject></svg>`;
    const svgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

    const img = new Image();
    img.decoding = 'async';
    await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('SVG foreignObject rasterization failed'));
        img.src = svgUrl;
    });

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0, width, height);

    return new Promise<Blob>((resolve, reject) => {
        try {
            canvas.toBlob(blob => {
                if (blob) resolve(blob);
                else reject(new Error('The browser could not create a PNG image.'));
            }, 'image/png');
        } catch (err) {
            reject(err);
        }
    });
}

/**
 * Render an isolated share preview node to PNG.
 * Uses native SVG <foreignObject> -> Canvas (~150-350ms, 20-50x faster than html2canvas)
 * and falls back transparently to pruned html2canvas (skipping unrelated app DOM) if unsupported.
 */
export async function renderShareNodeToPng(
    node: HTMLElement,
    width: number,
    height: number,
    scale: number,
    active: () => boolean,
): Promise<Blob> {
    if (canUseNativeSvgRasterizer()) {
        try {
            const blob = await renderViaNativeSvgForeignObject(node, width, height, scale);
            if (active()) return blob;
        } catch {
            // Fall through to pruned html2canvas on Safari taint or SVG edge cases.
        }
    }
    const { default: html2canvas } = await loadCapture();
    if (!active()) throw new Error('This share preview is no longer active.');
    const keepTags = new Set(['HTML', 'HEAD', 'BODY', 'STYLE', 'LINK']);
    const canvas = await html2canvas(node, {
        scale,
        backgroundColor: null,
        allowTaint: false,
        useCORS: true,
        logging: false,
        width,
        height,
        imageTimeout: 15_000,
        ignoreElements: (el: Element) => {
            if (el === node || el.contains(node) || node.contains(el)) return false;
            return !keepTags.has(el.tagName);
        },
    });
    return new Promise<Blob>((resolve, reject) => canvas.toBlob(
        blob => blob ? resolve(blob) : reject(new Error('The browser could not create a PNG image.')),
        'image/png',
    ));
}

function escapeHtml(text: string): string {
    return text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;');
}

function renderInlineMarkdown(raw: string): string {
    const codeSlots: string[] = [];
    let s = escapeHtml(raw).replace(/`([^`]+)`/gu, (_m, code: string) => {
        const idx = codeSlots.push(`<code class="hapi-share-inline-code">${code}</code>`) - 1;
        return `\u0000CODE${idx}\u0000`;
    });
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/gu, '<span class="hapi-share-link">$1</span>');
    s = s.replace(/\*\*([^*]+)\*\*/gu, '<strong>$1</strong>');
    s = s.replace(/__([^_]+)__/gu, '<strong>$1</strong>');
    s = s.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/gu, '<em>$1</em>');
    s = s.replace(/~~([^~]+)~~/gu, '<del>$1</del>');
    return s.replace(/\u0000CODE(\d+)\u0000/gu, (_m, idx: string) => codeSlots[Number(idx)] ?? '');
}

/** Lightweight, deterministic Markdown-to-HTML renderer for turns virtualized out of live Chat DOM. */
export function renderSimpleShareMarkdown(markdown: string): string {
    const lines = markdown.replace(/\r\n?/gu, '\n').split('\n');
    const out: string[] = [];
    let i = 0;
    while (i < lines.length) {
        const line = lines[i]!;
        const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
        if (fence) {
            const marker = fence[1]!;
            const codeLines: string[] = [];
            i++;
            while (i < lines.length && !(lines[i]!.trim().startsWith(marker[0]!.repeat(marker.length)) && lines[i]!.trim().replace(new RegExp(`^${marker[0]}+`, 'u'), '').trim() === '')) {
                codeLines.push(lines[i]!);
                i++;
            }
            if (i < lines.length) i++;
            out.push(`<pre class="hapi-share-code-block"><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
            continue;
        }
        if (/^\s*$/u.test(line)) { i++; continue; }
        const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*$/u.exec(line);
        if (heading) {
            const level = heading[1]!.length;
            out.push(`<h${level} class="hapi-share-heading">${renderInlineMarkdown(heading[2]!)}</h${level}>`);
            i++; continue;
        }
        if (/^ {0,3}([-*_])(?:\s*\1){2,}\s*$/u.test(line)) {
            out.push('<hr class="hapi-share-md-hr"/>');
            i++; continue;
        }
        // Pipe table
        if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/u.test(lines[i + 1]!)) {
            const splitRow = (row: string) => row.trim().replace(/^\|/u, '').replace(/\|$/u, '').split('|').map(c => c.trim());
            const headers = splitRow(line);
            i += 2;
            const rows: string[][] = [];
            while (i < lines.length && lines[i]!.includes('|') && !/^\s*$/u.test(lines[i]!)) {
                rows.push(splitRow(lines[i]!));
                i++;
            }
            out.push(`<table class="hapi-share-table"><thead><tr>${headers.map(h => `<th>${renderInlineMarkdown(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${renderInlineMarkdown(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
            continue;
        }
        if (/^ {0,3}>\s?/u.test(line)) {
            const quoteLines: string[] = [];
            while (i < lines.length && /^ {0,3}>\s?/u.test(lines[i]!)) {
                quoteLines.push(lines[i]!.replace(/^ {0,3}>\s?/u, ''));
                i++;
            }
            out.push(`<blockquote class="hapi-share-quote">${renderSimpleShareMarkdown(quoteLines.join('\n'))}</blockquote>`);
            continue;
        }
        const ulMatch = /^(\s*)[-*+]\s+(.+)$/u.exec(line);
        if (ulMatch) {
            const items: string[] = [];
            while (i < lines.length) {
                const m = /^(\s*)[-*+]\s+(.+)$/u.exec(lines[i]!);
                if (!m) break;
                items.push(`<li>${renderInlineMarkdown(m[2]!)}</li>`);
                i++;
            }
            out.push(`<ul class="hapi-share-list">${items.join('')}</ul>`);
            continue;
        }
        const olMatch = /^(\s*)\d+[.)]\s+(.+)$/u.exec(line);
        if (olMatch) {
            const items: string[] = [];
            while (i < lines.length) {
                const m = /^(\s*)\d+[.)]\s+(.+)$/u.exec(lines[i]!);
                if (!m) break;
                items.push(`<li>${renderInlineMarkdown(m[2]!)}</li>`);
                i++;
            }
            out.push(`<ol class="hapi-share-list">${items.join('')}</ol>`);
            continue;
        }
        const paraLines: string[] = [line];
        i++;
        while (i < lines.length && !/^\s*$/u.test(lines[i]!) && !/^ {0,3}(?:#{1,6}\s|```|~~~|>\s?|[-*+]\s|\d+[.)]\s)/u.test(lines[i]!)) {
            paraLines.push(lines[i]!);
            i++;
        }
        out.push(`<p class="hapi-share-para">${paraLines.map(renderInlineMarkdown).join('<br/>')}</p>`);
    }
    return out.join('');
}
