// 词库数据层：条目规范化、词库集合（sets）增删改、导入导出、热词。
// 纯逻辑，不依赖 DOM / SillyTavern，便于 Node 单测。

export const LEXICON_FORMAT = 'voice-lexicon/1';
export const MAX_ENTRIES = 30000;

const LETTER_NUM = /[\p{L}\p{N}]/u;
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;

/** 匹配用的紧凑形式：只保留字母/数字/汉字，去掉空格、标点、间隔号，并转小写。 */
export function compact(text) {
    return String(text ?? '').replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();
}

export function uid(prefix = '') {
    const c = globalThis.crypto;
    if (c && typeof c.randomUUID === 'function') return prefix + c.randomUUID();
    return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function countCjk(text) {
    let n = 0;
    for (const ch of String(text ?? '')) if (CJK.test(ch)) n++;
    return n;
}

function splitAliases(value) {
    if (Array.isArray(value)) return value.flatMap(v => splitAliases(v));
    return String(value ?? '')
        .split(/[,，、;；|/]+/)
        .map(s => s.trim())
        .filter(Boolean);
}

/**
 * 生成规范条目。
 * @param {object|string} raw
 * @param {{type?:string, source?:string, pinyin?:string, note?:string}} [defaults]
 */
export function makeEntry(raw, defaults = {}) {
    const obj = typeof raw === 'string' ? { term: raw } : (raw || {});
    const term = String(obj.term ?? obj.word ?? obj.name ?? obj.词条 ?? '').trim();
    if (!term || term.length > 40) return null;
    if (!LETTER_NUM.test(term)) return null;

    const aliases = [];
    const seen = new Set([compact(term)]);
    for (const a of splitAliases(obj.aliases ?? obj.alias ?? obj.别名 ?? obj.变体 ?? [])) {
        const key = compact(a);
        if (!key || key === compact(term) || seen.has(key) || key.length > 40) continue;
        seen.add(key);
        aliases.push(a);
        if (aliases.length >= 24) break;
    }

    return {
        term,
        aliases,
        pinyin: String(obj.pinyin ?? obj.拼音 ?? defaults.pinyin ?? '').trim(),
        type: String(obj.type ?? obj.category ?? obj.分类 ?? defaults.type ?? '').trim(),
        note: String(obj.note ?? obj.备注 ?? defaults.note ?? '').trim().slice(0, 200),
        source: String(obj.source ?? defaults.source ?? 'manual'),
    };
}

/** 合并两组条目（按 term 去重，别名并集）。 */
export function mergeEntries(base, incoming) {
    const map = new Map();
    for (const e of base || []) {
        const n = makeEntry(e);
        if (n) map.set(compact(n.term), n);
    }
    let added = 0;
    let merged = 0;
    for (const raw of incoming || []) {
        const e = makeEntry(raw);
        if (!e) continue;
        const key = compact(e.term);
        const prev = map.get(key);
        if (!prev) {
            map.set(key, e);
            added++;
            continue;
        }
        let changed = false;
        for (const a of e.aliases) {
            if (!prev.aliases.some(x => compact(x) === compact(a))) {
                if (prev.aliases.length < 24) prev.aliases.push(a);
                changed = true;
            }
        }
        if (!prev.pinyin && e.pinyin) { prev.pinyin = e.pinyin; changed = true; }
        if (!prev.type && e.type) { prev.type = e.type; changed = true; }
        if (!prev.note && e.note) { prev.note = e.note; changed = true; }
        if (changed) merged++;
    }
    return { entries: [...map.values()], added, merged };
}

export function createSet({ name, source = 'manual', charKey = '', entries = [], enabled = true } = {}) {
    const { entries: list } = mergeEntries([], entries);
    return {
        id: uid('set_'),
        name: String(name || '新词库').slice(0, 60),
        source,
        charKey: String(charKey || ''),
        enabled: enabled !== false,
        entries: list,
        createdAt: Date.now(),
        updatedAt: Date.now(),
    };
}

export function findSetByCharKey(sets, charKey) {
    if (!charKey) return null;
    return (sets || []).find(s => s.charKey && s.charKey === charKey) || null;
}

/** 多个词库 → 生效条目（按启用集合的并集，同名词条合并别名）。 */
export function effectiveEntries(sets) {
    const merged = [];
    for (const set of sets || []) {
        if (!set || set.enabled === false) continue;
        for (const e of set.entries || []) merged.push(e);
    }
    return mergeEntries([], merged).entries;
}

export function lexiconStats(sets) {
    const all = (sets || []).flatMap(s => s.entries || []);
    const byType = new Map();
    for (const e of all) byType.set(e.type || '未分类', (byType.get(e.type || '未分类') || 0) + 1);
    return {
        sets: (sets || []).length,
        enabledSets: (sets || []).filter(s => s.enabled !== false).length,
        entries: all.length,
        effective: effectiveEntries(sets).length,
        types: [...byType.entries()].sort((a, b) => b[1] - a[1]),
    };
}

/* ------------------------------------------------------------------ *
 * 导入：txt / csv / json
 * ------------------------------------------------------------------ */

function decodeBytes(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const warnings = [];
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        return { text: new TextDecoder('utf-8').decode(bytes.subarray(3)), encoding: 'utf-8-bom', warnings };
    }
    let text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    if ((text.match(/\uFFFD/g) || []).length > Math.max(3, text.length * 0.02)) {
        try {
            const gbk = new TextDecoder('gbk', { fatal: false }).decode(bytes);
            if ((gbk.match(/\uFFFD/g) || []).length < (text.match(/\uFFFD/g) || []).length) {
                warnings.push('按 GBK 解码（文件不是 UTF-8）');
                text = gbk;
                return { text, encoding: 'gbk', warnings };
            }
        } catch {
            /* ignore */
        }
    }
    return { text, encoding: 'utf-8', warnings };
}

function looksLikePinyin(token) {
    return /^[a-zA-Zü:v\s']+$/.test(token) && /[a-zA-Z]/.test(token) && token.trim().split(/\s+/).length >= 1;
}

function parseLines(text, warnings) {
    const entries = [];
    for (const rawLine of String(text).split(/\r?\n/)) {
        let line = rawLine.trim();
        if (!line || line.startsWith('#') || line.startsWith('//')) continue;
        // 去掉「1,词条」这类序号前缀
        line = line.replace(/^\d+[.、)]\s*/, '');
        let term = '';
        let aliases = [];
        let type = '';
        let pinyin = '';
        if (line.includes('|')) {
            const parts = line.split('|').map(s => s.trim());
            term = parts[0] || '';
            aliases = splitAliases(parts[1] || '');
            type = parts[2] || '';
            pinyin = parts[3] || '';
        } else if (line.includes('\t')) {
            const parts = line.split('\t').map(s => s.trim());
            term = parts[0] || '';
            if (parts[1] && looksLikePinyin(parts[1])) pinyin = parts[1];
            else aliases = splitAliases(parts[1] || '');
            type = parts[2] || '';
        } else {
            const m = line.match(/^(.*?)\s{2,}([a-zA-Zü:v\s']+)$/) || line.match(/^(.*?[\u3400-\u9fff])\s+([a-zA-Z][a-zA-Z\s']*)$/);
            if (m && countCjk(m[1]) > 0 && looksLikePinyin(m[2])) {
                term = m[1].trim();
                pinyin = m[2].trim();
            } else {
                term = line;
            }
        }
        const e = makeEntry({ term, aliases, type, pinyin });
        if (e) entries.push(e);
        else if (term) warnings.push(`忽略无法识别的行：${line.slice(0, 40)}`);
    }
    return entries;
}

function parseCsv(text, warnings) {
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quoted) {
            if (ch === '"') {
                if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
            } else field += ch;
        } else if (ch === '"') {
            quoted = true;
        } else if (ch === ',') {
            row.push(field); field = '';
        } else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && text[i + 1] === '\n') i++;
            row.push(field); field = '';
            if (row.some(c => c.trim())) rows.push(row);
            row = [];
        } else {
            field += ch;
        }
    }
    row.push(field);
    if (row.some(c => c.trim())) rows.push(row);
    if (!rows.length) return [];

    const header = rows[0].map(h => h.trim().toLowerCase());
    const findCol = (...names) => header.findIndex(h => names.some(n => h === n || h.includes(n)));
    const termIdx = findCol('词条', 'term', 'word', 'name', '名称', '专名');
    const aliasIdx = findCol('别名', 'alias', '变体', '同音');
    const typeIdx = findCol('分类', 'type', 'category', '类别');
    const pinyinIdx = findCol('拼音', 'pinyin');
    const hasHeader = termIdx >= 0 || aliasIdx >= 0 || typeIdx >= 0 || pinyinIdx >= 0;
    const body = hasHeader ? rows.slice(1) : rows;

    const entries = [];
    for (const r of body) {
        const term = (r[termIdx >= 0 ? termIdx : 0] || '').trim();
        if (!term) continue;
        const e = makeEntry({
            term,
            aliases: aliasIdx >= 0 ? splitAliases(r[aliasIdx] || '') : [],
            type: typeIdx >= 0 ? (r[typeIdx] || '').trim() : '',
            pinyin: pinyinIdx >= 0 ? (r[pinyinIdx] || '').trim() : '',
        });
        if (e) entries.push(e);
    }
    return entries;
}

function parseJson(text, warnings) {
    let data;
    try {
        data = JSON.parse(text);
    } catch (err) {
        warnings.push('JSON 解析失败：' + err.message);
        return [];
    }
    const collect = (value) => {
        if (!value) return [];
        if (typeof value === 'string') return [makeEntry(value)].filter(Boolean);
        if (Array.isArray(value)) return value.flatMap(collect);
        if (typeof value === 'object') {
            if (Array.isArray(value.entries)) return value.entries.flatMap(collect);
            if (Array.isArray(value.sets)) return collect(value.sets);
            if (Array.isArray(value.terms)) return value.terms.flatMap(collect);
            if (value.term || value.word || value.name || value.词条) return [makeEntry(value)].filter(Boolean);
            // {分类: [词条...]} 形式
            return Object.entries(value).flatMap(([k, v]) => {
                if (Array.isArray(v)) return v.filter(x => typeof x === 'string').map(t => makeEntry({ term: t, type: k })).filter(Boolean);
                return [];
            });
        }
        return [];
    };
    const entries = collect(data);
    if (!entries.length) warnings.push('JSON 里没找到可用的词条');
    return entries;
}

/**
 * 解析一个词库文件。
 * @param {ArrayBuffer|Uint8Array|string} input
 * @param {string} filename
 * @returns {{entries:object[], format:string, encoding:string, warnings:string[]}}
 */
export function parseLexicon(input, filename = '') {
    const warnings = [];
    let text;
    let encoding = 'utf-8';
    if (typeof input === 'string') {
        text = input;
    } else {
        const decoded = decodeBytes(input);
        text = decoded.text;
        encoding = decoded.encoding;
        warnings.push(...decoded.warnings);
    }
    const lower = String(filename || '').toLowerCase();
    let format = 'txt';
    let entries;
    if (lower.endsWith('.json')) {
        format = 'json';
        entries = parseJson(text, warnings);
    } else if (lower.endsWith('.csv')) {
        format = 'csv';
        entries = parseCsv(text, warnings);
    } else {
        const trimmed = text.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            format = 'json';
            entries = parseJson(text, warnings);
        } else {
            entries = parseLines(text, warnings);
        }
    }
    if (entries.length > MAX_ENTRIES) {
        warnings.push(`条目过多（${entries.length}），只保留前 ${MAX_ENTRIES} 条`);
        entries = entries.slice(0, MAX_ENTRIES);
    }
    return { entries, format, encoding, warnings };
}

/* ------------------------------------------------------------------ *
 * 导出
 * ------------------------------------------------------------------ */

export function exportSetJson(set) {
    return JSON.stringify({
        format: LEXICON_FORMAT,
        name: set.name,
        exportedAt: new Date().toISOString(),
        entries: (set.entries || []).map(e => ({
            term: e.term,
            aliases: e.aliases || [],
            pinyin: e.pinyin || '',
            type: e.type || '',
            note: e.note || '',
        })),
    }, null, 2);
}

export function exportTxt(entries) {
    return (entries || []).map(e => e.term).join('\n') + '\n';
}

export function exportCsv(entries) {
    const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = ['词条,分类,别名,拼音'];
    for (const e of entries || []) {
        lines.push([e.term, e.type, (e.aliases || []).join('、'), e.pinyin].map(esc).join(','));
    }
    return lines.join('\n') + '\n';
}

/* ------------------------------------------------------------------ *
 * 热词（给 whisper 的 prompt / 调试用）
 * ------------------------------------------------------------------ */

const TYPE_WEIGHT = { 人名: 3, 地名: 3, 宗门势力: 2, 功法: 2, 法宝器物: 2, 妖兽灵兽: 2, 境界: 1, 术语: 1 };

export function buildHotwords(entries, { limit = 160, maxChars = 700 } = {}) {
    const picked = (entries || [])
        .filter(e => compact(e.term).length >= 2)
        .sort((a, b) => {
            const wa = (TYPE_WEIGHT[a.type] || 0) * 100 + a.term.length;
            const wb = (TYPE_WEIGHT[b.type] || 0) * 100 + b.term.length;
            return wb - wa;
        });
    const out = [];
    let chars = 0;
    for (const e of picked) {
        if (out.length >= limit) break;
        if (chars + e.term.length + 1 > maxChars) continue;
        out.push(e.term);
        chars += e.term.length + 1;
    }
    return out.join('、');
}
