// 词库提取流水线：代码先抽（免费、确定），模型只补"代码抽不出的新词"。
// 关键点：
//   1. 按语义单元（世界书条目/角色卡字段）切分，不按字数硬切；
//   2. 模型只输出 `词|分类`，不输出拼音/别名（拼音本地算），输出量约为原来的 1/5；
//   3. 模型给的词必须在原文里逐字出现，否则丢弃（防幻觉）；
//   4. 每个单元按内容哈希缓存，重跑只处理改动过的单元；
//   5. 支持独立 OpenAI 兼容接口（小模型），也支持走酒馆当前模型；
//   6. 全程可取消，取消会 abort 正在飞的请求。

import { makeEntry, mergeEntries, compact, countCjk } from './lexicon.js';
import { inferType, extractBookEntries } from './card.js';
import { callModel, stopModelCall } from './ai.js';

export const TYPES = ['人名', '地名', '宗门势力', '功法', '法宝器物', '妖兽灵兽', '境界', '术语'];

const STOP = new Set(('一个 一些 一样 一起 一直 一般 什么 怎么 这样 那样 这些 那些 这个 那个 我们 你们 他们 她们 ' +
    '自己 别人 大家 现在 刚才 以后 以前 时候 地方 东西 事情 问题 办法 感觉 知道 觉得 因为 所以 但是 可是 而且 ' +
    '然后 如果 虽然 只是 已经 可以 应该 需要 没有 不是 就是 还是 也是 都是 真的 好像 似乎 突然 终于 马上 立刻 ' +
    '继续 开始 结束 看着 听到 说道 笑道 心中 眼中 手中 身上 面前 身后 周围 空气 声音 目光 神色 气息 力量 速度 ' +
    '时间 空间 世界 天地 大道 天道 规则 法则 能量 灵力 真气 仙气 魔气 血气 神魂 元神 肉身 修为 实力 境界').split(/\s+/));

const hashText = (s) => {
    let h = 2166136261;
    const str = String(s || '');
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
};

/** 把一条素材拆成不跨段的语义单元（长条目按段落切，标题保留）。 */
function sourceToUnits(source, maxChars) {
    const title = String(source.title || '素材');
    const text = String(source.text || '').trim();
    if (!text) return [];
    const units = [];
    let rest = text;
    let part = 1;
    while (rest.length) {
        if (rest.length <= maxChars) {
            units.push({ title: part > 1 ? `${title} (${part})` : title, text: rest });
            break;
        }
        let cut = rest.lastIndexOf('\n', maxChars);
        if (cut < maxChars * 0.55) cut = maxChars;
        units.push({ title: part > 1 ? `${title} (${part})` : title, text: rest.slice(0, cut) });
        rest = rest.slice(cut).replace(/^\n+/, '');
        part++;
    }
    return units;
}

/** 代码能确定的词：世界书关键词、条目标题、书名号、角色名。 */
export function localTermsOf(unit) {
    const out = [];
    const seen = new Set();
    const push = (term, type = '') => {
        const t = String(term || '').trim().replace(/^[《【]|[》】]$/g, '');
        if (!looksOk(t) || seen.has(compact(t))) return;
        seen.add(compact(t));
        out.push({ term: t, type: type || inferType(t), source: 'local' });
    };
    for (const m of unit.text.matchAll(/关键词：([^\n]+)/g)) {
        for (const key of m[1].split(/[、,，]/)) push(key);
    }
    for (const m of unit.text.matchAll(/[《【]([^》】\n]{2,14})[》】]/g)) push(m[1]);
    const fullTitle = unit.title;
    const title = fullTitle.replace(/^.*?·/, '').replace(/\s*\(\d+\)$/, '').trim();
    // 角色卡字段名（角色名/角色描述…）不是专名
    if (title && !/角色卡|世界书|内嵌|对话|条目|系统提示|历史后|开场白|场景|性格|角色描述|角色名/.test(fullTitle)) push(title);
    if (/角色卡·角色名/.test(unit.title)) push(unit.text);
    return out;
}

function looksOk(term) {
    const t = String(term || '').trim();
    if (t.length < 2 || t.length > 12) return false;
    if (countCjk(t) < 2) return false;
    if (STOP.has(t)) return false;
    if (/[的了是我你他她它这那就也都很吗呢吧啊呀哦嗯]/.test(t)) return false;
    if (/[，。！？；：""''《》（）()【】…—\n]/.test(t)) return false;
    return true;
}

/** 生成计划：单元排序（有关键词的优先）、预估段数、缓存命中。 */
export function planExtraction(sources, options = {}) {
    const opts = {
        chunkChars: 2200,
        maxChunks: 30,
        skipLongLore: true,
        cache: {},
        ...options,
    };
    const units = [];
    let skipped = 0;
    for (const src of sources || []) {
        const rawText = String(src.text || '');
        const sourceHasKeys = /关键词：/.test(rawText);
        // 超长的纯规则条目（没有关键词）整条跳过：这类段落几乎全是描述，产出很低
        if (opts.skipLongLore && !sourceHasKeys && countCjk(rawText) > 2000) {
            skipped++;
            continue;
        }
        for (const u of sourceToUnits(src, opts.chunkChars)) {
            const text = u.text;
            const local = localTermsOf(u);
            const hasKeys = /关键词：/.test(text);
            const cjk = countCjk(text);
            const key = hashText(`${u.title}\u0000${text}`);
            units.push({
                title: u.title,
                text,
                key,
                local,
                hasKeys,
                cjk,
                skip: false,
                cached: Array.isArray(opts.cache?.[key]) ? opts.cache[key] : null,
                score: (hasKeys ? 100 : 0) + (local.length ? 40 : 0) + Math.min(cjk / 100, 30),
            });
        }
    }
    const usable = units.filter(u => u.cjk >= 6);
    skipped += units.length - usable.length;
    usable.sort((a, b) => b.score - a.score);

    // 打包装箱：每个 chunk 尽量塞满，但保留单元标题
    const chunks = [];
    let cur = { units: [], chars: 0 };
    for (const u of usable) {
        const cost = u.text.length + u.title.length + 8;
        if (cur.chars + cost > opts.chunkChars && cur.units.length) {
            chunks.push(cur);
            cur = { units: [], chars: 0 };
            if (chunks.length >= opts.maxChunks) break;
        }
        cur.units.push(u);
        cur.chars += cost;
    }
    if (cur.units.length && chunks.length < opts.maxChunks) chunks.push(cur);

    const cachedChunks = chunks.filter(c => c.units.every(u => u.cached)).length;
    return {
        units,
        chunks,
        skipped,
        dropped: Math.max(0, usable.length - chunks.reduce((n, c) => n + c.units.length, 0)),
        cachedChunks,
        totalChars: chunks.reduce((n, c) => n + c.chars, 0),
    };
}

function knownListFor(chunk, known, limit = 80) {
    if (!known.length) return '';
    const chars = new Set();
    for (const u of chunk.units) for (const ch of u.text) if (/[\u3400-\u9fff]/.test(ch)) chars.add(ch);
    const scored = known.map(t => {
        let hit = 0;
        for (const ch of t) if (chars.has(ch)) hit++;
        return { t, hit };
    }).sort((a, b) => b.hit - a.hit);
    return scored.slice(0, limit).map(x => x.t).join('、');
}

const PROMPT_HEAD = `你是中文小说设定集的"专有名词抄写员"。只做一件事：把下面原文里出现的专有名词抄出来。

规则：
1. 必须是原文里逐字出现的词，不许改写、不许补充原文没有的名字、不许把描述概括成名字。
2. 每个词 2–12 个字。普通名词（力量、气息、时间、世界）、句子片段、纯数字都不要。
3. 不要拼音、不要别名、不要解释、不要编号。
4. 每行一个：词|分类。分类只能是：${TYPES.join('/')}
5. 本段最多 30 个；已知列表里有的不要重复输出。
6. 如果原文里没有专有名词，直接输出"无"。

`;

/**
 * 解析模型输出：支持 `词|分类` 行、JSON 数组、JSON 对象数组。
 */
export function parseTerms(raw) {
    const text = String(raw || '').trim().replace(/^```[a-zA-Z]*\s*/m, '').replace(/```\s*$/m, '');
    if (!text || /^无$/.test(text)) return [];
    const out = [];
    const push = (term, type) => {
        const t = String(term ?? '').trim();
        if (t) out.push({ term: t, type: String(type ?? '').trim() });
    };
    const jsonStart = text.indexOf('[');
    const jsonEnd = text.lastIndexOf(']');
    if (jsonStart >= 0 && jsonEnd > jsonStart) {
        try {
            const arr = JSON.parse(text.slice(jsonStart, jsonEnd + 1));
            if (Array.isArray(arr)) {
                for (const item of arr) {
                    if (Array.isArray(item)) push(item[0], item[1]);
                    else if (typeof item === 'string') push(item, '');
                    else if (item && typeof item === 'object') push(item.term ?? item.t ?? item.word, item.type ?? item.k ?? '');
                }
                return out;
            }
        } catch {
            /* 落到逐行解析 */
        }
    }
    for (const line of text.split(/\r?\n/)) {
        const t = line.trim().replace(/^[-*•\d.、)\s]+/, '');
        if (!t || /^[[{]/.test(t)) continue;
        const parts = t.split(/[|｜,，\t]/).map(x => x.trim());
        push(parts[0], parts[1] || '');
    }
    return out;
}

/** 模型给的词必须在原文逐字出现（忽略空格/标点）。 */
export function verifyTerm(term, text) {
    const t = compact(term);
    if (!t || t.length < 2) return false;
    return compact(text).includes(t);
}

const normType = (type, term) => {
    const t = String(type || '').trim();
    if (TYPES.includes(t)) return t;
    const guess = TYPES.find(x => t.includes(x) || x.includes(t));
    return guess || inferType(term) || '术语';
};

/** 让"取消"一定能退出：底层请求若无视 abort，这里按 300ms 轮询兜底。 */
function raceCancel(promise, shouldCancel) {
    if (!shouldCancel) return promise;
    return new Promise((resolve, reject) => {
        const timer = setInterval(() => {
            if (shouldCancel()) {
                clearInterval(timer);
                reject(new Error('已取消'));
            }
        }, 300);
        promise.then(
            v => { clearInterval(timer); resolve(v); },
            e => { clearInterval(timer); reject(e); },
        );
    });
}

/**
 * 跑一次提取。
 * @param {{
 *   ctx: object, settings: object, sources: object[], cache: object,
 *   onProgress?: (p:object)=>void, shouldCancel?: ()=>boolean,
 *   onAbort?: ()=>void,
 * }} args
 */
export async function runExtraction({ ctx, settings, sources, cache = {}, onProgress, shouldCancel, onAbort }) {
    const cfg = settings.extract || {};
    const plan = planExtraction(sources, {
        chunkChars: Number(cfg.chunkChars) || 2200,
        maxChunks: Number(cfg.maxChunks) || 30,
        skipLongLore: cfg.skipLongLore !== false,
        cache,
    });

    const stats = {
        units: plan.units.length,
        planned: plan.chunks.reduce((n, c) => n + c.units.length, 0),
        chunks: plan.chunks.length,
        skipped: plan.skipped,
        dropped: plan.dropped,
        cached: 0,
        calls: 0,
        terms: 0,
        rejected: 0,
        failed: 0,
    };
    const errors = [];
    const found = new Map(); // compact(term) -> {term,type,source}

    const addTerm = (term, type, sourceName) => {
        const t = String(term || '').trim();
        if (!looksOk(t)) return false;
        const key = compact(t);
        if (found.has(key)) return false;
        found.set(key, { term: t, type: normType(type, t), source: sourceName });
        return true;
    };

    // 1) 代码抽取（免费）
    for (const u of plan.units) {
        for (const item of u.local) addTerm(item.term, item.type, u.title);
    }

    const known = () => [...found.values()].map(x => x.term);
    const nextCache = { ...cache };
    const started = Date.now();
    const concurrency = Math.max(1, Math.min(3, Number(cfg.concurrency) || 2));

    const caller = makeCaller(ctx, settings);

    const queue = plan.chunks.slice();
    let done = 0;

    const report = (note = '') => {
        onProgress?.({
            stage: 'model',
            done,
            total: plan.chunks.length,
            terms: found.size,
            cached: stats.cached,
            rejected: stats.rejected,
            calls: stats.calls,
            note,
        });
    };

    async function worker() {
        while (queue.length) {
            if (shouldCancel?.()) return;
            const chunk = queue.shift();
            const chunkText = chunk.units.map(u => `### ${u.title}\n${u.text}`).join('\n\n');

            // 全缓存命中：跳过模型
            if (chunk.units.every(u => u.cached)) {
                for (const u of chunk.units) {
                    for (const item of u.cached) addTerm(item.term, item.type, u.title);
                }
                stats.cached += chunk.units.length;
                done++;
                report('缓存命中');
                continue;
            }

            const knownText = knownListFor(chunk, known());
            const prompt = PROMPT_HEAD
                + (knownText ? `已知（不要重复）：${knownText}\n\n` : '')
                + '原文：\n' + chunkText;

            try {
                stats.calls++;
                const raw = await raceCancel(caller(prompt, {
                    maxTokens: Math.max(200, Number(cfg.maxOutputTokens) || 500),
                    shouldCancel,
                }), shouldCancel);
                if (shouldCancel?.()) return;
                const parsed = parseTerms(raw);
                const perUnit = new Map(chunk.units.map(u => [u, []]));
                for (const item of parsed) {
                    if (!verifyTerm(item.term, chunkText)) {
                        stats.rejected++;
                        continue;
                    }
                    const type = normType(item.type, item.term);
                    addTerm(item.term, type, chunk.units.find(u => verifyTerm(item.term, u.text))?.title || chunk.units[0]?.title);
                    // 记到包含它的单元缓存里（即使全局已存在，也要记，保证下次整段命中缓存）
                    for (const u of chunk.units) {
                        if (verifyTerm(item.term, u.text)) perUnit.get(u).push({ term: item.term, type });
                    }
                }
                for (const [u, terms] of perUnit) {
                    if (terms.length) nextCache[u.key] = terms;
                    else if (!nextCache[u.key]) nextCache[u.key] = [];
                }
            } catch (err) {
                if (shouldCancel?.()) return;
                stats.failed++;
                errors.push(`${chunk.units[0]?.title || '片段'}：${err.message}`);
            } finally {
                done++;
                report();
            }
        }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, plan.chunks.length || 1) }, () => worker()));

    const merged = mergeEntries([], [...found.values()]);
    stats.terms = merged.entries.length;
    stats.ms = Date.now() - started;
    return { entries: merged.entries, stats, errors, cache: nextCache, cancelled: !!shouldCancel?.() };
}

/** 组一个模型调用函数：优先独立接口，没填就回退到酒馆当前模型。 */
export function makeCaller(ctx, settings) {
    const cfg = settings.extract || {};
    const useCustom = cfg.provider === 'custom' && String(cfg.baseUrl || '').trim();
    if (!useCustom) {
        return async (prompt, { maxTokens = 500 } = {}) => callModel(ctx, prompt, { responseLength: maxTokens, skipWIAN: true });
    }
    return async (prompt, { maxTokens = 500, shouldCancel } = {}) => callChat({
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model: cfg.model,
        prompt,
        maxTokens,
        temperature: Number(cfg.temperature) || 0,
        shouldCancel,
    });
}

export function chatEndpoint(baseUrl) {
    let base = String(baseUrl || '').trim().replace(/\/+$/, '');
    if (!base) return '';
    if (/\/chat\/completions$/.test(base)) return base;
    if (/\/v1$/.test(base)) return `${base}/chat/completions`;
    return `${base}/v1/chat/completions`;
}

export function modelsEndpoint(baseUrl) {
    let base = String(baseUrl || '').trim().replace(/\/+$/, '');
    if (!base) return '';
    base = base.replace(/\/chat\/completions$/, '');
    if (/\/models$/.test(base)) return base;
    if (/\/v1$/.test(base)) return `${base}/models`;
    return `${base}/v1/models`;
}

/** 拉取 OpenAI 兼容接口的模型列表。 */
export async function listModels({ baseUrl, apiKey }) {
    const url = modelsEndpoint(baseUrl);
    if (!url) throw new Error('先填接口地址');
    let res;
    try {
        res = await fetch(url, {
            headers: { ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        });
    } catch {
        throw new Error('连不上接口（地址错 / CORS / 服务没开）');
    }
    if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`接口 ${res.status}${body ? '：' + body.slice(0, 120) : ''}`);
    }
    const data = await res.json().catch(() => null);
    const arr = Array.isArray(data) ? data : data?.data;
    if (!Array.isArray(arr)) throw new Error('返回格式不像 OpenAI 模型列表');
    const ids = arr.map(x => (typeof x === 'string' ? x : x?.id)).filter(Boolean);
    if (!ids.length) throw new Error('接口返回了空模型列表');
    return [...new Set(ids)].sort((a, b) => String(a).localeCompare(String(b)));
}

let activeControllers = new Set();

export function abortExtraction() {
    for (const c of activeControllers) {
        try { c.abort(); } catch { /* ignore */ }
    }
    activeControllers.clear();
}

/** OpenAI 兼容 chat/completions；返回正文文本。 */
export async function callChat({ baseUrl, apiKey, model, prompt, maxTokens = 500, temperature = 0, shouldCancel }) {
    const endpoint = chatEndpoint(baseUrl);
    if (!endpoint) throw new Error('还没填提取接口地址');
    if (!model) throw new Error('还没填提取模型名');
    const controller = new AbortController();
    activeControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), 120000);
    try {
        const res = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
            },
            body: JSON.stringify({
                model,
                messages: [{ role: 'user', content: prompt }],
                temperature,
                max_tokens: maxTokens,
                stream: false,
            }),
            signal: controller.signal,
        });
        if (!res.ok) {
            const body = await res.text().catch(() => '');
            throw new Error(`接口 ${res.status}${body ? '：' + body.slice(0, 160) : ''}`);
        }
        const data = await res.json();
        const text = data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text ?? '';
        if (!text) throw new Error('接口返回空内容');
        return text;
    } catch (err) {
        if (err.name === 'AbortError') {
            if (shouldCancel?.()) throw new Error('已取消');
            throw new Error('请求超时（120s）');
        }
        if (err instanceof TypeError) throw new Error('连不上提取接口（地址错 / CORS / 服务没开）');
        throw err;
    } finally {
        clearTimeout(timer);
        activeControllers.delete(controller);
    }
}

/** 测试独立接口。 */
export async function testExtractModel(settings) {
    const cfg = settings.extract || {};
    const t0 = performance.now();
    const text = await callChat({
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model: cfg.model,
        prompt: '只回复两个字：收到',
        maxTokens: 16,
        temperature: 0,
    });
    return { ms: Math.round(performance.now() - t0), text: String(text).trim().slice(0, 40) };
}

export { stopModelCall };
