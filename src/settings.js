// 设置：默认值、深合并、词库集合规范化、持久化（挂在 extension_settings 下）。
import { mergeEntries, createSet, MAX_ENTRIES } from './lexicon.js';

export const MODULE = 'st-voice-lexicon';
export const VERSION = 3;
export const EXT_VERSION = '0.4.9';

export function defaultSettings() {
    return {
        version: VERSION,
        enabled: true,
        engine: 'auto', // auto | browser | whisper
        language: 'zh-CN',
        trigger: {
            longPress: true,
            longPressMs: 450,
            floating: true,
            quickFix: true,
            hotkey: 'Alt+KeyV',
            maxSeconds: 180,
        },
        floating: { x: 0.94, y: 0.74, quickX: 0.9, quickY: 0.68, size: 54, opacity: 0.95 },
        whisper: {
            protocol: 'openai', // openai | whispercpp
            baseUrl: '',
            apiKey: '',
            model: 'whisper-1',
            chunkSec: 3,
            stream: true,
            hotwords: true,
            lang: 'zh',
        },
        correct: {
            enabled: true,
            exact: true,
            fuzzy: true,
            pinyin: true,
            shortFuzzy: true,
            aiPolish: false,
        },
        insert: { space: true, keepFocus: true, correctOnSend: true },
        extract: {
            provider: 'st',        // st = 酒馆当前模型；custom = 独立 OpenAI 兼容接口
            baseUrl: '',
            apiKey: '',
            model: '',
            temperature: 0,
            concurrency: 2,
            chunkChars: 2200,
            maxChunks: 30,
            maxOutputTokens: 500,
            skipLongLore: true,
            lastCharacterId: null,
            cache: {},
        },
        ui: { showFixes: true, tab: 'lexicon', welcomed: false },
        sets: [],
        stats: { sessions: 0, chars: 0, fixes: 0 },
        history: [],
    };
}

export function deepMerge(base, patch) {
    if (Array.isArray(base)) return Array.isArray(patch) ? patch : base;
    if (base && typeof base === 'object') {
        const out = { ...base };
        if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
            for (const [k, v] of Object.entries(patch)) {
                out[k] = k in out ? deepMerge(out[k], v) : v;
            }
        }
        return out;
    }
    return patch === undefined ? base : patch;
}

export function normalizeSet(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const { entries } = mergeEntries([], (raw.entries || []).slice(0, MAX_ENTRIES));
    return {
        id: String(raw.id || createSet({ name: raw.name }).id),
        name: String(raw.name || '未命名词库').slice(0, 60),
        source: ['manual', 'import', 'card', 'llm', 'example'].includes(raw.source) ? raw.source : 'manual',
        charKey: String(raw.charKey || ''),
        enabled: raw.enabled !== false,
        entries,
        createdAt: Number(raw.createdAt) || Date.now(),
        updatedAt: Number(raw.updatedAt) || Date.now(),
    };
}

export function normalizeSettings(raw) {
    const fromVersion = Number(raw?.version) || 0;
    const merged = deepMerge(defaultSettings(), raw || {});
    // v3：两字词纠错改为默认开（老配置里显式的 false 也升级一次，用户仍可在设置里关）
    if (fromVersion < 3) merged.correct.shortFuzzy = true;
    merged.sets = (merged.sets || []).map(normalizeSet).filter(Boolean);
    merged.history = Array.isArray(merged.history) ? merged.history.slice(0, 30) : [];
    merged.version = VERSION;
    return merged;
}

/** 从酒馆上下文取设置（会就地初始化）。 */
export function loadSettings(ctx) {
    const store = ctx?.extensionSettings;
    if (!store) throw new Error('extensionSettings 不可用');
    if (!store[MODULE] || typeof store[MODULE] !== 'object') {
        store[MODULE] = normalizeSettings({});
    } else {
        store[MODULE] = normalizeSettings(store[MODULE]);
    }
    return store[MODULE];
}

export function saveSettings(settings) {
    settings.updatedAt = Date.now();
    if (typeof globalThis.SillyTavern?.getContext === 'function') {
        globalThis.SillyTavern.getContext().saveSettingsDebounced?.();
    }
}

export function rememberSession(settings, record) {
    settings.history = [record, ...(settings.history || [])].slice(0, 30);
    settings.stats.sessions = (settings.stats.sessions || 0) + 1;
    settings.stats.chars = (settings.stats.chars || 0) + (record.text || '').length;
    settings.stats.fixes = (settings.stats.fixes || 0) + (record.fixes?.length || 0);
}

















