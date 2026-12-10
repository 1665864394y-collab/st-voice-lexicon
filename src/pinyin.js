// 拼音工具：懒加载拼音表（约 145KB），用于同音/近音匹配。
// 拼音表由 tools/gen_pinyin.py 从 pypinyin 生成，覆盖 4 万余汉字。

/** @type {Map<string,string>|null} 字 -> 无声调音节 */
let charMap = null;
let loadPromise = null;
let loadError = null;
export let pinyinMeta = null;

export function isPinyinReady() {
    return !!charMap;
}

export function getPinyinError() {
    return loadError;
}

/** 懒加载；重复调用安全。失败不抛错（调用方回退到纯字形匹配）。 */
export function ensurePinyin() {
    if (charMap) return Promise.resolve(true);
    if (loadPromise) return loadPromise;
    loadPromise = import('./pinyin-data.js')
        .then(mod => {
            const map = new Map();
            const groups = mod.PINYIN_GROUPS || {};
            for (const [syl, chars] of Object.entries(groups)) {
                for (const ch of chars) map.set(ch, syl);
            }
            charMap = map;
            pinyinMeta = mod.PINYIN_META || null;
            return true;
        })
        .catch(err => {
            loadError = err;
            console.warn('[voice-lexicon] 拼音表加载失败，将只用字形匹配', err);
            return false;
        });
    return loadPromise;
}

/** 单字音节；未知返回 null。 */
export function syllableOf(ch) {
    if (!charMap) return null;
    return charMap.get(ch) || null;
}

/** 词的音节数组；任一字未知则返回 null。 */
export function syllablesOf(term) {
    if (!charMap) return null;
    const out = [];
    for (const ch of String(term || '')) {
        if (!/[\p{L}\p{N}]/u.test(ch)) continue;
        const syl = charMap.get(ch.toLowerCase());
        if (!syl) return null;
        out.push(syl);
    }
    return out.length ? out : null;
}

/**
 * 音节归一：把普通话里最常混的声母/韵母折到一起。
 * 语音识别错误绝大多数落在这几组上（zh/z、ch/c、sh/s、n/l、前后鼻音）。
 */
export function syllableKey(syl) {
    let k = String(syl || '');
    if (k.startsWith('zh')) k = 'z' + k.slice(2);
    else if (k.startsWith('ch')) k = 'c' + k.slice(2);
    else if (k.startsWith('sh')) k = 's' + k.slice(2);
    if (k.startsWith('n')) k = 'l' + k.slice(1);
    if (k.startsWith('j')) k = 'q' + k.slice(1); // j/q 在语音识别里也常混（姬/七）
    k = k.replace(/ing$/, 'in').replace(/eng$/, 'en').replace(/ang$/, 'an');
    return k;
}

/** 两个音节的相似度：1 同音、0.8 近音、0 不同。 */
export function syllableSim(a, b) {
    if (a == null || b == null) return 0;
    if (a === b) return 1;
    if (syllableKey(a) === syllableKey(b)) return 0.8;
    return 0;
}

/** 把词转成音节 key 串（用于去重/索引），未知返回 null。 */
export function pinyinKeyOf(term) {
    const syls = syllablesOf(term);
    if (!syls) return null;
    return syls.map(syllableKey).join(' ');
}
