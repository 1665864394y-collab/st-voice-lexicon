import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import {
    parseTerms,
    verifyTerm,
    planExtraction,
    runExtraction,
    localTermsOf,
    chatEndpoint,
    callChat,
    listModels,
    TYPES,
} from '../src/extract.js';

const lines = (...rows) => rows.join('\n');

function fakeCtx(handler) {
    const ctx = {
        calls: 0,
        active: 0,
        maxActive: 0,
        generateQuietPrompt: async opts => {
            ctx.calls++;
            ctx.active++;
            ctx.maxActive = Math.max(ctx.maxActive, ctx.active);
            try {
                return await handler(opts, ctx.calls);
            } finally {
                ctx.active--;
            }
        },
    };
    return ctx;
}

const settings = extra => ({
    extract: {
        provider: 'st',
        concurrency: 1,
        chunkChars: 900,
        maxChunks: 8,
        maxOutputTokens: 200,
        skipLongLore: true,
        ...extra,
    },
});

test('parseTerms 支持行格式 / JSON / 无', () => {
    assert.deepEqual(parseTerms('苏千媚|人名\n南离火洲|地名'), [
        { term: '苏千媚', type: '人名' },
        { term: '南离火洲', type: '地名' },
    ]);
    assert.deepEqual(parseTerms('```\n[["苏千媚","人名"]]\n```'), [{ term: '苏千媚', type: '人名' }]);
    assert.deepEqual(parseTerms('1. 苏千媚|人名'), [{ term: '苏千媚', type: '人名' }]);
    assert.deepEqual(parseTerms('无'), []);
});

test('verifyTerm 只认原文逐字出现的词', () => {
    const text = '苏千媚站在南离火洲，血神·绯月笑了。';
    assert.equal(verifyTerm('苏千媚', text), true);
    assert.equal(verifyTerm('南离火洲', text), true);
    assert.equal(verifyTerm('血神绯月', text), true);
    assert.equal(verifyTerm('玄虚掌教', text), false);
    assert.equal(verifyTerm('苏千', text), true); // 子串也算出现，长度另有过滤
});

test('localTermsOf 抓关键词/书名号/标题', () => {
    const terms = localTermsOf({
        title: '内嵌世界书·苏千媚',
        text: '关键词：苏千媚、南离火洲\n她修炼《天凤涅槃经》。',
    }).map(x => x.term);
    assert.ok(terms.includes('苏千媚'));
    assert.ok(terms.includes('南离火洲'));
    assert.ok(terms.includes('天凤涅槃经'));
});

test('planExtraction 切段、跳过超长规则条目、识别缓存', () => {
    const longLore = '规则说明。'.repeat(800);
    const sources = [
        { title: '内嵌世界书·苏千媚', text: '关键词：苏千媚、南离火洲\n苏千媚站在南离火洲。' },
        { title: '内嵌世界书·规则', text: longLore },
        { title: '角色卡·角色描述', text: '苏千媚是云澜宗弟子。'.repeat(40) },
    ];
    const plan = planExtraction(sources, { chunkChars: 300, maxChunks: 10, skipLongLore: true });
    assert.ok(plan.chunks.length >= 1);
    assert.ok(plan.skipped >= 1, '超长无关键词条目应被跳过');
    assert.ok(plan.units.some(u => u.title.includes('苏千媚')));

    const cache = {};
    for (const u of plan.units) {
        if (!u.skip) cache[u.key] = [{ term: '缓存词', type: '人名' }];
    }
    const plan2 = planExtraction(sources, { chunkChars: 300, maxChunks: 10, cache });
    assert.ok(plan2.cachedChunks >= 1, '全部命中的段应被识别为缓存');
});

test('runExtraction：代码先抽 + 模型只补新词 + 丢弃幻觉', async () => {
    const sources = [{
        title: '内嵌世界书·苏千媚',
        text: '关键词：苏千媚、南离火洲\n苏千媚站在南离火洲，手中托着虚天鼎。',
    }];
    const ctx = fakeCtx(() => lines('苏千媚|人名', '虚天鼎|法宝器物', '玄虚掌教|人名', '不存在的人|人名'));
    const res = await runExtraction({ ctx, settings: settings(), sources });
    const terms = res.entries.map(e => e.term);
    assert.ok(terms.includes('苏千媚'));
    assert.ok(terms.includes('南离火洲'));
    assert.ok(terms.includes('虚天鼎'));
    assert.equal(terms.includes('玄虚掌教'), false, '原文没有的词必须丢弃');
    assert.equal(terms.includes('不存在的人'), false);
    assert.equal(res.stats.rejected, 2);
    assert.equal(res.stats.calls, 1);
    assert.ok(res.entries.every(e => TYPES.includes(e.type)));
});

test('runExtraction：缓存命中后不再调用模型', async () => {
    const sources = [{ title: '内嵌世界书·A', text: '关键词：苏千媚、虚天鼎\n苏千媚站在南离火洲，手中托着虚天鼎。' }];
    const ctx = fakeCtx(() => '虚天鼎|法宝器物');
    const first = await runExtraction({ ctx, settings: settings(), sources });
    assert.equal(ctx.calls, 1);
    const second = await runExtraction({ ctx, settings: settings(), sources, cache: first.cache });
    assert.equal(ctx.calls, 1, '第二次应完全走缓存');
    assert.equal(second.stats.cached >= 1, true);
    assert.ok(second.entries.some(e => e.term === '虚天鼎'));
});

test('runExtraction：取消能停下后续段', async () => {
    const sources = Array.from({ length: 6 }, (_, i) => ({
        title: `内嵌世界书·条目${i}`,
        text: `关键词：词条${i}\n词条${i}站在这里。`.repeat(20),
    }));
    let cancelled = false;
    const ctx = fakeCtx(() => {
        cancelled = true; // 第一次调用后就取消
        return '新词|术语';
    });
    const res = await runExtraction({
        ctx,
        settings: settings({ concurrency: 2, chunkChars: 200 }),
        sources,
        shouldCancel: () => cancelled,
    });
    assert.equal(res.cancelled, true);
    assert.ok(res.stats.calls <= 2, `取消后不应继续调用，实际 ${res.stats.calls}`);
});

test('runExtraction：模型不响应时取消也能退出', async () => {
    const sources = [{ title: '内嵌世界书·A', text: '关键词：苏千媚\n苏千媚站在这里。' }];
    const ctx = fakeCtx(() => new Promise(() => {})); // 永不 resolve
    let cancelled = false;
    setTimeout(() => { cancelled = true; }, 150);
    const t0 = Date.now();
    const res = await runExtraction({
        ctx,
        settings: settings({ concurrency: 1 }),
        sources,
        shouldCancel: () => cancelled,
    });
    assert.equal(res.cancelled, true);
    assert.ok(Date.now() - t0 < 4000, `耗时 ${Date.now() - t0}ms`);
});

test('runExtraction：并发受配置限制', async () => {
    const sources = Array.from({ length: 4 }, (_, i) => ({
        title: `内嵌世界书·条目${i}`,
        text: `关键词：甲${i}\n甲${i}在这里。`.repeat(30),
    }));
    const ctx = fakeCtx(async () => {
        await new Promise(r => setTimeout(r, 30));
        return '乙|人名';
    });
    await runExtraction({ ctx, settings: settings({ concurrency: 2, chunkChars: 300, maxChunks: 8 }), sources });
    assert.ok(ctx.maxActive <= 2, `并发 ${ctx.maxActive}`);
    assert.ok(ctx.maxActive >= 2, `应并发起来，实际 ${ctx.maxActive}`);
});

test('chatEndpoint 归一化', () => {
    assert.equal(chatEndpoint('https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1/chat/completions');
    assert.equal(chatEndpoint('https://api.deepseek.com'), 'https://api.deepseek.com/v1/chat/completions');
    assert.equal(chatEndpoint('https://x/v1/chat/completions'), 'https://x/v1/chat/completions');
    assert.equal(chatEndpoint(''), '');
});

test('callChat：成功解析 / 401 报错', async () => {
    const server = http.createServer((req, res) => {
        if (req.headers.authorization === 'Bearer bad') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end('{"error":"bad key"}');
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '苏千媚|人名' } }] }));
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}/v1`;

    const ok = await callChat({ baseUrl: base, model: 'm', prompt: 'x' });
    assert.equal(ok, '苏千媚|人名');
    await assert.rejects(() => callChat({ baseUrl: base, model: 'm', prompt: 'x', apiKey: 'bad' }), /401/);
    server.close();
});

test('listModels：拉取并去重排序 / 报错', async () => {
    const server = http.createServer((req, res) => {
        if (req.url === '/v1/models') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'qwen-turbo' }, { id: 'deepseek-chat' }, { id: 'deepseek-chat' }] }));
            return;
        }
        res.writeHead(404);
        res.end('nope');
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const models = await listModels({ baseUrl: `http://127.0.0.1:${port}/v1` });
    assert.deepEqual(models, ['deepseek-chat', 'qwen-turbo']);
    await assert.rejects(() => listModels({ baseUrl: '' }), /先填接口地址/);
    server.close();
});

