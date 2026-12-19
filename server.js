// ============================================
// 🔥 THE GENESIS - C*RN DOWNLOADER
// 📚 SERVER.JS - COMPLETE BACKEND
// 👨‍💻 By Dev Zikky Tech
// ============================================

// ============================================
// 1. 📦 IMPORTS & DEPENDENCIES
// ============================================

const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const compression = require('compression');
const helmet = require('helmet');
const cors = require('cors');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');

// ============================================
// 1.5 🔐 ENV LOADING (local .env support)
// ============================================
(function loadDotEnv() {
    try {
        const envFile = path.join(__dirname, '.env');
        if (!fs.existsSync(envFile)) return;
        if (typeof process.loadEnvFile === 'function') {
            process.loadEnvFile(envFile);
        } else {
            require('dotenv').config({ path: envFile });
        }
    } catch (e) {}
})();

const app = express();
app.set('json spaces', 2);
app.set('trust proxy', 1);
const PORT = process.env.PORT || 10000;

const DEBUG_LOGS = false;
function debugLog(...args) {
    if (DEBUG_LOGS) console.log('[THE-GENESIS:DEBUG]', new Date().toISOString(), ...args);
}

function describeConfiguredEndpoint(value) {
    try {
        const parsed = new URL(value);
        return `${parsed.origin}${parsed.pathname}`;
    } catch (error) {
        return '(invalid endpoint)';
    }
}

// ============================================
// 2. ⚙️ GLOBAL CONFIGURATION & CONSTANTS
// ============================================

function cleanEnv(name) {
    const raw = process.env[name];
    if (raw === undefined || raw === null) return '';
    return String(raw).trim().replace(/^["'`]+|["'`]+$/g, '').trim();
}

function envUrl(name, fallback, { trailingSlash = false } = {}) {
    let value = cleanEnv(name);
    let source = 'env';

    if (!value) {
        value = fallback;
        source = 'default';
    } else {
        try {
            const u = new URL(value);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('not http(s)');
        } catch (e) {
            debugLog(`Configuration: ${name} is invalid; using its built-in default.`);
            value = fallback;
            source = 'default (invalid env)';
        }
    }

    if (trailingSlash && !value.endsWith('/')) value += '/';
    return { value, source };
}

function envList(name, fallback) {
    const raw = cleanEnv(name);
    if (!raw) return { value: fallback, source: 'default' };

    let items;
    try {
        const parsed = JSON.parse(raw);
        items = Array.isArray(parsed) ? parsed : raw.split(/[,;\s]+/);
    } catch (e) {
        items = raw.split(/[,;\s]+/);
    }

    items = items
        .map(x => String(x)
            .replace(/[\[\]"'`]/g, '')
            .trim()
            .toLowerCase()
            .replace(/^https?:\/\//, '')
            .replace(/\/.*$/, ''))
        .filter(Boolean);

    items = [...new Set(items)];
    if (items.length === 0) {
        debugLog(`Configuration: ${name} is empty or invalid; using its built-in default.`);
        return { value: fallback, source: 'default (invalid env)' };
    }
    return { value: items, source: 'env' };
}

function envPairs(name, fallback) {
    const raw = cleanEnv(name);
    if (!raw) return { value: fallback, source: 'default' };

    const pairs = raw
        .split(/[,;\s]+/)
        .map(p => p.replace(/["'`]/g, '').split('=').map(x => x.trim().toLowerCase()))
        .filter(p => p.length === 2 && p[0] && p[1]);

    if (pairs.length === 0) {
        debugLog(`Configuration: ${name} is invalid; using its built-in default.`);
        return { value: fallback, source: 'default (invalid env)' };
    }
    return { value: pairs, source: 'env' };
}

const _BASE   = envUrl('BASE_URL',   'https://amp.ccxx.com/',        { trailingSlash: true });
const _SEARCH = envUrl('SEARCH_URL', 'https://amp.ccxx.com/search/', { trailingSlash: true });
const _VIDEO  = envUrl('VIDEO_URL',  'https://www.ccxx.com/video-');
const _API    = envUrl('API_URL',    'https://zgenesis.vercel.app');

const URLS = {
    BASE: _BASE.value,
    SEARCH: _SEARCH.value,
    VIDEO: _VIDEO.value,
    API: _API.value
};

const BASE_ORIGIN = new URL(URLS.BASE).origin;
const VIDEO_ORIGIN = new URL(URLS.VIDEO).origin;

function swapToVideoHost(url) {
    try {
        const u = new URL(url);
        const target = new URL(URLS.VIDEO);
        if (u.host === target.host) return null;
        u.protocol = target.protocol;
        u.host = target.host;
        return u.toString();
    } catch (e) {
        return null;
    }
}

const _DOMAINS = envList('SUPPORTED_DOMAINS', [
    'amp.ccxx.com',
    'ccxx.com',
    'cchh.com',
    'thnxx.com',
    'txnhh.com'
]);
const SUPPORTED_DOMAINS = _DOMAINS.value;
const ENFORCE_DOMAIN_CHECK = false;
const HOST_REWRITES = [['txnhh.com', 'ccxx.com']];

function isSupportedHost(url) {
    try {
        const host = new URL(url).hostname.toLowerCase();
        return SUPPORTED_DOMAINS.some(d => host === d || host.endsWith('.' + d));
    } catch (e) {
        return false;
    }
}

function describeMediaUrl(u) {
    if (!u || u === '#') return '(none)';
    try {
        const x = new URL(u);
        let exp = '';
        const m = String(u).match(/(?:,|%2C)(\d{9,11})(?:&|$)/i);
        if (m) {
            const mins = Math.round((Number(m[1]) * 1000 - Date.now()) / 60000);
            exp = mins > 0 ? ` | token valid ~${mins} min` : ` | token EXPIRED ${-mins} min ago`;
        }
        return `${x.origin}${x.pathname}${x.search ? ` ?...(${x.search.length} chars)` : ''}${exp}`;
    } catch (e) {
        return String(u).slice(0, 120);
    }
}

const CACHE = {
    TTL: 1 * 60 * 1000,
    CLEANUP_INTERVAL: 1 * 60 * 1000
};

const TIMEOUTS = {
    REQUEST: 30000,
    SCRAPE: 165000,
    DOWNLOAD: 60000
};

const requestContext = new AsyncLocalStorage();
axios.interceptors.request.use(config => {
    const context = requestContext.getStore();
    if (!context) return config;

    const remaining = context.deadlineAt - Date.now();
    if (remaining <= 0 || context.controller.signal.aborted) {
        throw new axios.CanceledError('Overall request deadline exceeded.');
    }

    const signals = [context.controller.signal, config.signal].filter(Boolean);
    config.signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    const existingTimeout = Number(config.timeout) > 0 ? Number(config.timeout) : TIMEOUTS.REQUEST;
    config.timeout = Math.max(1, Math.min(existingTimeout, remaining));
    return config;
});

const LIMITS = {
    MAX_VIDEOS: 30,
    MAX_FILE_SIZE: 200 * 1024 * 1024,
    MAX_PAGES: 10
};

const HEADERS = {
    USER_AGENT: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    ACCEPT: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    ACCEPT_LANGUAGE: 'en-US,en;q=0.9',
    ACCEPT_ENCODING: 'gzip, deflate, br'
};

const VIDEO_HEADERS = {
    'User-Agent': HEADERS.USER_AGENT,
    'Accept': HEADERS.ACCEPT,
    'Accept-Language': HEADERS.ACCEPT_LANGUAGE
};

const PATHS = {
    TEMP: path.join(__dirname, 'temp'),
    CACHE: path.join(__dirname, 'temp/cache'),
    DOWNLOADS: path.join(__dirname, 'temp/downloads'),
    LOGS: path.join(__dirname, 'logs')
};

const MIME_TYPES = {
    HTML: 'text/html',
    JSON: 'application/json',
    ZIP: 'application/zip',
    VIDEO_MP4: 'video/mp4',
    IMAGE_JPEG: 'image/jpeg',
    IMAGE_PNG: 'image/png'
};

// ============================================
// 3. 🧰 UTILITY FUNCTIONS (HELPERS)
// ============================================

function decodeUnicode(text) {
    if (!text) return text;
    try {
        return text.replace(/\\u([0-9a-fA-F]{4})/g, (match, hex) => {
            return String.fromCharCode(parseInt(hex, 16));
        });
    } catch (e) {
        return text;
    }
}

function decodeHtmlEntities(text) {
    if (!text) return text;
    
    const entities = {
        '&amp;': '&',
        '&lt;': '<',
        '&gt;': '>',
        '&quot;': '"',
        '&#039;': "'",
        '&apos;': "'",
        '&nbsp;': ' ',
        '&colon;': ':',
        '&period;': '.',
        '&comma;': ',',
        '&semi;': ';',
        '&excl;': '!',
        '&quest;': '?',
        '&lpar;': '(',
        '&rpar;': ')',
        '&ndash;': '–',
        '&mdash;': '—',
        '&lsquo;': "'",
        '&rsquo;': "'",
        '&ldquo;': '"',
        '&rdquo;': '"',
        '&ntilde;': 'ñ',
        '&Ntilde;': 'Ñ',
        '&aacute;': 'á',
        '&eacute;': 'é',
        '&iacute;': 'í',
        '&oacute;': 'ó',
        '&uacute;': 'ú',
        '&Aacute;': 'Á',
        '&Eacute;': 'É',
        '&Iacute;': 'Í',
        '&Oacute;': 'Ó',
        '&Uacute;': 'Ú',
        '&agrave;': 'à',
        '&egrave;': 'è',
        '&igrave;': 'ì',
        '&ograve;': 'ò',
        '&ugrave;': 'ù',
        '&ccedil;': 'ç',
        '&Ccedil;': 'Ç',
        '&szlig;': 'ß'
    };
    
    return text.replace(/&[a-zA-Z]+;/g, (match) => {
        return entities[match] || match;
    });
}

function decodeText(text) {
    if (!text) return text;
    return decodeHtmlEntities(decodeUnicode(text));
}

function formatFileSize(bytes) {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

function formatDuration(duration) {
    if (!duration || duration === 'N/A') return '00:00';
    
    let formatted = duration.replace(/^00h\s*/, '');
    formatted = formatted.replace(/^00 hour,?\s*/i, '');
    formatted = formatted.replace(/^0+(\d+)/, '$1');
    formatted = formatted.trim();
    
    if (formatted.includes('minute') || formatted.includes('second')) {
        formatted = formatted
            .replace(/minutes?/g, 'mins')
            .replace(/seconds?/g, 'secs')
            .replace(/hours?/g, 'hrs');
    }
    
    if (formatted.match(/(\d+)\s*min\s*(\d+)\s*s/)) {
        formatted = formatted.replace(/(\d+)\s*min\s*(\d+)\s*s/, '$1 mins, $2 secs');
    }
    
    if (formatted.match(/(\d+)min\s*(\d+)s/)) {
        formatted = formatted.replace(/(\d+)min\s*(\d+)s/, '$1 mins, $2 secs');
    }
    
    if (formatted.match(/^(\d+)min$/)) {
        formatted = formatted.replace(/(\d+)min/, '$1 mins');
    }
    
    if (formatted.match(/^(\d+)s$/)) {
        formatted = formatted.replace(/(\d+)s/, '$1 secs');
    }
    
    return formatted;
}

function getWebsiteName(url) {
    try {
        const urlObj = new URL(url);
        let name = urlObj.hostname.replace('www.', '').split('.')[0];
        return name.replace(/[^a-zA-Z0-9]/g, '_');
    } catch (e) {
        return 'website';
    }
}

function getVideoIdFromUrl(url) {
    try {
        const match = url.match(/video-([a-zA-Z0-9]+)/);
        return match ? match[1] : null;
    } catch (e) {
        return null;
    }
}

// Parse a video URL into origin, video id and trailing slug.
// Drops numeric / THUMBNUM placeholder segments that are not real video IDs.
function extractVideoPathParts(url) {
    try {
        const u = new URL(url);
        const match = u.pathname.match(/\/video-([a-zA-Z0-9]+)(?:\/(.*))?$/i);
        if (!match) return null;

        const id = match[1];
        const rest = (match[2] || '').replace(/\/+$/, '');
        const rawSegments = rest ? rest.split('/').filter(Boolean) : [];
        const cleanedSegments = rawSegments.filter(seg =>
            !/^\d+$/.test(seg) && seg.toUpperCase() !== 'THUMBNUM'
        );
        const slug = cleanedSegments.length ? cleanedSegments[cleanedSegments.length - 1] : '';

        return { origin: u.origin, host: u.host, id, slug, rawSegments, cleanedSegments };
    } catch (e) {
        return null;
    }
}

// Always strip /<digits>/THUMBNUM/ artifact segments, even if the host is
// not listed in SUPPORTED_DOMAINS (e.g. thnxxvideos.me gallery links).
function cleanVideoUrl(url, title) {
    if (!url) return url;

    try {
        // Remove double slashes
        url = url.replace(/(https?:\/\/[^\/]+)\/+/g, '$1/');
        url = url.replace(/([^:])\/+/g, '$1/');

        const parts = extractVideoPathParts(url);
        if (parts) {
            const baseUrl = `${parts.origin}/video-${parts.id}`;
            let slug = parts.slug;

            if (!slug && title && title !== 'Untitled') {
                slug = title
                    .toLowerCase()
                    .replace(/[^a-z0-9\s-]/g, '')
                    .replace(/\s+/g, '_')
                    .replace(/_+/g, '_')
                    .replace(/^_+|_+$/g, '')
                    .trim();
            }

            if (slug) {
                return `${baseUrl}/${slug}`;
            }
            return baseUrl;
        }

        // Fallback cleaning for non-standard paths
        let cleaned = url;
        cleaned = cleaned.replace(/\/THUMBNUM\/[^\/]+$/, '');
        cleaned = cleaned.replace(/\/[0-9]+\/$/, '/');
        cleaned = cleaned.replace(/\/[0-9]+$/, '');
        cleaned = cleaned.replace(/\/$/, '');
        cleaned = cleaned.replace(/([^:])\/+/g, '$1/');

        return cleaned || url;
    } catch (e) {
        return url;
    }
}

function cleanUrlForScraping(url) {
    if (!url) return url;
    
    try {
        let cleanUrl = url.split('?')[0];
        cleanUrl = cleanUrl.split('#')[0];
        cleanUrl = cleanUrl.replace(/\/$/, '');
        
        for (const [from, to] of HOST_REWRITES) {
            cleanUrl = cleanUrl.split(from).join(to);
        }
        
        cleanUrl = cleanUrl.replace(/^http:/, 'https:');
        return cleanUrl;
    } catch (e) {
        return url;
    }
}

// Build ordered, deduplicated candidate URLs to try for a video page.
function buildVideoUrlCandidates(rawUrl) {
    const candidates = [];
    const seen = new Set();

    const add = (candidate) => {
        if (!candidate) return;
        const normalized = cleanUrlForScraping(candidate);
        if (!normalized || seen.has(normalized)) return;
        seen.add(normalized);
        candidates.push(normalized);
    };

    // 1. URL as received
    add(rawUrl);

    const parts = extractVideoPathParts(rawUrl);
    if (parts) {
        // 2. Short slug URL on the ORIGINAL host (matches working search format)
        if (parts.slug) {
            add(`${parts.origin}/video-${parts.id}/${parts.slug}`);
        }
        // 3. Short ID-only URL on the ORIGINAL host
        add(`${parts.origin}/video-${parts.id}/`);

        // 4. Same short candidates on the VIDEO_URL host (if different)
        try {
            const videoOrigin = new URL(URLS.VIDEO).origin;
            if (videoOrigin !== parts.origin) {
                if (parts.slug) add(`${videoOrigin}/video-${parts.id}/${parts.slug}`);
                add(`${videoOrigin}/video-${parts.id}/`);
            }
        } catch (_) {}
    }

    // 5. Existing alternate-host swap
    const alt = swapToVideoHost(rawUrl);
    if (alt) add(alt);

    // 6. Configured VIDEO_URL + video id
    const videoId = getVideoIdFromUrl(rawUrl);
    if (videoId) add(`${URLS.VIDEO}${videoId}/`);

    return candidates;
}

// ============================================
// 4. 💾 CACHE MANAGEMENT
// ============================================

const cache = new Map();

function getCached(key) {
    if (!cache.has(key)) return null;
    
    const entry = cache.get(key);
    const now = Date.now();
    
    if (now - entry.timestamp > CACHE.TTL) {
        cache.delete(key);
        return null;
    }
    
    return entry.data;
}

function setCached(key, data) {
    cache.set(key, {
        data: data,
        timestamp: Date.now()
    });
}

function isCachedValid(key) {
    return getCached(key) !== null;
}

function clearCache() {
    cache.clear();
    debugLog('Cache cleared.');
}

function cleanExpiredCache(now = Date.now()) {
    let count = 0;
    for (const [key, entry] of cache) {
        if (now - entry.timestamp > CACHE.TTL) {
            cache.delete(key);
            count++;
        }
    }
    if (count > 0) debugLog(`Cleaned ${count} expired cache entries.`);
}

function getCacheKey(url, params = {}) {
    const paramStr = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join('&');
    return paramStr ? `${url}?${paramStr}` : url;
}

let lastCacheCleanup = 0;
function cleanupCacheOnRequest() {
    const now = Date.now();
    if (now - lastCacheCleanup < CACHE.CLEANUP_INTERVAL) return;
    lastCacheCleanup = now;
    cleanExpiredCache(now);
}

// ============================================
// 5. 🌐 SCRAPING LOGIC
// ============================================

async function fetchPage(url) {
    try {
        const response = await axios.get(url, {
            headers: HEADERS,
            timeout: TIMEOUTS.REQUEST,
            maxRedirects: 5
        });
        return response.data;
    } catch (error) {
        console.error(`❌ Fetch error for ${describeMediaUrl(url)}:`, error.message);
        throw error;
    }
}

async function fetchVideoPage(url, info = {}) {
    const t0 = Date.now();
    debugLog(`GET video page: ${describeMediaUrl(url)}`);
    try {
        const response = await axios.get(url, {
            headers: VIDEO_HEADERS,
            timeout: TIMEOUTS.REQUEST,
            maxRedirects: 5
        });
        const data = response.data;
        const len = typeof data === 'string' ? data.length : JSON.stringify(data || '').length;
        info.status = response.status;
        info.finalUrl = (response.request && response.request.res && response.request.res.responseUrl) || url;
        info.contentType = response.headers && response.headers['content-type'];
        info.length = len;
        debugLog(`Upstream responded ${response.status} in ${Date.now() - t0}ms | type=${info.contentType} | ${len} chars | final=${describeMediaUrl(info.finalUrl)}`);
        return data;
    } catch (error) {
        const status = error.response && error.response.status;
        info.status = status || error.code || 'ERR';
        debugLog(`❌ Video page fetch FAILED after ${Date.now() - t0}ms | status=${status || 'none'} | code=${error.code || '-'} | msg=${error.message}`);
        if (error.response && error.response.data) {
            const body = typeof error.response.data === 'string' ? error.response.data : JSON.stringify(error.response.data);
            debugLog(`❌ Response body starts: ${body.slice(0, 300).replace(/\s+/g, ' ')}`);
        }
        console.error(`❌ Fetch error for ${describeMediaUrl(url)}:`, error.message);
        throw error;
    }
}

async function probeMediaUrl(mediaUrl) {
    const results = [];
    let siteReferer = '';
    try { siteReferer = new URL(URLS.API).origin + '/'; } catch (e) { siteReferer = ''; }

    const tests = [{ label: 'no Referer', headers: {} }];
    if (siteReferer) tests.push({ label: `Referer ${siteReferer}`, headers: { Referer: siteReferer } });

    for (const t of tests) {
        try {
            const r = await axios.get(mediaUrl, {
                headers: { 'User-Agent': VIDEO_HEADERS['User-Agent'], Range: 'bytes=0-1', ...t.headers },
                responseType: 'stream',
                timeout: 15000,
                maxRedirects: 3,
                validateStatus: () => true
            });
            const row = {
                test: t.label,
                status: r.status,
                contentType: r.headers['content-type'],
                contentLength: r.headers['content-length'],
                contentRange: r.headers['content-range']
            };
            results.push(row);
            debugLog(`🧪 CDN probe [${t.label}] → ${row.status} | type=${row.contentType} | length=${row.contentLength} | range=${row.contentRange}`);
            if (r.data && r.data.destroy) r.data.destroy();
        } catch (e) {
            results.push({ test: t.label, error: e.message });
            debugLog(`🧪 CDN probe [${t.label}] failed: ${e.message}`);
        }
    }
    return results;
}

function scrapeVideos(html, sourceUrl) {
    const videos = [];
    const videoRegex = /<div class="video">(.*?)<\/div>\s*(?=<div class="video">|$)/gs;
    let match;
    let index = 0;
    
    while ((match = videoRegex.exec(html)) !== null) {
        index++;
        const videoBlock = match[1];
        if (!videoBlock || videoBlock.trim().length < 50) continue;
        
        let videoUrl = null;
        const urlMatch = videoBlock.match(/<div class="video-thumb">\s*<a\s+href="([^"]+)"[^>]*>/);
        if (urlMatch) videoUrl = urlMatch[1];
        
        let thumbnail = null;
        const thumbMatch = videoBlock.match(/<amp-img[^>]+src="([^"]+)"[^>]*>/);
        if (thumbMatch) thumbnail = thumbMatch[1];
        
        let title = null;
        const titlePatterns = [
            /<p class="title">\s*<a[^>]+title="([^"]+)"[^>]*>/,
            /<p class="title">\s*<a[^>]*>([^<]+)<\/a>/,
            /<div class="thumb-under">.*?<a[^>]+title="([^"]+)"[^>]*>/s
        ];
        for (const pattern of titlePatterns) {
            const m = videoBlock.match(pattern);
            if (m) { title = m[1].trim(); break; }
        }
        title = title || 'Untitled';
        
        let uploader = null;
        const uploaderMatch = videoBlock.match(/<a class="uploader"[^>]*>([^<]+)<\/a>/);
        if (uploaderMatch) uploader = uploaderMatch[1].trim();
        
        let length = 'N/A';
        const lengthMatch = videoBlock.match(/<div class="length">([^<]+)<\/div>/);
        if (lengthMatch) length = lengthMatch[1].trim();
        
        let quality = 'N/A';
        const qualityMatch = videoBlock.match(/<span class="video-hd">([^<]+)<\/span>/);
        if (qualityMatch) quality = qualityMatch[1].trim();
        
        let views = 'N/A';
        const viewsMatch = videoBlock.match(/<div class="views">([^<]+)<\/div>/);
        if (viewsMatch) views = viewsMatch[1].trim();

        if (videoUrl) {
            videoUrl = cleanVideoUrl(videoUrl, title);
        }

        if (title && title !== 'Untitled') {
            videos.push({
                id: getVideoIdFromUrl(videoUrl) || `video_${index}`,
                url: videoUrl || '#',
                thumbnail: thumbnail || '',
                title: decodeText(title),
                uploader: uploader || 'Unknown',
                duration: length,
                quality: quality,
                views: views
            });
        }
    }
    
    return videos;
}

function createEmptyVideoDetails() {
    return {
        title: 'Untitled',
        uploader: 'Unknown',
        duration: '00:00',
        quality: '1080p',
        rating: '100%',
        likes: '0',
        dislikes: '0',
        views: 'None',
        tags: [],
        thumbnail: '',
        videoUrl: '#',
        downloadUrl: '#',
        canonicalUrl: null,
        relatedVideos: []
    };
}

function scrapeVideoDetails(html) {
    const details = createEmptyVideoDetails();
    
    const titleMatch = html.match(/<div class="video-title">\s*<strong>([^<]+)<\/strong>/);
    if (titleMatch) {
        details.title = decodeText(titleMatch[1].trim());
    }
    
    const metadataSpanMatch = html.match(/<span class="metadata">(.*?)<\/span>/s);
    if (metadataSpanMatch) {
        const metaContent = metadataSpanMatch[1];
        
        const uploaderMatch = metaContent.match(/<a class="gold-plate"[^>]*>([^<]+)<\/a>/);
        if (uploaderMatch) {
            details.uploader = decodeText(uploaderMatch[1].trim());
        }
        
        const durationMatch = metaContent.match(/(\d+min)/);
        if (durationMatch) details.duration = durationMatch[1];
        
        const qualityMatch = metaContent.match(/(\d+p)/);
        if (qualityMatch) details.quality = qualityMatch[1];
    }
    
    const ratingMatch = html.match(/<span class="rating-box value">([^<]+)<\/span>/);
    if (ratingMatch) details.rating = ratingMatch[1].trim();

    const likesMatch = html.match(/<a class="vote-action-good[^>]*>.*?<span class="value">([^<]+)<\/span>/s);
    if (likesMatch) details.likes = likesMatch[1].trim();

    const dislikesMatch = html.match(/<a class="vote-action-bad[^>]*>.*?<span class="value">([^<]+)<\/span>/s);
    if (dislikesMatch) details.dislikes = dislikesMatch[1].trim();

    const jsonLdMatch = html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s);
    if (jsonLdMatch) {
        try {
            const jsonData = JSON.parse(jsonLdMatch[1]);
            
            if (jsonData.interactionStatistic) {
                details.views = jsonData.interactionStatistic.userInteractionCount?.toLocaleString() || 'N/A';
            }
            
            if (jsonData.thumbnailUrl && jsonData.thumbnailUrl.length > 0) {
                details.thumbnail = jsonData.thumbnailUrl[0];
            }
            
            if (jsonData.duration) {
                const durMatch = jsonData.duration.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
                if (durMatch) {
                    let hours = durMatch[1] ? `${durMatch[1]} hour${durMatch[1] > 1 ? 's' : ''}` : '';
                    let mins = durMatch[2] ? `${durMatch[2]} minute${durMatch[2] > 1 ? 's' : ''}` : '';
                    let secs = durMatch[3] ? `${durMatch[3]} second${durMatch[3] > 1 ? 's' : ''}` : '';
                    
                    let formatted = '';
                    if (hours) formatted += hours;
                    if (mins) { if (formatted) formatted += ', '; formatted += mins; }
                    if (secs) { if (formatted) formatted += ', '; formatted += secs; }
                    if (formatted) details.duration = formatted;
                }
            }
            
            if (jsonData.contentUrl) {
                details.videoUrl = jsonData.contentUrl;
                
                if (jsonData.contentUrl.includes('&download=')) {
                    details.downloadUrl = jsonData.contentUrl;
                } else {
                    const filename = details.title
                        .toLowerCase()
                        .replace(/[^a-z0-9]/g, '_')
                        .replace(/_+/g, '_')
                        .trim();
                    
                    const baseUrl = jsonData.contentUrl.split('?')[0];
                    const securePart = jsonData.contentUrl.split('?')[1];
                    
                    if (baseUrl && securePart) {
                        details.downloadUrl = `${baseUrl}?${securePart}&download=ccxx_${filename}_SD.mp4`;
                    } else {
                        details.downloadUrl = jsonData.contentUrl;
                    }
                }
            }

            if (typeof jsonData['@id'] === 'string' && jsonData['@id']) {
                details.canonicalUrl = decodeText(jsonData['@id']);
            } else if (typeof jsonData.url === 'string' && jsonData.url) {
                details.canonicalUrl = decodeText(jsonData.url);
            }
        } catch (e) {
            console.error('JSON-LD parse error:', e.message);
        }
    }

    const canonicalLinkMatch = html.match(/<link\s+[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["'][^>]*>/i);
    if (canonicalLinkMatch) {
        details.canonicalUrl = decodeText(canonicalLinkMatch[1]);
    }

    if (!details.videoUrl || details.videoUrl === '#') {
        const videoSrcMatch = html.match(/<video[^>]*src="([^"]+)"/);
        if (videoSrcMatch) details.videoUrl = videoSrcMatch[1];
    }

    details.duration = formatDuration(details.duration);
    
    const tagsMatch = html.match(/<div class="metadata-row video-tags">.*?<\/div>/s);
    if (tagsMatch) {
        const tagRegex = /<a class="is-keyword"[^>]*>([^<]+)<\/a>/g;
        let tagMatch;
        while ((tagMatch = tagRegex.exec(tagsMatch[0])) !== null) {
            details.tags.push(decodeText(tagMatch[1].trim()));
        }
    }
    
    const relatedMatch = html.match(/var video_related=\[(.*?)\];/s);
    if (relatedMatch) {
        try {
            const videoObjects = relatedMatch[1].match(/\{[^}]*\}/g);
            const seenIds = new Set();
            
            if (videoObjects) {
                for (const objStr of videoObjects) {
                    try {
                        const urlMatch = objStr.match(/"u":"([^"]+)"/);
                        const relUrl = urlMatch ? urlMatch[1].replace(/\\/g, '') : '';
                        const titleMatch = objStr.match(/"t":"([^"]+)"/);
                        const durationMatch = objStr.match(/"d":"([^"]+)"/);
                        const viewsMatch = objStr.match(/"n":"([^"]+)"/);
                        const ratingMatch = objStr.match(/"r":"([^"]+)"/);
                        const uploaderMatch = objStr.match(/"p":"([^"]+)"/);
                        
                        let thumbnail = '';
                        const thumbMatch = objStr.match(/"i":"([^"]+)"/);
                        if (thumbMatch) thumbnail = thumbMatch[1];
                        
                        if (!thumbnail || thumbnail.includes('undefined') || thumbnail.includes('null')) {
                            const m = objStr.match(/"il":"([^"]+)"/);
                            if (m) thumbnail = m[1];
                        }
                        if (!thumbnail || thumbnail.includes('undefined') || thumbnail.includes('null')) {
                            const m = objStr.match(/"if":"([^"]+)"/);
                            if (m) thumbnail = m[1];
                        }
                        if (!thumbnail || thumbnail.includes('undefined') || thumbnail.includes('null')) {
                            const m = objStr.match(/"ip":"([^"]+)"/);
                            if (m) thumbnail = m[1];
                        }
                        if (!thumbnail || thumbnail.includes('undefined') || thumbnail.includes('null')) {
                            const m = objStr.match(/"mu":"([^"]+)"/);
                            if (m) thumbnail = m[1];
                        }
                        
                        if (thumbnail) {
                            thumbnail = thumbnail.replace(/\\/g, '');
                            if (!thumbnail.startsWith('http')) {
                                if (thumbnail.startsWith('//')) {
                                    thumbnail = `https:${thumbnail}`;
                                } else {
                                    thumbnail = `${BASE_ORIGIN}${thumbnail}`;
                                }
                            }
                        }
                        
                        if (titleMatch) {
                            const videoId = relUrl ? relUrl.split('/').pop() : '';
                            if (seenIds.has(videoId)) continue;
                            seenIds.add(videoId);
                            
                            let fullUrl = relUrl || '#';
                            if (fullUrl && !fullUrl.startsWith('http')) {
                                fullUrl = `${VIDEO_ORIGIN}${fullUrl}`;
                            }
                            // Clean related video URLs so they match the working short format
                            if (fullUrl && fullUrl !== '#') {
                                fullUrl = cleanVideoUrl(fullUrl, decodeText(titleMatch[1].trim()));
                            }
                            
                            details.relatedVideos.push({
                                url: fullUrl,
                                thumbnail: thumbnail || '',
                                title: decodeText(titleMatch[1].trim()),
                                duration: durationMatch ? durationMatch[1] : '00:00',
                                views: viewsMatch ? viewsMatch[1] : '208',
                                rating: ratingMatch ? ratingMatch[1] : '100%',
                                uploader: uploaderMatch ? decodeText(uploaderMatch[1].trim()) : 'The Naughty'
                            });
                        }
                    } catch (e) {
                        console.error('Error parsing related video:', e.message);
                    }
                }
            }
        } catch (e) {
            console.error('Error parsing related videos:', e.message);
        }
    }

    debugLog(`📄 Parsed: title="${details.title}" | uploader=${details.uploader} | jsonLd=${jsonLdMatch ? 'yes' : 'NO'} | video=${describeMediaUrl(details.videoUrl)} | download=${details.downloadUrl && details.downloadUrl !== '#' ? 'yes' : 'NO'} | tags=${details.tags.length} | related=${details.relatedVideos.length}`);
    if (!details.videoUrl || details.videoUrl === '#') {
        const pageTitle = (html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1];
        debugLog(`⚠️ NO VIDEO URL FOUND. Page <title>: "${pageTitle}" | html starts: ${String(html).slice(0, 300).replace(/\s+/g, ' ')}`);
    }

    return details;
}

async function scrapeHomepage() {
    try {
        const html = await fetchPage(URLS.BASE);
        const videos = scrapeVideos(html, URLS.BASE);
        return {
            videos: videos,
            total: videos.length,
            source: URLS.BASE,
            hasMore: videos.length >= LIMITS.MAX_VIDEOS
        };
    } catch (error) {
        console.error('❌ Homepage scrape error:', error.message);
        throw error;
    }
}

async function scrapeSearch(query) {
    try {
        const searchUrl = `${URLS.SEARCH}${encodeURIComponent(query)}`;
        const html = await fetchPage(searchUrl);
        const videos = scrapeVideos(html, searchUrl);
        return {
            videos: videos,
            total: videos.length,
            query: query,
            source: searchUrl,
            hasMore: videos.length >= LIMITS.MAX_VIDEOS
        };
    } catch (error) {
        console.error('❌ Search scrape error:', error.message);
        throw error;
    }
}

async function scrapeVideo(videoId) {
    try {
        const videoUrl = `${URLS.VIDEO}${videoId}/`;
        const html = await fetchVideoPage(videoUrl);
        const details = scrapeVideoDetails(html);
        details.id = videoId;
        return details;
    } catch (error) {
        console.error('❌ Video scrape error:', error.message);
        throw error;
    }
}

// ============================================
// 6. 📥 DOWNLOAD HANDLER
// ============================================

async function getVideoDownloadUrl(videoId) {
    try {
        const videoUrl = `${URLS.VIDEO}${videoId}/`;
        const html = await fetchVideoPage(videoUrl);
        const details = scrapeVideoDetails(html);
        return details.downloadUrl || details.videoUrl;
    } catch (error) {
        console.error('❌ Download URL error:', error.message);
        throw error;
    }
}

async function streamVideo(videoId, res) {
    try {
        const videoUrl = await getVideoDownloadUrl(videoId);
        
        if (!videoUrl || videoUrl === '#') {
            return res.status(404).json({ error: 'Video not found' });
        }
        
        const response = await axios({
            method: 'GET',
            url: videoUrl,
            responseType: 'stream',
            timeout: TIMEOUTS.DOWNLOAD,
            headers: VIDEO_HEADERS
        });
        
        res.setHeader('Content-Type', MIME_TYPES.VIDEO_MP4);
        res.setHeader('Cache-Control', 'public, max-age=3600');
        response.data.pipe(res);
        
    } catch (error) {
        console.error('❌ Stream error:', error.message);
        res.status(500).json({ error: 'Stream failed' });
    }
}

async function downloadVideo(videoId, res) {
    try {
        const videoUrl = await getVideoDownloadUrl(videoId);
        
        if (!videoUrl || videoUrl === '#') {
            return res.status(404).json({ error: 'Video not found' });
        }
        
        const response = await axios({
            method: 'GET',
            url: videoUrl,
            responseType: 'stream',
            timeout: TIMEOUTS.DOWNLOAD,
            headers: VIDEO_HEADERS
        });
        
        const filename = `video_${videoId}.mp4`;
        res.setHeader('Content-Type', MIME_TYPES.VIDEO_MP4);
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        response.data.pipe(res);
        
    } catch (error) {
        console.error('❌ Download error:', error.message);
        res.status(500).json({ error: 'Download failed' });
    }
}

// ============================================
// 7. 🗂️ EXPRESS SERVER SETUP
// ============================================

app.use((req, res, next) => {
    debugLog(`Incoming request: ${req.method} ${req.path}`);
    cleanupCacheOnRequest();
    const controller = new AbortController();
    const deadlineAt = Date.now() + TIMEOUTS.SCRAPE;
    const timer = setTimeout(() => {
        controller.abort(new Error('Overall request deadline exceeded.'));
        if (res.headersSent) {
            res.destroy();
        } else if (!res.writableEnded) {
            res.status(504).json({
                success: false,
                error: { code: 'REQUEST_TIMEOUT', message: 'The request exceeded the 165-second processing limit.' }
            });
        }
    }, TIMEOUTS.SCRAPE);
    res.once('finish', () => clearTimeout(timer));
    res.once('close', () => {
        clearTimeout(timer);
        if (!res.writableEnded) controller.abort(new Error('Client disconnected.'));
    });
    requestContext.run({ controller, deadlineAt }, next);
});

app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://cdnjs.cloudflare.com"],
            scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", "https://cdnjs.cloudflare.com"],
            fontSrc: ["'self'", "https://fonts.gstatic.com", "https://cdnjs.cloudflare.com"],
            mediaSrc: ["'self'", "https:", "blob:"],
            imgSrc: ["'self'", "data:", "https:", "http:", "*"],
            connectSrc: ["'self'", "https://api.mangadex.org", "https://uploads.mangadex.org"]
        }
    }
}));

app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Accept']
}));

app.use(compression());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const PUBLIC_DIR = path.join(__dirname, 'public');
if (process.env.VERCEL !== '1') {
    app.use(express.static(PUBLIC_DIR));
    if (fs.existsSync(PATHS.TEMP)) app.use('/temp', express.static(PATHS.TEMP));
}

const API_RATE_LIMITS = {
    minute: { limit: 40, windowMs: 60 * 1000 },
    hour: { limit: 2500, windowMs: 60 * 60 * 1000 }
};
const apiRateBuckets = new Map();
let lastLocalRateCleanup = 0;
const UPSTASH_REDIS_REST_URL = cleanEnv('UPSTASH_REDIS_REST_URL').replace(/\/+$/, '');
const UPSTASH_REDIS_REST_TOKEN = cleanEnv('UPSTASH_REDIS_REST_TOKEN');
const REDIS_RATE_LIMIT_SCRIPT = `
local minuteCount = redis.call('INCR', KEYS[1])
if minuteCount == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local minuteTtl = redis.call('PTTL', KEYS[1])
local hourCount = redis.call('INCR', KEYS[2])
if hourCount == 1 then redis.call('PEXPIRE', KEYS[2], ARGV[2]) end
local hourTtl = redis.call('PTTL', KEYS[2])
return { minuteCount, minuteTtl, hourCount, hourTtl }
`;

function getClientIp(req) {
    return String(req.ip || req.socket.remoteAddress || 'unknown').replace(/^::ffff:/, '');
}

function cleanupLocalRateBuckets(now = Date.now()) {
    if (now - lastLocalRateCleanup < 10 * 60 * 1000) return;
    lastLocalRateCleanup = now;
    for (const [ip, record] of apiRateBuckets) {
        if (now - record.hour.start >= API_RATE_LIMITS.hour.windowMs &&
            now - record.minute.start >= API_RATE_LIMITS.minute.windowMs) {
            apiRateBuckets.delete(ip);
        }
    }
}

async function getSharedRateCounts(ip) {
    if (!UPSTASH_REDIS_REST_URL || !UPSTASH_REDIS_REST_TOKEN) {
        if (process.env.VERCEL === '1') {
            const error = new Error('Shared Redis credentials are not configured.');
            error.code = 'REDIS_NOT_CONFIGURED';
            throw error;
        }
        const now = Date.now();
        cleanupLocalRateBuckets(now);
        let record = apiRateBuckets.get(ip);
        if (!record) {
            record = { minute: { start: now, count: 0 }, hour: { start: now, count: 0 } };
            apiRateBuckets.set(ip, record);
        }
        for (const key of ['minute', 'hour']) {
            const config = API_RATE_LIMITS[key];
            if (now - record[key].start >= config.windowMs) record[key] = { start: now, count: 0 };
            record[key].count += 1;
        }
        return {
            minuteCount: record.minute.count,
            minuteReset: Math.max(1, Math.ceil((record.minute.start + API_RATE_LIMITS.minute.windowMs - now) / 1000)),
            hourCount: record.hour.count,
            hourReset: Math.max(1, Math.ceil((record.hour.start + API_RATE_LIMITS.hour.windowMs - now) / 1000)),
            backend: 'memory-local'
        };
    }

    const ipHash = crypto.createHash('sha256').update(ip).digest('hex');
    const minuteKey = `the-genesis:ratelimit:v1:${ipHash}:minute`;
    const hourKey = `the-genesis:ratelimit:v1:${ipHash}:hour`;
    const context = requestContext.getStore();
    const timeoutSignal = AbortSignal.timeout(5000);
    const signal = context
        ? AbortSignal.any([context.controller.signal, timeoutSignal])
        : timeoutSignal;

    const response = await fetch(UPSTASH_REDIS_REST_URL, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${UPSTASH_REDIS_REST_TOKEN}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify([
            'EVAL', REDIS_RATE_LIMIT_SCRIPT, '2', minuteKey, hourKey,
            String(API_RATE_LIMITS.minute.windowMs), String(API_RATE_LIMITS.hour.windowMs)
        ]),
        signal
    });
    const payload = await response.json();
    if (!response.ok || payload.error || !Array.isArray(payload.result) || payload.result.length !== 4) {
        const error = new Error(payload.error || `Upstash Redis returned HTTP ${response.status} or an invalid result.`);
        error.code = 'UPSTASH_RESPONSE_ERROR';
        throw error;
    }

    const [minuteCount, minuteTtl, hourCount, hourTtl] = payload.result.map(Number);
    if (![minuteCount, minuteTtl, hourCount, hourTtl].every(Number.isFinite) ||
        minuteCount < 1 || hourCount < 1 || minuteTtl < 0 || hourTtl < 0) {
        const error = new Error('Upstash Redis returned invalid counter or expiry values.');
        error.code = 'UPSTASH_INVALID_RESULT';
        throw error;
    }

    return {
        minuteCount,
        minuteReset: Math.max(1, Math.ceil(minuteTtl / 1000)),
        hourCount,
        hourReset: Math.max(1, Math.ceil(hourTtl / 1000)),
        backend: 'upstash-redis'
    };
}

let lastRedisErrorAt = 0;
function logRedisRateLimitError(error) {
    const now = Date.now();
    if (now - lastRedisErrorAt < 60000) return;
    lastRedisErrorAt = now;
    console.error('❌ Shared Upstash rate limiter unavailable; allowing this API request (fail-open).', {
        code: error.code || 'REDIS_ERROR',
        message: String(error.message || 'Unknown Redis error').slice(0, 300)
    });
}

async function apiRateLimit(req, res, next) {
    try {
        const ip = getClientIp(req);
        const counts = await getSharedRateCounts(ip);
        const minuteRemaining = Math.max(0, API_RATE_LIMITS.minute.limit - counts.minuteCount);
        const hourRemaining = Math.max(0, API_RATE_LIMITS.hour.limit - counts.hourCount);

        res.set({
            'X-RateLimit-Status': 'active',
            'X-RateLimit-Backend': counts.backend || 'unknown',
            'X-RateLimit-Minute-Limit': String(API_RATE_LIMITS.minute.limit),
            'X-RateLimit-Minute-Remaining': String(minuteRemaining),
            'X-RateLimit-Minute-Reset': String(counts.minuteReset),
            'X-RateLimit-Hour-Limit': String(API_RATE_LIMITS.hour.limit),
            'X-RateLimit-Hour-Remaining': String(hourRemaining),
            'X-RateLimit-Hour-Reset': String(counts.hourReset),
            'RateLimit-Policy': '40;w=60, 2500;w=3600'
        });

        debugLog('API rate-limit check', {
            backend: counts.backend,
            minuteCount: counts.minuteCount,
            hourCount: counts.hourCount
        });

        if (counts.minuteCount > API_RATE_LIMITS.minute.limit ||
            counts.hourCount > API_RATE_LIMITS.hour.limit) {
            const isHourly = counts.hourCount > API_RATE_LIMITS.hour.limit;
            const retryAfter = isHourly ? counts.hourReset : counts.minuteReset;
            res.set('Retry-After', String(retryAfter));
            return res.status(429).json({
                success: false,
                error: {
                    code: 'RATE_LIMIT_EXCEEDED',
                    message: isHourly
                        ? 'Hourly API limit exceeded. Please retry after the reset.'
                        : 'Per-minute API limit exceeded. Please retry after the reset.',
                    limit: isHourly ? API_RATE_LIMITS.hour.limit : API_RATE_LIMITS.minute.limit,
                    window: isHourly ? '1 hour' : '1 minute',
                    retryAfterSeconds: retryAfter
                }
            });
        }
        next();
    } catch (error) {
        logRedisRateLimitError(error);
        res.set({ 'X-RateLimit-Status': 'unavailable', 'X-RateLimit-Backend': 'unavailable' });
        return next();
    }
}

app.use('/api/v1', apiRateLimit);

function ensureDirectories() {
    if (process.env.VERCEL === '1') return;
    const dirs = [PATHS.TEMP, PATHS.CACHE, PATHS.DOWNLOADS, PATHS.LOGS];
    dirs.forEach(dir => {
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    });
}

// ============================================
// 8. 🛣️ API ROUTES
// ============================================

const SERVER_START_TIME = Date.now();

app.get('/ping', (req, res) => {
    const now = Date.now();
    const uptimeMs = now - SERVER_START_TIME;
    const uptimeSeconds = Math.floor(uptimeMs / 1000);
    const uptimeMinutes = Math.floor(uptimeSeconds / 60);
    const uptimeHours = Math.floor(uptimeMinutes / 60);
    const uptimeDays = Math.floor(uptimeHours / 24);

    let uptimeString = '';
    if (uptimeDays > 0) uptimeString += `${uptimeDays}d `;
    if (uptimeHours % 24 > 0) uptimeString += `${uptimeHours % 24}h `;
    if (uptimeMinutes % 60 > 0) uptimeString += `${uptimeMinutes % 60}m `;
    if (uptimeSeconds % 60 > 0) uptimeString += `${uptimeSeconds % 60}s`;
    if (!uptimeString) uptimeString = '0s';

    const nowUTC1 = new Date(now + (60 * 60 * 1000));
    const timeUTC1 = nowUTC1.toISOString().replace('Z', '+01:00');
    const timeUTC1Formatted = nowUTC1.toLocaleString('en-US', {
        timeZone: 'Africa/Lagos',
        weekday: 'short',
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    });

    const routes = [
        { method: 'GET', path: '/ping', description: 'Health check' },
        { method: 'GET', path: '/api/home', description: 'Get homepage videos' },
        { method: 'GET', path: '/api/search', description: 'Search videos' },
        { method: 'GET', path: '/api/video/:id', description: 'Get video details' },
        { method: 'GET', path: '/api/stream/:id', description: 'Stream video' },
        { method: 'GET', path: '/api/download/:id', description: 'Download video' },
        { method: 'GET', path: '/api/v1/search?q=', description: 'Public API search' },
        { method: 'GET', path: '/api/v1/video?url=', description: 'Public API video details' },
        { method: 'GET', path: '/api/v1/stream?url=', description: 'Public API stream link' },
        { method: 'GET', path: '/api/v1/download?url=', description: 'Public API download link' },
        { method: 'GET', path: '/api/v1/limits', description: 'Current rate-limit usage' },
        { method: 'GET', path: '/api/v1/status', description: 'Public API status' },
        { method: 'GET', path: '/api-docs', description: 'API documentation and playground' },
        { method: 'GET', path: '/', description: 'Homepage' },
        { method: 'GET', path: '/video', description: 'Video player page' }
    ];

    const memoryUsage = process.memoryUsage();
    const memory = {
        rss: `${Math.round(memoryUsage.rss / 1024 / 1024)} MB`,
        heapTotal: `${Math.round(memoryUsage.heapTotal / 1024 / 1024)} MB`,
        heapUsed: `${Math.round(memoryUsage.heapUsed / 1024 / 1024)} MB`,
        external: `${Math.round(memoryUsage.external / 1024 / 1024)} MB`
    };

    const nodeVersion = process.version;
    const platform = {
        os: process.platform,
        arch: process.arch,
        cpus: require('os').cpus().length,
        totalMemory: `${Math.round(require('os').totalmem() / 1024 / 1024 / 1024)} GB`,
        freeMemory: `${Math.round(require('os').freemem() / 1024 / 1024 / 1024)} GB`
    };

    const response = {
        status: '🟢 alive',
        timestamp: {
            iso: new Date().toISOString(),
            utc1: timeUTC1,
            utc1Formatted: timeUTC1Formatted,
            unix: Math.floor(now / 1000)
        },
        uptime: {
            milliseconds: uptimeMs,
            seconds: uptimeSeconds,
            minutes: uptimeMinutes,
            hours: uptimeHours,
            days: uptimeDays,
            humanReadable: uptimeString
        },
        server: {
            nodeVersion: nodeVersion,
            environment: process.env.NODE_ENV || 'development',
            port: PORT,
            platform: platform
        },
        memory: memory,
        cache: {
            size: cache.size,
            ttl: `${CACHE.TTL / 60000} minutes`
        },
        endpoints: routes
    };

    res.setHeader('Content-Type', 'application/json');
    res.status(200).json(response);
});

function validatePublicVideoUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 128) {
        const error = new Error('A valid video page URL is required (maximum 128 characters).');
        error.status = 400;
        throw error;
    }

    let parsed;
    try {
        parsed = new URL(rawUrl.trim());
    } catch (_) {
        const error = new Error('The supplied URL is invalid.');
        error.status = 400;
        throw error;
    }

    if (
        !['http:', 'https:'].includes(parsed.protocol) ||
        parsed.username ||
        parsed.password ||
        (parsed.port && !['80', '443'].includes(parsed.port))
    ) {
        const error = new Error('Only public HTTP/HTTPS video-page URLs are accepted.');
        error.status = 400;
        throw error;
    }

    if (!isSupportedHost(parsed.toString())) {
        const error = new Error(`Unsupported video domain: ${parsed.hostname}`);
        error.status = 400;
        throw error;
    }

    const cleaned = cleanUrlForScraping(parsed.toString());
    if (!isSupportedHost(cleaned)) {
        const error = new Error('The rewritten video domain is not supported.');
        error.status = 400;
        throw error;
    }

    return cleaned;
}

async function fetchSupportedVideoPage(startUrl) {
    let currentUrl = validatePublicVideoUrl(startUrl);
    for (let hop = 0; hop <= 5; hop++) {
        const response = await axios.get(currentUrl, {
            headers: VIDEO_HEADERS,
            timeout: TIMEOUTS.REQUEST,
            maxRedirects: 0,
            validateStatus: status => status >= 200 && status < 400
        });

        if (response.status >= 300 && response.status < 400) {
            const location = response.headers && response.headers.location;
            if (!location || hop === 5) {
                throw new Error('Too many or invalid source redirects.');
            }
            currentUrl = validatePublicVideoUrl(new URL(location, currentUrl).toString());
            continue;
        }

        return response.data;
    }

    throw new Error('Unable to follow source redirects safely.');
}

// Fallback chain:
//   1. URL as received (cleaned)
//   2. Same-host short slug URL  e.g. https://www.thnxxvideos.me/video-<id>/<slug>
//   3. Same-host short ID URL    e.g. https://www.thnxxvideos.me/video-<id>/
//   4. VIDEO_URL host short slug / ID URL
//   5. swapToVideoHost()
//   6. Page-declared canonical URL (if any attempt returned HTML with one)
// First candidate that yields a real playable videoUrl wins.
async function getVideoDetailsByUrl(rawUrl, options = {}) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
        const error = new Error('Video URL required');
        error.status = 400;
        throw error;
    }

    const incomingUrl = rawUrl.trim();
    const cleanedIncoming = cleanUrlForScraping(incomingUrl);
    const fetchPage = options.fetchPage || fetchVideoPage;

    if (ENFORCE_DOMAIN_CHECK && !isSupportedHost(cleanedIncoming)) {
        const error = new Error('Unsupported video domain');
        error.status = 400;
        throw error;
    }

    const cacheKey = getCacheKey('video-by-url', { url: cleanedIncoming });
    const cached = getCached(cacheKey);
    if (cached) {
        debugLog(`💾 Cache HIT | video=${describeMediaUrl(cached.videoUrl)}`);
        return cached;
    }

    const candidates = buildVideoUrlCandidates(incomingUrl);
    let details = createEmptyVideoDetails();
    let resolvedUrl = cleanedIncoming;
    let lastError = null;

    for (const candidate of candidates) {
        try {
            debugLog(`Trying candidate URL: ${describeMediaUrl(candidate)}`);
            const html = await fetchPage(candidate);
            const parsed = scrapeVideoDetails(html);

            if (parsed.videoUrl && parsed.videoUrl !== '#') {
                details = parsed;
                resolvedUrl = candidate;
                debugLog(`🔁 Candidate succeeded: ${describeMediaUrl(candidate)}`);
                break;
            }

            // Keep canonical hint from fetched HTML for one final attempt
            if (!details.canonicalUrl && parsed.canonicalUrl) {
                details.canonicalUrl = parsed.canonicalUrl;
            }
        } catch (err) {
            lastError = err;
            debugLog(`Candidate failed (${describeMediaUrl(candidate)}): ${err.message}`);
        }
    }

    // Final fallback: page-declared canonical URL
    if ((!details.videoUrl || details.videoUrl === '#') && details.canonicalUrl) {
        const canonicalCandidate = cleanUrlForScraping(details.canonicalUrl);
        if (canonicalCandidate && !candidates.includes(canonicalCandidate) &&
            (!ENFORCE_DOMAIN_CHECK || isSupportedHost(canonicalCandidate))) {
            try {
                debugLog(`Trying page-declared canonical: ${describeMediaUrl(canonicalCandidate)}`);
                const htmlCanonical = await fetchPage(canonicalCandidate);
                const parsedCanonical = scrapeVideoDetails(htmlCanonical);
                if (parsedCanonical.videoUrl && parsedCanonical.videoUrl !== '#') {
                    details = parsedCanonical;
                    resolvedUrl = canonicalCandidate;
                    debugLog('🔁 Canonical retry succeeded');
                }
            } catch (canonicalErr) {
                debugLog(`Canonical retry failed: ${canonicalErr.message}`);
            }
        }
    }

    // If still empty after all candidates, surface the last error only if we
    // have no scraped metadata at all.
    if ((!details.videoUrl || details.videoUrl === '#') && !details.title) {
        if (lastError) debugLog(`All candidates failed. Last error: ${lastError.message}`);
    }

    details.id = getVideoIdFromUrl(resolvedUrl) || getVideoIdFromUrl(incomingUrl) || 'unknown';
    details.url = resolvedUrl;
    details.requestedUrl = incomingUrl;

    setCached(cacheKey, details);
    return details;
}

async function getPublicVideoDetails(rawUrl) {
    const details = await getVideoDetailsByUrl(String(rawUrl || ''), {
        fetchPage: fetchVideoPage
    });

    if (!details.videoUrl || details.videoUrl === '#') {
        const error = new Error('No playable stream was found for this video.');
        error.status = 404;
        throw error;
    }

    return details;
}

app.get('/api/config', (req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ success: true, apiBaseUrl: URLS.API });
});

app.get('/api/v1/status', (req, res) => {
    res.json({ success: true, service: 'THE GENESIS API', version: '1.0.0', status: 'online', uptimeSeconds: Math.floor(process.uptime()) });
});

app.get('/api/v1/limits', (req, res) => {
    res.json({
        success: true,
        scope: 'per IP address',
        limits: {
            perMinute: { limit: API_RATE_LIMITS.minute.limit, windowSeconds: 60, remaining: Number(res.getHeader('X-RateLimit-Minute-Remaining')) },
            perHour: { limit: API_RATE_LIMITS.hour.limit, windowSeconds: 3600, remaining: Number(res.getHeader('X-RateLimit-Hour-Remaining')) }
        },
        note: 'Limits apply to /api/v1 endpoints, including requests made from the API playground.'
    });
});

app.get('/api/v1/search', async (req, res) => {
    try {
        const query = String(req.query.q || '').trim();
        if (query.length < 2 || query.length > 120) {
            return res.status(400).json({ success: false, error: { code: 'INVALID_QUERY', message: 'q must contain between 2 and 120 characters.' } });
        }
        const cacheKey = getCacheKey('v1-search', { q: query.toLowerCase() });
        let data = getCached(cacheKey);
        if (!data) {
            data = await scrapeSearch(query);
            setCached(cacheKey, data);
        }
        res.json({ success: true, ...data });
    } catch (error) {
        console.error('V1 search error:', error.message);
        res.status(500).json({ success: false, error: { code: 'SEARCH_FAILED', message: 'Search could not be completed.' } });
    }
});

app.get('/api/v1/video', async (req, res) => {
    try {
        if (!req.query.url) return res.status(400).json({ success: false, error: { code: 'URL_REQUIRED', message: 'Pass a video page URL using the url parameter.' } });
        const details = await getPublicVideoDetails(String(req.query.url));
        res.json({ success: true, video: details });
    } catch (error) {
        const status = error.status || 502;
        res.status(status).json({ success: false, error: { code: status === 404 ? 'VIDEO_NOT_FOUND' : status === 400 ? 'INVALID_URL' : 'VIDEO_LOOKUP_FAILED', message: status < 500 ? error.message : 'Unable to retrieve video details from the source.' } });
    }
});

function getSignedUrlExpiry(url) {
    try {
        const parsed = new URL(url);
        const expiryNames = ['expires', 'expiry', 'expires_at', 'exp', 'e'];

        for (const name of expiryNames) {
            const value = parsed.searchParams.get(name);
            if (value && /^\d{10,13}$/.test(value.trim())) {
                const numeric = Number(value.trim());
                const milliseconds = value.trim().length === 13 ? numeric : numeric * 1000;
                const date = new Date(milliseconds);
                if (Number.isFinite(date.getTime())) return date.toISOString();
            }
        }

        const secure = parsed.searchParams.get('secure') || '';
        const match = secure.match(/(?:^|,)\s*(\d{10,13})\s*$/);
        if (!match) return null;

        const numeric = Number(match[1]);
        const milliseconds = match[1].length === 13 ? numeric : numeric * 1000;
        const date = new Date(milliseconds);
        return Number.isFinite(date.getTime()) ? date.toISOString() : null;
    } catch (_) {
        return null;
    }
}

app.get('/api/v1/stream', async (req, res) => {
    try {
        if (!req.query.url) return res.status(400).json({ success: false, error: { code: 'URL_REQUIRED', message: 'Pass a video page URL using the url parameter.' } });
        const details = await getPublicVideoDetails(String(req.query.url));
        const expiresAt = getSignedUrlExpiry(details.videoUrl);
        res.json({ success: true, streamUrl: details.videoUrl, expiresAt, sourcePage: details.url, note: expiresAt ? 'Expiry time was extracted from the signed stream URL; the upstream host controls its validity.' : 'No expiry timestamp was found in the signed stream URL.' });
    } catch (error) {
        const status = error.status || 502;
        res.status(status).json({ success: false, error: { code: status === 404 ? 'VIDEO_NOT_FOUND' : status === 400 ? 'INVALID_URL' : 'STREAM_LOOKUP_FAILED', message: status < 500 ? error.message : 'Unable to retrieve a stream link from the source.' } });
    }
});

app.get('/api/v1/download', async (req, res) => {
    try {
        if (!req.query.url) return res.status(400).json({ success: false, error: { code: 'URL_REQUIRED', message: 'Pass a video page URL using the url parameter.' } });
        const details = await getPublicVideoDetails(String(req.query.url));
        const downloadUrl = details.downloadUrl && details.downloadUrl !== '#' ? details.downloadUrl : details.videoUrl;
        if (String(req.query.redirect).toLowerCase() === 'true') return res.redirect(302, downloadUrl);
        res.json({ success: true, downloadUrl, sourcePage: details.url, redirectUrl: `${URLS.API}/api/v1/download?url=${encodeURIComponent(details.url)}&redirect=true`, note: 'Use redirect=true to send a browser directly to the upstream download URL.' });
    } catch (error) {
        const status = error.status || 502;
        res.status(status).json({ success: false, error: { code: status === 404 ? 'VIDEO_NOT_FOUND' : status === 400 ? 'INVALID_URL' : 'DOWNLOAD_LOOKUP_FAILED', message: status < 500 ? error.message : 'Unable to retrieve a download link from the source.' } });
    }
});

app.get('/api/home', async (req, res) => {
    try {
        const cacheKey = getCacheKey('home');
        const cached = getCached(cacheKey);
        
        if (cached) return res.json(cached);
        
        const data = await scrapeHomepage();
        setCached(cacheKey, data);
        res.json(data);
    } catch (error) {
        console.error('❌ Home API error:', error.message);
        res.status(500).json({ error: 'Failed to fetch videos' });
    }
});

app.get('/api/search', async (req, res) => {
    try {
        const query = req.query.q || req.query.query;
        if (!query || query.trim().length < 2) {
            return res.status(400).json({ error: 'Search query too short' });
        }
        
        const cacheKey = getCacheKey('search', { q: query });
        const cached = getCached(cacheKey);
        if (cached) return res.json(cached);
        
        const data = await scrapeSearch(query);
        setCached(cacheKey, data);
        res.json(data);
    } catch (error) {
        console.error('❌ Search API error:', error.message);
        res.status(500).json({ error: 'Search failed' });
    }
});

app.get('/api/video/by-url', async (req, res) => {
    const t0 = Date.now();
    try {
        const incomingUrl = req.query.url;
        debugLog('━━━━━━━━━━ /api/video/by-url ━━━━━━━━━━');
        debugLog('Incoming URL param:', describeMediaUrl(incomingUrl));

        if (!incomingUrl) {
            return res.status(400).json({ error: 'Video URL required' });
        }

        const details = await getVideoDetailsByUrl(String(incomingUrl));
        debugLog('Resolved URL:', describeMediaUrl(details.url));
        debugLog(`✅ Responding in ${Date.now() - t0}ms | id=${details.id} | video=${describeMediaUrl(details.videoUrl)}`);

        if (DEBUG_LOGS && details.videoUrl && details.videoUrl !== '#') {
            probeMediaUrl(details.videoUrl).catch(() => {});
        }

        res.json(details);
    } catch (error) {
        console.error('❌ Video by URL error:', error.message);
        debugLog(`❌ by-url FAILED after ${Date.now() - t0}ms: ${error.message}`);
        const body = { error: 'Failed to load video' };
        if (DEBUG_LOGS) {
            body.reason = error.response && error.response.status
                ? `source site answered HTTP ${error.response.status}`
                : error.message;
        }
        res.status(error.status || 500).json(body);
    }
});

app.get('/api/debug/video', async (req, res) => {
    if (!DEBUG_LOGS || process.env.VERCEL === '1' || process.env.NODE_ENV === 'production') {
        return res.status(404).json({ error: 'Not found' });
    }

    const report = { ok: false };
    try {
        let videoUrl = req.query.url;
        if (!videoUrl) return res.status(400).json({ error: 'url required' });

        report.candidates = buildVideoUrlCandidates(videoUrl);
        videoUrl = cleanUrlForScraping(videoUrl);
        report.cleanedUrl = videoUrl;

        if (!isSupportedHost(videoUrl)) {
            return res.status(400).json({ error: 'Unsupported video domain', cleanedUrl: videoUrl, supported: SUPPORTED_DOMAINS });
        }

        const info = {};
        const html = await fetchVideoPage(videoUrl, info);
        report.fetch = info;
        report.pageTitle = (String(html).match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || null;
        report.hasJsonLd = /application\/ld\+json/.test(html);

        const details = scrapeVideoDetails(html);
        report.hasVideoUrl = !!(details.videoUrl && details.videoUrl !== '#');
        report.video = describeMediaUrl(details.videoUrl);
        report.title = details.title;
        report.canonicalUrl = details.canonicalUrl;
        report.relatedCount = details.relatedVideos.length;
        report.relatedSample = details.relatedVideos.slice(0, 2).map(v => v.url);

        if (report.hasVideoUrl) {
            report.cdnProbe = await probeMediaUrl(details.videoUrl);
        }
        report.ok = true;
        res.json(report);
    } catch (error) {
        report.error = error.message;
        report.httpStatus = error.response && error.response.status;
        res.status(500).json(report);
    }
});

app.get('/api/video/:id', async (req, res) => {
    try {
        const videoId = req.params.id;
        if (!videoId) return res.status(400).json({ error: 'Video ID required' });
        
        const cacheKey = getCacheKey('video', { id: videoId });
        const cached = getCached(cacheKey);
        if (cached) return res.json(cached);
        
        const data = await scrapeVideo(videoId);
        setCached(cacheKey, data);
        res.json(data);
    } catch (error) {
        console.error('❌ Video API error:', error.message);
        res.status(500).json({ error: 'Failed to load video' });
    }
});

app.get('/api/stream/:id', async (req, res) => {
    try {
        const videoId = req.params.id;
        if (!videoId) return res.status(400).json({ error: 'Video ID required' });
        await streamVideo(videoId, res);
    } catch (error) {
        console.error('❌ Stream error:', error.message);
        res.status(500).json({ error: 'Stream failed' });
    }
});

app.get('/api/download/:id', async (req, res) => {
    try {
        const videoId = req.params.id;
        if (!videoId) return res.status(400).json({ error: 'Video ID required' });
        await downloadVideo(videoId, res);
    } catch (error) {
        console.error('❌ Download error:', error.message);
        res.status(500).json({ error: 'Download failed' });
    }
});

app.post('/api/clear-cache', (req, res) => {
    if (process.env.NODE_ENV === 'production' || process.env.VERCEL === '1') {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
    }
    try {
        clearCache();
        res.json({ success: true, message: 'Cache cleared' });
    } catch (error) {
        res.status(500).json({ error: 'Failed to clear cache' });
    }
});

app.get('/api/cache-status', (req, res) => {
    if (process.env.NODE_ENV === 'production' || process.env.VERCEL === '1') {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
    }
    res.json({
        size: cache.size,
        entries: Array.from(cache.keys()),
        ttl: CACHE.TTL / 60000 + ' minutes'
    });
});

// ============================================
// 9. 📄 STATIC PAGE ROUTES + NOT FOUND HANDLING
// ============================================

const sendPublicPage = (filename, statusCode = 200) => (req, res) => {
    res.status(statusCode).sendFile(path.join(PUBLIC_DIR, filename));
};

app.get('/', sendPublicPage('index.html'));
app.get(['/index', '/index.html'], sendPublicPage('index.html'));
app.get(['/api', '/api.html', '/api-docs'], sendPublicPage('api.html'));
app.get(['/video', '/video.html'], sendPublicPage('video.html'));
app.get('/404', sendPublicPage('404.html', 404));

app.use('/api', (req, res) => {
    res.status(404).json({
        success: false,
        error: {
            code: 'API_ROUTE_NOT_FOUND',
            message: 'The requested API endpoint does not exist.',
            path: req.originalUrl.split('?')[0]
        }
    });
});

app.use((req, res) => {
    if (req.accepts('html')) {
        return res.status(404).sendFile(path.join(PUBLIC_DIR, '404.html'));
    }
    return res.status(404).json({
        success: false,
        error: { code: 'NOT_FOUND', message: 'The requested resource does not exist.', path: req.originalUrl.split('?')[0] }
    });
});

// ============================================
// 10. ⚠️ ERROR HANDLING
// ============================================

app.use((err, req, res, next) => {
    console.error('❌ Server error:', err.stack || err.message);
    if (res.headersSent) return next(err);
    res.status(err.status || 500).json({
        success: false,
        error: {
            code: err.status === 400 ? 'BAD_REQUEST' : 'INTERNAL_SERVER_ERROR',
            message: err.status === 400 ? err.message : 'An unexpected server error occurred.'
        }
    });
});

process.on('unhandledRejection', (err) => {
    console.error('❌ Unhandled rejection:', err);
});

process.on('uncaughtException', (err) => {
    console.error('❌ Uncaught exception:', err);
    process.exit(1);
});

// ============================================
// 11. 🚀 SERVER STARTUP
// ============================================

function startServer() {
    ensureDirectories();
    app.listen(PORT, () => {
        if (DEBUG_LOGS) {
            console.log('============================================');
            console.log('🔥 THE GENESIS - C*RN DOWNLOADER');
            console.log('============================================');
            console.log(`🚀 Server running on port: ${PORT}`);
            console.log(`📚 Started at: ${new Date().toISOString()}`);
            console.log(`🌍 Environment: ${process.env.NODE_ENV || 'development'}`);
            console.log(`📦 Cache TTL: ${CACHE.TTL / 60000} minutes (lazy cleanup)`);
            console.log(`⏱️ Request deadline: ${TIMEOUTS.SCRAPE / 1000} seconds`);
            console.log('🚦 API limits: /api/v1 only · 40/minute + 2,500/hour per IP · Redis fail-open');
            console.log('📖 API docs: /api-docs');
            console.log(`💾 Cache entries: ${cache.size}`);
            console.log('--------------------------------------------');
            console.log('⚙️  Config (env or default):');
            console.log(`   BASE_URL     [${_BASE.source}]: ${describeConfiguredEndpoint(URLS.BASE)}`);
            console.log(`   SEARCH_URL   [${_SEARCH.source}]: ${describeConfiguredEndpoint(URLS.SEARCH)}`);
            console.log(`   VIDEO_URL    [${_VIDEO.source}]: ${describeConfiguredEndpoint(URLS.VIDEO)}`);
            console.log(`   API_URL      [${_API.source}]: ${URLS.API}`);
            console.log(`   DOMAINS      [${_DOMAINS.source}]: ${SUPPORTED_DOMAINS.join(', ')}`);
            console.log(`   HOST ALIASES: ${HOST_REWRITES.map(p => p.join('=')).join(', ')}`);
            console.log('   URL VALIDATION: SUPPORTED_DOMAINS allowlist enforced');
            console.log(`   DEBUG_LOGS:   ${DEBUG_LOGS ? 'ON (video logs + /api/debug/video)' : 'off'}`);
            console.log('============================================');
            console.log('👨‍💻 By Dev Zikky Tech');
            console.log('============================================');
        }
    });
}

module.exports = app;
if (process.env.VERCEL !== '1') {
    startServer();
}




