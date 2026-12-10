// 角色卡 / 世界书 / 聊天记录 → 词库。
// 两种方式：本地快速提取（0 token）+ 模型深度提取（带别名与拼音）。

import { makeEntry, mergeEntries, compact, countCjk } from './lexicon.js';
import { callModel, parseJsonArray } from './ai.js';

const STOPWORDS = new Set(('一个 一些 一样 一切 一起 一直 一般 一边 一旦 一点 一下 一切 什么 怎么 这样 那样 这些 那些 这个 那个 ' +
    '我们 你们 他们 她们 它们 自己 别人 大家 有人 没人 现在 刚才 以后 以前 时候 地方 东西 事情 问题 办法 感觉 知道 觉得 ' +
    '因为 所以 但是 可是 而且 然后 如果 虽然 只是 已经 可以 应该 需要 没有 不是 就是 还是 也是 都是 真的 好像 似乎 突然 ' +
    '终于 马上 立刻 一直 继续 开始 结束 看着 听到 说道 笑道 心中 眼中 手中 身上 面前 身后 周围 空气 声音 目光 神色 气息 ' +
    '修为 实力 境界 力量 速度 时间 空间 世界 天地 天地 大道 天道 规则 法则 能量 灵力 真气 仙气 魔气 血气 神魂 元神 肉身').split(/\s+/));

const TYPE_SUFFIX = [
    ['境界', /(期|境|层|重|阶|级)$/],
    ['地名', /(洲|域|界|山|谷|城|国|都|京|州|府|郡|县|镇|村|林|海|湖|河|江|峰|岭|原|漠|窟|洞|塔|桥|关|渡|岛)$/],
    ['宗门势力', /(宗|门|派|教|殿|阁|宫|府|盟|会|帮|族|朝|楼|堂|观|寺|院|池)$/],
    ['功法', /(经|诀|功|法|术|典|篇|录|谱|咒|印|阵|图|书|卷|章|式|拳|掌|指|步|腿|刀法|剑法|枪法)$/],
    ['法宝器物', /(剑|刀|枪|鼎|炉|钟|塔|镜|珠|环|镯|簪|印|符|幡|旗|伞|琴|箫|笛|扇|笔|卷|匣|瓶|壶|杯|盘|轮|梭|针|线|链|甲|袍|靴|冠)$/],
    ['妖兽灵兽', /(兽|妖|龙|凤|狐|蛇|雕|鹰|虎|狼|豹|熊|猿|猴|鹿|鹤|龟|蛟|蟒|蛛|蝎|蝶|蜂|蚁|鱼|鸟|雀|犬|马|牛|羊|鼠|兔)$/],
];

export function inferType(term) {
    for (const [type, re] of TYPE_SUFFIX) if (re.test(term)) return type;
    return '';
}

function looksLikeTerm(term) {
    const t = String(term || '').trim();
    if (t.length < 2 || t.length > 12) return false;
    if (countCjk(t) < 2) return false;
    if (STOPWORDS.has(t)) return false;
    if (/[的了是我你他她它这那就也都很吗呢吧啊呀哦嗯]/.test(t)) return false;
    if (/^[\d\p{P}\p{S}\s]+$/u.test(t)) return false;
    if (/[，。！？；：""''《》（）()【】…—]/.test(t)) return false;
    return true;
}

function push(list, seen, term, type = '') {
    const t = String(term || '').trim().replace(/^《|》$/g, '');
    if (!looksLikeTerm(t)) return;
    const key = compact(t);
    if (seen.has(key)) return;
    seen.add(key);
    list.push(makeEntry({ term: t, type: type || inferType(t) }));
}

/** 取角色卡对象；characterId 可显式指定（不依赖当前聊天）。 */
export function currentCharacter(ctx, characterId) {
    let c = ctx;
    if (!c || c.characterId === undefined || c.characterId === null || c.characterId === '') {
        try {
            const fresh = globalThis.SillyTavern?.getContext?.();
            if (fresh) c = fresh;
        } catch { /* ignore */ }
    }
    const explicit = characterId === 0 || characterId ? characterId : null;
    const chid = explicit !== null ? explicit : (c?.characterId ?? c?.this_chid);
    if (chid === undefined || chid === null || chid === '') return null;
    return c?.characters?.[chid] ?? null;
}

export function characterName(ctx, characterId) {
    const ch = currentCharacter(ctx, characterId);
    const data = ch?.data ?? ch;
    return data?.name || ch?.name || '';
}

/** 世界书条目：兼容数组与 {uid: entry} 两种形态。 */
export function extractBookEntries(book) {
    const raw = book?.entries;
    if (!raw) return [];
    return Array.isArray(raw) ? raw : Object.values(raw);
}

const cardFileCache = new Map();

/**
 * 从角色卡 PNG 里读角色数据（tEXt 块 chara/ccv3）。
 * 酒馆导入卡时会把内嵌世界书转存成 world 文件；那个文件损坏/缺失时用这里兜底。
 */
export async function readCardFile(avatar) {
    if (!avatar) return null;
    if (cardFileCache.has(avatar)) return cardFileCache.get(avatar);
    const promise = (async () => {
        try {
            const res = await fetch(`/characters/${encodeURIComponent(avatar)}`);
            if (!res.ok) return null;
            const buf = await res.arrayBuffer();
            const view = new DataView(buf);
            const latin1 = new TextDecoder('latin1');
            let off = 8;
            while (off + 8 <= buf.byteLength) {
                const len = view.getUint32(off);
                if (off + 12 + len > buf.byteLength) break;
                const type = latin1.decode(new Uint8Array(buf, off + 4, 4));
                const data = new Uint8Array(buf, off + 8, len);
                off += 12 + len;
                if (type !== 'tEXt' && type !== 'iTXt') continue;
                const nul = data.indexOf(0);
                if (nul < 0) continue;
                const key = latin1.decode(data.subarray(0, nul));
                if (key !== 'chara' && key !== 'ccv3') continue;
                const b64 = latin1.decode(data.subarray(nul + 1)).replace(/^\0+/, '').replace(/\s+/g, '');
                const text = new TextDecoder('utf-8').decode(Uint8Array.from(atob(b64), c => c.charCodeAt(0)));
                return JSON.parse(text);
            }
            return null;
        } catch (err) {
            console.warn('[voice-lexicon] 读取角色卡 PNG 失败', err);
            return null;
        }
    })();
    cardFileCache.set(avatar, promise);
    return promise;
}

/** 运行时注入的条目（记忆表格 / ACU / MVU / 变量等）：默认不当作"角色卡原始设定"。 */
const RUNTIME_ENTRY = /(TavernDB|记忆表格|表格[-_·]\d|(^|[^\w])AM\d{3,}|_qrf|ACU[-_]|状态栏)/i;

function looksRuntimeEntry(entry) {
    const keysRaw = entry?.keys ?? entry?.key ?? [];
    const keys = Array.isArray(keysRaw) ? keysRaw.join(' ') : String(keysRaw || '');
    // 只看标题第一行：角色卡注释里常带 ACU 元数据块，不能据此判定
    const comment = String(entry?.comment || entry?.name || '').split('\n')[0];
    const text = `${comment} ${keys}`.slice(0, 200);
    return RUNTIME_ENTRY.test(text);
}

/** 收集素材。 */
export async function collectSources(ctx, options = {}) {
    const opts = {
        card: true, book: true, world: false, chat: false, chatLimit: 8,
        characterId: null, excludeRuntime: true, ...options,
    };
    const sources = [];
    const ch = currentCharacter(ctx, opts.characterId);
    const data = (ch?.data ?? ch) || {};

    // 内嵌世界书优先读角色卡 PNG 里的原始数据：运行时（记忆表格/ACU）往角色对象或世界书里
    // 追加的条目不会出现在卡里，这样拿到的才是"这张卡出厂时的设定"。
    let pngCard = null;
    const liveBook = extractBookEntries(data.character_book || ch?.character_book);
    const cardEmpty = !String(data.description || '').trim() && !String(data.first_mes || '').trim();
    if (ch?.avatar && (opts.book || (opts.card && cardEmpty))) {
        pngCard = await readCardFile(ch.avatar);
    }
    const pngData = pngCard?.data ?? pngCard ?? {};
    const pick = (key) => String(data[key] || pngData[key] || '').trim();

    if (opts.card) {
        const fields = [
            ['角色名', pick('name')],
            ['角色描述', pick('description')],
            ['性格', pick('personality')],
            ['场景', pick('scenario')],
            ['开场白', pick('first_mes')],
            ['对话示例', pick('mes_example')],
            ['系统提示', pick('system_prompt')],
            ['历史后指令', pick('post_history_instructions')],
        ];
        for (const [title, text] of fields) {
            if (text) sources.push({ title: `角色卡·${title}`, text, kind: 'card' });
        }
    }

    if (opts.book) {
        const originalBook = extractBookEntries(pngData.character_book || pngCard?.character_book);
        const fromCard = originalBook.length > 0;
        // 卡里有原始书就只用卡里的；没有（比如非 PNG 卡）才退回运行时那份
        const entries = fromCard ? originalBook : liveBook;
        for (const entry of entries) {
            if (!entry) continue;
            // 卡内原始数据保留它自己的启用状态；运行时那份按 disable 过滤
            if (!fromCard && entry.disable === true) continue;
            if (fromCard && entry.enabled === false) continue;
            // 记忆表格/ACU 的导出条目可能被写进卡里，也一并排除（只要用户没关这个开关）
            if (opts.excludeRuntime !== false && looksRuntimeEntry(entry)) continue;
            const title = String(entry.comment || entry.name || '').split('\n')[0].slice(0, 40);
            const content = String(entry.content || '');
            const keysRaw = entry.keys ?? entry.key ?? [];
            const keys = Array.isArray(keysRaw) ? keysRaw.join('、') : String(keysRaw || '');
            const text = [keys && `关键词：${keys}`, content].filter(Boolean).join('\n');
            if (text.trim()) {
                sources.push({
                    title: `内嵌世界书${fromCard ? '（卡内）' : '（运行时）'}·${title || '条目'}`,
                    text: text.slice(0, 6000),
                    kind: 'book',
                    origin: fromCard ? 'card' : 'live',
                });
            }
        }
    }

    if (opts.world) {
        const names = [];
        const bound = data.extensions?.world;
        if (typeof bound === 'string' && bound) names.push(bound);
        const meta = ctx?.chatMetadata?.world_info ?? ctx?.chatMetadata?.worldInfo;
        if (Array.isArray(meta)) names.push(...meta);
        else if (typeof meta === 'string' && meta) names.push(meta);
        for (const name of [...new Set(names)].slice(0, 3)) {
            try {
                const info = await ctx.loadWorldInfo?.(name);
                const rawEntries = info?.entries || {};
                const entries = Array.isArray(rawEntries) ? rawEntries : Object.values(rawEntries);
                for (const entry of entries) {
                    if (!entry || entry.disable === true) continue;
                    if (opts.excludeRuntime !== false && looksRuntimeEntry(entry)) continue;
                    const keysRaw = entry.key ?? entry.keys ?? [];
                    const keys = Array.isArray(keysRaw) ? keysRaw.join('、') : String(keysRaw || '');
                    const text = [keys && `关键词：${keys}`, String(entry.content || '')].filter(Boolean).join('\n');
                    const title = String(entry.comment || name).split('\n')[0].slice(0, 40);
                    if (text.trim()) sources.push({ title: `世界书·${title}`, text: text.slice(0, 6000), kind: 'world', origin: 'world' });
                }
            } catch (err) {
                console.warn('[voice-lexicon] 读取世界书失败', name, err);
            }
        }
    }

    if (opts.chat && Array.isArray(ctx?.chat)) {
        const recent = ctx.chat.slice(-Math.max(1, opts.chatLimit));
        const text = recent
            .map(m => String(m?.mes || '').slice(0, 900))
            .filter(Boolean)
            .join('\n');
        if (text.trim()) sources.push({ title: '最近对话', text, kind: 'chat' });
    }

    return sources;
}

/** 本地快速提取：世界书关键词/标题、书名号、角色名。 */
export function quickExtract(sources) {
    const out = [];
    const seen = new Set();
    for (const src of sources || []) {
        for (const m of String(src.text || '').matchAll(/[《【]([^》】\n]{2,14})[》】]/g)) push(out, seen, m[1]);
    }
    // 世界书关键词与条目名（最可靠）
    for (const src of sources || []) {
        const title = String(src.title || '');
        if (/世界书/.test(title)) {
            const name = title.replace(/^.*?·/, '').replace(/^条目$/, '').trim();
            push(out, seen, name);
            for (const m of String(src.text || '').matchAll(/关键词：([^\n]+)/g)) {
                for (const key of m[1].split(/[、,，]/)) push(out, seen, key.trim());
            }
        }
    }
    // 角色名
    for (const src of sources || []) {
        if (/角色卡·角色名/.test(src.title)) push(out, seen, src.text);
    }
    return out;
}

function chunkSources(sources, maxChars = 5200, maxChunks = 12) {
    const chunks = [];
    let buf = '';
    const flush = () => {
        if (buf.trim()) chunks.push(buf.trim());
        buf = '';
    };
    for (const src of sources || []) {
        const header = `\n\n### ${src.title}\n`;
        const text = src.text || '';
        if (buf.length + text.length + header.length > maxChars) flush();
        let rest = text;
        while (rest.length) {
            const room = maxChars - buf.length - header.length;
            if (room < 800) { flush(); continue; }
            let take = Math.min(room, rest.length);
            if (take < rest.length) {
                const cut = rest.lastIndexOf('\n', take);
                if (cut > take * 0.5) take = cut;
            }
            buf += header + rest.slice(0, take);
            rest = rest.slice(take);
            if (rest.length) flush();
        }
    }
    flush();
    return chunks.slice(0, maxChunks);
}

const EXTRACT_PROMPT = `你是中文小说设定集的专有名词抽取器。读下面的素材，抽出所有"语音输入时容易听错、需要专门纠错"的专有名词。

范围：人名、地名、宗门/势力、功法/法术、法宝/器物、妖兽/灵兽、境界/等级、专有术语。
排除：普通名词、形容词、常用词、句子片段、纯数字、含"的/了/是/我/你"的短语。

每个词输出：
- term：原文写法（2-12 字）
- type：上面八类之一
- pinyin：无声调全拼，音节用空格分开
- aliases：2-4 个语音识别常见的同音/近音错写（只写错字版本，不要原词本身；读音必须接近，比如 苏千媚→苏千眉、苏谦媚）
- note：可选，12 字内说明

严格输出 JSON 数组；不要 markdown 代码块、不要解释、不要重复；本批最多 40 个词。
示例：[{"term":"苏千媚","type":"人名","pinyin":"su qian mei","aliases":["苏千眉","苏迁媚"],"note":"苏家长女"}]

素材：
`;

/**
 * 模型深度提取。
 * @returns {Promise<{entries:object[], chunks:number, failed:number, errors:string[]}>}
 */
export async function aiExtract(ctx, sources, { onProgress, shouldCancel, maxChunks = 12 } = {}) {
    const chunks = chunkSources(sources, 5200, maxChunks);
    const all = [];
    const errors = [];
    let failed = 0;
    for (let i = 0; i < chunks.length; i++) {
        if (shouldCancel?.()) break;
        onProgress?.({ phase: 'extract', done: i, total: chunks.length, terms: all.length, note: `第 ${i + 1}/${chunks.length} 段` });
        try {
            const raw = await callModel(ctx, EXTRACT_PROMPT + chunks[i], { responseLength: 4096 });
            const arr = parseJsonArray(raw);
            if (!arr.length) {
                failed++;
                errors.push(`第 ${i + 1} 段没有解析出词条`);
                continue;
            }
            for (const item of arr) {
                if (!item) continue;
                const term = String(item.term ?? item.word ?? item.name ?? '').trim();
                if (!term) continue;
                const entry = makeEntry({
                    term,
                    type: String(item.type ?? item.category ?? ''),
                    pinyin: String(item.pinyin ?? ''),
                    aliases: item.aliases ?? item.alias ?? [],
                    note: String(item.note ?? ''),
                }, { source: 'llm' });
                if (entry) all.push(entry);
            }
        } catch (err) {
            failed++;
            errors.push(`第 ${i + 1} 段失败：${err.message}`);
        }
    }
    const merged = mergeEntries([], all);
    onProgress?.({ phase: 'extract', done: chunks.length, total: chunks.length, terms: merged.entries.length, note: '完成' });
    return { entries: merged.entries, chunks: chunks.length, failed, errors };
}

const ALIAS_PROMPT = `给下面每个专有名词补 2-4 个"语音识别常见同音/近音错写"（错字版本，不要原词；读音必须接近）。
同时给出无声调全拼。严格输出 JSON 数组，不要解释：
[{"term":"苏千媚","pinyin":"su qian mei","aliases":["苏千眉","苏迁媚"]}]

词条：
`;

/** 给已有词条批量补别名/拼音。 */
export async function aiEnrich(ctx, entries, { onProgress, shouldCancel, batch = 60, call } = {}) {
    const invoke = call || ((prompt, opts) => callModel(ctx, prompt, opts));
    const list = (entries || []).filter(e => e && e.term);
    const out = [];
    for (let i = 0; i < list.length; i += batch) {
        if (shouldCancel?.()) break;
        const slice = list.slice(i, i + batch);
        onProgress?.({ phase: 'enrich', done: i, total: list.length, note: `${i + 1}-${Math.min(i + batch, list.length)}` });
        try {
            const raw = await invoke(ALIAS_PROMPT + slice.map(e => e.term).join('、'), { maxTokens: 3000, shouldCancel });
            for (const item of parseJsonArray(raw)) {
                const term = String(item?.term ?? '').trim();
                if (!term) continue;
                out.push({
                    term,
                    pinyin: String(item.pinyin ?? ''),
                    aliases: Array.isArray(item.aliases) ? item.aliases : [],
                });
            }
        } catch (err) {
            console.warn('[voice-lexicon] 补别名失败', err);
        }
    }
    onProgress?.({ phase: 'enrich', done: list.length, total: list.length, note: '完成' });
    return out;
}






