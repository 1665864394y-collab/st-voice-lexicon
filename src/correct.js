// 纠错引擎：把语音识别结果里的专名错字，按词库 + 拼音纠正回正确写法。
// 思路：
//   1) 精确匹配别名/词条（最长优先），命中的词条是"正字"就直接保护起来；
//   2) 对没命中的片段做滑窗近似匹配：字形 + 拼音（同音/近音）综合打分；
//   3) 贪心选择不重叠的替换，保留原文标点与空格，只在需要的地方改字。

import { compact } from './lexicon.js';
import { syllablesOf, syllableSim } from './pinyin.js';
import { COMMON_WORDS } from './common-words.js';

export const DEFAULT_MATCH_OPTIONS = {
    exact: true,
    fuzzy: true,
    pinyin: true,
    shortFuzzy: true,   // 两字词也做同音纠错（常见词有保护名单，可在设置里关）
    minLen: 2,
    maxLen: 9,
    minScore: 0.78,     // 4 字以上
    minScore3: 0.84,    // 3 字
    minScore2: 0.95,    // 2 字（同音才改）
    ambiguityGap: 0.06, // 第一第二候选太接近就不猜
    maxFixes: 40,
    fuzzyMaxChars: 500,
};

const SENTENCE_BREAK = /[。！？!?；;\n\r]/;

function buildIndex(entries, usePinyin) {
    const exact = new Map();
    const termNorms = new Set();
    const byLen = new Map();

    for (const entry of entries || []) {
        const term = compact(entry.term);
        if (!term || term.length < 2) continue;
        termNorms.add(term);
        const rec = {
            entry,
            term,
            chars: [...term],
            syls: usePinyin ? syllablesOf(entry.term) : null,
        };
        if (!byLen.has(term.length)) byLen.set(term.length, []);
        byLen.get(term.length).push(rec);

        for (const alias of [entry.term, ...(entry.aliases || [])]) {
            const key = compact(alias);
            if (!key || key.length < 2) continue;
            const prev = exact.get(key);
            // 同一个别名被多个词条共用时，取更长的词条（更具体）
            if (!prev || prev.entry.term.length < entry.term.length) {
                exact.set(key, { entry, term, canonical: key === term });
            }
        }
    }
    return { exact, termNorms, byLen };
}

function collectExact(index, s, candidates) {
    const aliases = [...index.exact.entries()].sort((a, b) => b[0].length - a[0].length);
    for (const [key, rec] of aliases) {
        let from = 0;
        while (from <= s.length - key.length) {
            const idx = s.indexOf(key, from);
            if (idx < 0) break;
            candidates.push({
                start: idx,
                end: idx + key.length,
                entry: rec.entry,
                score: 1,
                charSim: 1,
                pSim: 1,
                kind: rec.canonical ? 'canonical' : 'alias',
            });
            from = idx + 1;
        }
    }
}

function pickBest(byLen, windowChars, windowSyls, i, opts, windowStr = '') {
    const L = windowChars.length;
    const bucket = byLen.get(L);
    if (!bucket || !bucket.length) return null;

    let best = null;
    let second = null;
    for (const rec of bucket) {
        let hits = 0;
        for (let j = 0; j < L; j++) if (windowChars[j] === rec.chars[j]) hits++;
        if (hits === L) continue;
        const charSim = hits / L;

        let pSim = null;
        if (windowSyls && rec.syls) {
            let sum = 0;
            for (let j = 0; j < L; j++) sum += syllableSim(windowSyls[j], rec.syls[j]);
            pSim = sum / L;
        }
        // 同音但用词不同（陆明飞→路明非）是语音识别最典型的错法：拼音全对时给强加分
        let score = pSim == null ? charSim : 0.5 * charSim + 0.5 * pSim;
        if (pSim != null && pSim >= 0.9) score = Math.min(1, score + 0.25);

        const candidate = { start: i, end: i + L, entry: rec.entry, score, charSim, pSim, kind: 'fuzzy' };
        if (!best || score > best.score) {
            second = best;
            best = candidate;
        } else if (!second || score > second.score) {
            second = candidate;
        }
    }
    if (!best) return null;

    // 两字词：短、歧义大，单独一套判定——拼音足够接近就换，但常见词（音乐/时间…）不动
    if (L === 2) {
        if (!opts.shortFuzzy) return null;
        if (best.pSim == null || best.pSim < 0.9) return null;
        if (windowStr && COMMON_WORDS.has(windowStr)) return null;
        if (second && second.entry !== best.entry && second.score >= best.score - opts.ambiguityGap) return null;
        return best;
    }

    // 接受阈值
    let minScore = opts.minScore;
    if (L === 3) minScore = opts.minScore3;
    if (best.score < minScore) return null;
    if (best.charSim < 0.3) return null;
    if (second && second.entry !== best.entry && second.score >= best.score - opts.ambiguityGap) return null;

    return best;
}

/**
 * 创建一个纠错器。调用方传入 getEntries()，词库变化后调用 invalidate()。
 * @param {() => object[]} getEntries
 * @param {() => object} [getOptions]
 */
export function createCorrector(getEntries, getOptions) {
    let index = null;
    let indexKey = '';
    let indexPinyin = null;

    function options() {
        return { ...DEFAULT_MATCH_OPTIONS, ...(typeof getOptions === 'function' ? getOptions() : getOptions || {}) };
    }

    function ensureIndex(opts) {
        const entries = (typeof getEntries === 'function' ? getEntries() : getEntries) || [];
        const usePinyin = opts.pinyin !== false;
        const key = entries.map(e => e.term + '\u0001' + (e.aliases || []).join('\u0002')).join('\u0003')
            + '\u0004' + usePinyin;
        if (index && key === indexKey) return index;
        index = buildIndex(entries, usePinyin);
        indexKey = key;
        indexPinyin = usePinyin;
        return index;
    }

    function invalidate() {
        index = null;
        indexKey = '';
    }

    /**
     * @param {string} text
     * @returns {{text:string, fixes:Array<{from:string,to:string,kind:string,score:number}>, changed:boolean}}
     */
    function correct(text) {
        const opts = options();
        const src = String(text ?? '');
        if (!src) return { text: src, fixes: [], changed: false };

        const idx = ensureIndex(opts);
        if (!idx.exact.size) return { text: src, fixes: [], changed: false };

        // 取紧凑字符序列（保留原索引）
        const cc = [];
        for (let i = 0; i < src.length; i++) {
            const ch = src[i];
            if (!/[\p{L}\p{N}]/u.test(ch)) continue;
            cc.push({ ch: ch.toLowerCase(), i });
        }
        const n = cc.length;
        if (n < 2) return { text: src, fixes: [], changed: false };

        const s = cc.map(c => c.ch).join('');
        const candidates = [];

        if (opts.fuzzy !== false && n <= opts.fuzzyMaxChars) {
            for (let i = 0; i < n - 1; i++) {
                const maxL = Math.min(opts.maxLen, n - i);
                for (let L = opts.minLen; L <= maxL; L++) {
                    const windowChars = s.slice(i, i + L).split('');
                    const windowStr = windowChars.join('');
                    if (idx.termNorms.has(windowStr)) continue;
                    const windowSyls = opts.pinyin === false ? null : syllablesOf(windowStr);
                    const best = pickBest(idx.byLen, windowChars, windowSyls, i, opts, windowStr);
                    if (best) {
                        candidates.push(best);
                        break; // 同一位置取最长的可接受窗口
                    }
                }
            }
        }

        if (opts.exact !== false) collectExact(idx, s, candidates);

        if (!candidates.length) return { text: src, fixes: [], changed: false };

        candidates.sort((a, b) => {
            if (a.start !== b.start) return a.start - b.start;
            const la = a.end - a.start;
            const lb = b.end - b.start;
            if (la !== lb) return lb - la;
            const ea = a.kind === 'fuzzy' ? 0 : 1;
            const eb = b.kind === 'fuzzy' ? 0 : 1;
            if (ea !== eb) return eb - ea;
            return b.score - a.score;
        });

        const chosen = [];
        const seenSpans = new Set();
        let lastEnd = -1;
        for (const c of candidates) {
            if (c.start < lastEnd) continue;
            if (c.kind === 'canonical') { lastEnd = c.end; continue; }
            if (c.entry && compact(c.entry.term) === s.slice(c.start, c.end)) { lastEnd = c.end; continue; }
            const spanKey = `${c.start}:${c.end}:${c.entry.term}`;
            if (seenSpans.has(spanKey)) continue;
            seenSpans.add(spanKey);
            chosen.push(c);
            lastEnd = c.end;
            if (chosen.length >= opts.maxFixes) break;
        }

        if (!chosen.length) return { text: src, fixes: [], changed: false };

        let out = src;
        const fixes = [];
        for (const c of chosen.slice().sort((a, b) => b.start - a.start)) {
            const from = cc[c.start].i;
            const to = cc[c.end - 1].i + 1;
            const slice = out.slice(from, to);
            if (SENTENCE_BREAK.test(slice)) continue;
            const term = c.entry.term;
            if (slice === term) continue;
            out = out.slice(0, from) + term + out.slice(to);
            fixes.push({ from: slice, to: term, kind: c.kind, score: Number(c.score.toFixed(3)) });
        }
        fixes.reverse();
        return { text: out, fixes, changed: out !== src };
    }

    return { correct, invalidate, get options() { return options(); } };
}

