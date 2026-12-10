// 模型调用与 JSON 解析：词库抽取、识别结果精修。
// 走酒馆当前连接（generateQuietPrompt / generateRaw），不需要额外 API key。

export function hasModel(ctx) {
    return typeof ctx?.generateQuietPrompt === 'function' || typeof ctx?.generateRaw === 'function';
}

/** 中止酒馆正在跑的生成（取消按钮用）。 */
export function stopModelCall(ctx) {
    try {
        if (typeof ctx?.stopGeneration === 'function') {
            ctx.stopGeneration();
            return true;
        }
    } catch (err) {
        console.warn('[voice-lexicon] stopGeneration 失败', err);
    }
    try {
        const btn = document.querySelector('#mes_stop');
        if (btn) {
            btn.click();
            return true;
        }
    } catch { /* ignore */ }
    return false;
}

/**
 * 调一次模型。失败抛出可读错误。
 * @param {object} ctx SillyTavern.getContext()
 * @param {string} prompt
 * @param {{responseLength?:number, systemPrompt?:string, quietToLoud?:boolean}} [opts]
 */
export async function callModel(ctx, prompt, opts = {}) {
    const responseLength = Math.max(256, Number(opts.responseLength) || 3000);
    let text = '';
    if (typeof ctx?.generateQuietPrompt === 'function') {
        text = await ctx.generateQuietPrompt({
            quietPrompt: prompt,
            quietToLoud: !!opts.quietToLoud,
            skipWIAN: true,
            responseLength,
            removeReasoning: true,
        });
    } else if (typeof ctx?.generateRaw === 'function') {
        text = await ctx.generateRaw({
            prompt,
            responseLength,
            systemPrompt: opts.systemPrompt || '',
        });
    } else {
        throw new Error('当前酒馆版本没有可用的模型调用接口');
    }
    const out = String(text ?? '').trim();
    if (!out) throw new Error('模型没有返回内容（可能是思考型模型把输出额度用完了）');
    return out;
}

function stripFence(text) {
    return String(text || '')
        .trim()
        .replace(/^```(?:json|JSON)?\s*/m, '')
        .replace(/```\s*$/m, '')
        .trim();
}

/** 从模型输出里尽量抠出数组；失败返回 []。 */
export function parseJsonArray(text) {
    const s = stripFence(text);
    const start = s.indexOf('[');
    const end = s.lastIndexOf(']');
    if (start >= 0 && end > start) {
        try {
            const arr = JSON.parse(s.slice(start, end + 1));
            if (Array.isArray(arr)) return arr;
        } catch {
            /* 尝试修一下常见的尾逗号 */
            try {
                const fixed = s.slice(start, end + 1).replace(/,\s*([\]}])/g, '$1');
                const arr = JSON.parse(fixed);
                if (Array.isArray(arr)) return arr;
            } catch {
                /* ignore */
            }
        }
    }
    // 退路：一行一个 `词条|分类|拼音|别名1、别名2`
    const lines = s.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    const out = [];
    if (lines.length < 2 && !lines[0]?.includes('|')) return out;
    for (const line of lines) {
        const t = line.replace(/^[-*•]\s*/, '');
        if (!t || /^[[{]/.test(t)) continue;
        const parts = t.split('|').map(x => x.trim());
        if (parts[0] && parts[0].length <= 20) {
            out.push({
                term: parts[0],
                type: parts[1] || '',
                pinyin: parts[2] || '',
                aliases: parts[3] ? parts[3].split(/[、,，/]/).map(x => x.trim()).filter(Boolean) : [],
            });
        }
    }
    return out;
}

const POLISH_PROMPT = terms => `你是中文语音输入的校对器。下面给出「词条表」和「识别原文」。

任务：只把识别原文里明显被听错的专有名词，改成词条表里的正确写法。其余内容一个字都不要动：不改标点、不调语序、不增删任何词、不改口语。

规则：
- 只有读音高度接近、且词条表里确实有这个词时才改；拿不准就不改。
- 同一个人/地名可能对应多个词条，选最贴近上下文的一个。
- 不要把普通词语替换成专有名词，除非读音几乎相同且上下文明确。
- 输出严格 JSON（不要 markdown 代码块、不要解释）：
{"text":"校对后的全文","fixes":[["错写","正确"]]}

词条表（只列可能相关的）：
${terms}

识别原文：
`;

/** 用模型精修一段识别结果。失败时抛错，由调用方决定是否降级。 */
export async function polishText(ctx, text, entries, { responseLength = 1600 } = {}) {
    const src = String(text || '').slice(0, 1200);
    if (!src.trim()) return { text: src, fixes: [] };
    const terms = (entries || [])
        .map(e => e.term + (e.type ? `（${e.type}）` : ''))
        .slice(0, 220)
        .join('、');
    const raw = await callModel(ctx, POLISH_PROMPT(terms) + src, { responseLength });
    const s = stripFence(raw);
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('模型没按 JSON 返回');
    const obj = JSON.parse(s.slice(start, end + 1));
    const out = String(obj.text ?? '').trim();
    if (!out) throw new Error('模型返回空文本');
    const fixes = Array.isArray(obj.fixes) ? obj.fixes.filter(f => Array.isArray(f) && f.length >= 2).map(f => ({ from: String(f[0]), to: String(f[1]) })) : [];
    return { text: out, fixes };
}
