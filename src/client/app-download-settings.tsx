import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-client-locale/client';
import type {} from '@deepseek-ai/dsh-client-ui-layout/client';

const APP_DOWNLOAD_INFO_PATH = '/api/hapi-dsh/app-download/info';
const APP_DOWNLOAD_FILE_PATH = '/download/dsh-go-latest.apk';

interface AppDownloadInfo {
    readonly available: boolean;
    readonly fileName?: string;
    readonly version?: string;
    readonly buildNumber?: number;
    readonly sizeBytes?: number;
    readonly updatedAt?: number;
    readonly downloadPath?: string;
}

function formatMegabytes(bytes: number | undefined): string {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '—';
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatUpdatedAt(timestamp: number | undefined, zh: boolean): string {
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return '—';
    try {
        return new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en-US', {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
        }).format(new Date(timestamp));
    } catch {
        return new Date(timestamp).toISOString();
    }
}

async function copyText(value: string): Promise<boolean> {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(value);
            return true;
        }
    } catch {
        // Fall back to selection copy below.
    }
    try {
        const input = document.createElement('textarea');
        input.value = value;
        input.setAttribute('readonly', '');
        input.style.position = 'fixed';
        input.style.opacity = '0';
        document.body.append(input);
        input.select();
        const copied = document.execCommand('copy');
        input.remove();
        return copied;
    } catch {
        return false;
    }
}

export function installAppDownloadSettings(ctx: Context): () => void {
    const scope = ctx.inject(['slots', 'locale'], owner => {
        function Section() {
            const language = useSyncExternalStore(
                listener => owner.locale.subscribe(listener),
                () => owner.locale.getSnapshot().active,
            );
            const zh = language.startsWith('zh');
            const tr = (en: string, cn: string): string => (zh ? cn : en);
            const [info, setInfo] = useState<AppDownloadInfo | null>(null);
            const [loading, setLoading] = useState(true);
            const [error, setError] = useState<string | null>(null);
            const [copied, setCopied] = useState(false);
            const mountedRef = useRef(true), fetchCtrlRef = useRef<AbortController | null>(null), copyTimerRef = useRef<number | null>(null), loadingRef = useRef(false);
            const loadInfo = useCallback(async (signal?: AbortSignal) => {
                if (!signal && loadingRef.current) return;
                if (fetchCtrlRef.current && fetchCtrlRef.current.signal !== signal) fetchCtrlRef.current.abort();
                const own = signal ? null : new AbortController(); if (own) fetchCtrlRef.current = own;
                const activeSignal = signal ?? own?.signal; loadingRef.current = true; setLoading(true); setError(null);
                try {
                    const response = await fetch(APP_DOWNLOAD_INFO_PATH, { method: 'GET', credentials: 'same-origin', cache: 'no-store', ...(activeSignal ? { signal: activeSignal } : {}) });
                    if (!response.ok) throw new Error(zh ? '暂时无法读取安装包信息，请稍后重试。' : 'Could not load package details right now.');
                    const payload = (await response.json()) as AppDownloadInfo;
                    if (mountedRef.current && !activeSignal?.aborted) setInfo(payload);
                } catch (reason) {
                    if ((reason as { name?: string } | null)?.name === 'AbortError' || !mountedRef.current || activeSignal?.aborted) return;
                    setError(zh ? '暂时无法读取安装包信息，仍可尝试直接下载最新 APK。' : 'Could not load package metadata; you can still try downloading the latest APK directly.');
                } finally {
                    if (own && fetchCtrlRef.current === own) fetchCtrlRef.current = null;
                    loadingRef.current = false;
                    if (mountedRef.current && !activeSignal?.aborted) setLoading(false);
                }
            }, [zh]);

            useEffect(() => {
                mountedRef.current = true;
                const controller = new AbortController(); fetchCtrlRef.current = controller;
                void loadInfo(controller.signal);
                return () => { mountedRef.current = false; controller.abort(); fetchCtrlRef.current?.abort(); fetchCtrlRef.current = null; if (copyTimerRef.current !== null) { window.clearTimeout(copyTimerRef.current); copyTimerRef.current = null; } };
            }, [loadInfo]);

            const hasSignedLink = Boolean(info?.downloadPath);
            const downloadHref = info?.downloadPath ?? APP_DOWNLOAD_FILE_PATH;
            const versionText = info?.version
                ? `${info.version}${info.buildNumber !== undefined ? ` (${info.buildNumber})` : ''}`
                : (loading ? tr('Checking…', '正在读取…') : '—');

            const handleCopy = async (): Promise<void> => {
                let fullUrl: string;
                try { fullUrl = new URL(downloadHref, window.location.origin).toString(); } catch { fullUrl = new URL(APP_DOWNLOAD_FILE_PATH, window.location.origin).toString(); }
                if ((await copyText(fullUrl)) && mountedRef.current) {
                    setCopied(true);
                    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
                    copyTimerRef.current = window.setTimeout(() => { copyTimerRef.current = null; if (mountedRef.current) setCopied(false); }, 2500);
                }
            };

            return (
                <section className="hapi-appearance-settings" aria-label={tr('Download App', '下载 App')} data-hapi-app-download-settings>
                    <h2>{tr('Download App', '下载 App')}</h2>
                    <p>{tr(
                        'Install the Android app on your phone. This link always serves the newest release APK built on this machine.',
                        '在手机上安装 Android 客户端。此入口始终提供当前最新的安装包，无需手动更换链接。',
                    )}</p>
                    <fieldset>
                        <legend>DSH Go · Android (ARM64)</legend>
                        <div style={{ display: 'grid', gap: '10px', marginBottom: '14px' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px' }}>
                                <span>{tr('Latest version', '最新版本')}</span>
                                <strong>{versionText}</strong>
                            </div>
                            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px' }}>
                                <span>{tr('Updated', '构建时间')}</span>
                                <span>{formatUpdatedAt(info?.updatedAt, zh)}</span>
                            </div>
                            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px' }}>
                                <span>{tr('Package size', '安装包大小')}</span>
                                <span>{formatMegabytes(info?.sizeBytes)}</span>
                            </div>
                        </div>
                        {info?.available === false && !loading && (
                            <p role="status">{tr(
                                'No release APK was found on this machine yet.',
                                '当前尚未找到可用的 Android 安装包。',
                            )}</p>
                        )}
                        {error && <p role="alert">{error}</p>}
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center' }} data-hapi-link-behavior="native">
                            {info?.available !== false && (
                                <a
                                    href={downloadHref}
                                    download={info?.fileName ?? 'DSH-Go-arm64.apk'}
                                    data-hapi-app-download-button
                                    style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        padding: '6px 14px',
                                        borderRadius: '6px',
                                        background: 'var(--dsw-alias-label-primary)',
                                        color: 'var(--dsw-alias-bg-base, #fff)',
                                        textDecoration: 'none',
                                        fontWeight: 600,
                                    }}
                                >
                                    {tr('Download latest APK', '下载最新 APK')}
                                </a>
                            )}
                            {info?.available !== false && hasSignedLink && (
                                <button type="button" onClick={() => { void handleCopy(); }} data-hapi-app-download-copy>
                                    {copied ? tr('Link copied', '已复制下载链接') : tr('Copy download link', '复制下载链接')}
                                </button>
                            )}
                            <button type="button" onClick={() => { void loadInfo(); }} disabled={loading}>
                                {loading ? tr('Refreshing…', '正在刷新…') : tr('Refresh', '刷新')}
                            </button>
                        </div>
                        <p style={{ marginTop: '12px', marginBottom: 0 }}>
                            {hasSignedLink
                                ? tr(
                                    'Click to download directly, or copy the link to open in your phone browser (valid for 24 hours without signing in again).',
                                    '可直接点击下载，也可复制下载链接发送到手机浏览器打开（24 小时内免登录直下最新包）。',
                                )
                                : tr(
                                    'Click to download directly in this signed-in browser. Refresh once package details load to copy a shareable phone link.',
                                    '可在当前已登录浏览器中直接点击下载；刷新读取安装包信息后可复制手机免登录下载链接。',
                                )}
                        </p>
                    </fieldset>
                </section>
            );
        }

        return owner.slots.inject('settings.section', () =>
            owner.slots.register(
                {
                    name: 'settings.section',
                    id: 'hapi-app-download',
                    order: 34,
                    label: () => (owner.locale.getSnapshot().active.startsWith('zh') ? '下载 App' : 'Download App'),
                },
                Section,
            ),
        );
    });
    return () => { void scope.dispose(); };
}
