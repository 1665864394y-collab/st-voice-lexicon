import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { collectSources, quickExtract, aiExtract, inferType } from '../src/card.js';
import { callModel, parseJsonArray, polishText } from '../src/ai.js';
import { ensurePinyin } from '../src/pinyin.js';

const CARD = process.env.VL_TEST_CARD
    || 'C:\\Users\\ASUS\\AppData\\Roaming\\com.tauritavern.client\\data\\default-user\\characters\\《道渊》v5.4.2.png';
const HAS_CARD = fs.existsSync(CARD);

/** 从酒馆 PNG 角色卡里抠出角色 JSON（tEXt 块 chara/ccv3，base64）。 */
function readCardJson(file) {
    const buf = fs.readFileSync(file);
    let off = 8;
    while (off < buf.length) {
        const len = buf.readUInt32BE(off);
        const type = buf.toString('ascii', off + 4, off + 8);
        const data = buf.subarray(off + 8, off + 8 + len);
        off += 12 + len;
        if (type !== 'tEXt' && type !== 'iTXt') continue;
        const zero = data.indexOf(0);
        const key = data.toString('latin1', 0, zero);
        if (!['chara', 'ccv3', 'Chara'].includes(key)) continue;
        const b64 = data.toString('latin1', zero + 1).replace(/^\0+/, '');
        try {
            return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
        } catch {
            /* 继续找 */
        }
    }
    throw new Error('没找到角色卡 JSON');
}

let card = null;
before(async () => {
    if (HAS_CARD) card = readCardJson(CARD);
    await ensurePinyin();
});

test('真实角色卡可解析（道渊 v5.4.2）', { skip: !HAS_CARD }, () => {
    const data = card.data || card;
    assert.ok(data.name, '没有 name');
    const book = data.character_book;
    assert.ok(book && book.entries.length > 100, `世界书条目 ${book?.entries?.length}`);
});

test('collectSources 收集角色卡 + 内嵌世界书', { skip: !HAS_CARD }, async () => {
    const ctx = { characterId: 0, characters: [{ data: card.data }], chat: [{ mes: '苏千媚来了' }] };
    const sources = await collectSources(ctx, { card: true, book: true, chat: true });
    assert.ok(sources.length > 50, `素材段数 ${sources.length}`);
    const text = sources.map(s => s.text).join('\n');
    assert.ok(text.includes('苏千媚'));
});

test('collectSources 兼容酒馆载入后的对象形 entries', { skip: !HAS_CARD }, async () => {
    const data = JSON.parse(JSON.stringify(card.data));
    // 酒馆把 entries 数组转成 {uid: entry} 的数字键对象
    const asObject = {};
    data.character_book.entries.forEach((e, i) => { asObject[String(i)] = e; });
    data.character_book.entries = asObject;
    const ctx = { characterId: 0, characters: [{ data }] };
    const sources = await collectSources(ctx, { card: true, book: true });
    assert.ok(sources.length > 50, `素材段数 ${sources.length}`);
    const entries = quickExtract(sources);
    assert.ok(entries.length > 80, `本地提取 ${entries.length}`);
});

test('collectSources 可用 characterId 指定卡，不依赖当前聊天', async () => {
    const ctx = {
        characterId: 0,
        characters: [
            { data: { name: '甲角色', description: '甲的描述' } },
            { data: { name: '乙角色', description: '', character_book: { entries: [{ keys: ['乙一', '乙二'], comment: '乙条目', content: '乙的设定' }] } } },
        ],
    };
    const a = await collectSources(ctx, { card: true, book: true });
    assert.ok(a.every(s => !s.title.includes('乙')), '默认只读当前角色');
    const b = await collectSources(ctx, { card: true, book: true, characterId: 1 });
    assert.ok(b.some(s => s.title.includes('内嵌世界书')), '指定卡后应读到它的世界书');
    assert.ok(b.some(s => s.text.includes('乙一')));
});
test('collectSources 默认过滤记忆表格/运行时条目', async () => {
    const ctx = {
        characterId: 0,
        characters: [{ data: { name: '甲', character_book: { entries: [
            { keys: ['苏千媚'], comment: '苏千媚', content: '主角' },
            { keys: ['AM0001'], comment: '记忆表格 AM0001', content: '表格内容' },
        ] } } }],
    };
    const a = await collectSources(ctx, { card: false, book: true });
    assert.ok(a.every(s => !s.text.includes('AM0001')), '默认应过滤表格条目');
    const b = await collectSources(ctx, { card: false, book: true, excludeRuntime: false });
    assert.ok(b.some(s => s.text.includes('AM0001')), '关掉过滤后应保留');
});
test('quickExtract 从世界书关键词里捞出专名', { skip: !HAS_CARD }, async () => {
    const ctx = { characterId: 0, characters: [{ data: card.data }] };
    const sources = await collectSources(ctx, { card: true, book: true });
    const entries = quickExtract(sources);
    assert.ok(entries.length > 80, `本地提取 ${entries.length}`);
    const terms = entries.map(e => e.term);
    assert.ok(terms.includes('金丹期'), `缺金丹期：${terms.slice(0, 20).join('、')}`);
    assert.ok(terms.every(t => t.length >= 2 && t.length <= 12), '词条长度越界');
    assert.ok(new Set(terms).size === terms.length, '有重复词条');
});

test('inferType 按后缀猜分类', () => {
    assert.equal(inferType('炼气期'), '境界');
    assert.equal(inferType('云上瑶池'), '宗门势力');
    assert.equal(inferType('南离火洲'), '地名');
    assert.equal(inferType('天凤涅槃经'), '功法');
    assert.equal(inferType('小绿瓶'), '法宝器物');
});

test('callModel 兼容 generateQuietPrompt 与 generateRaw', async () => {
    let seen = null;
    const quiet = { generateQuietPrompt: async opts => { seen = opts; return '{"ok":1}'; } };
    assert.equal(await callModel(quiet, 'hi', { responseLength: 500 }), '{"ok":1}');
    assert.equal(seen.quietPrompt, 'hi');
    assert.equal(seen.responseLength, 500);
    assert.equal(seen.skipWIAN, true);

    const raw = { generateRaw: async opts => { seen = opts; return 'raw!' ; } };
    assert.equal(await callModel(raw, 'x'), 'raw!');
    assert.equal(seen.prompt, 'x');

    await assert.rejects(() => callModel({}, 'x'), /没有可用的模型调用接口/);
    await assert.rejects(() => callModel({ generateRaw: async () => '' }, 'x'), /没有返回内容/);
});

test('parseJsonArray 容错', () => {
    assert.equal(parseJsonArray('```json\n[{"term":"甲"}]\n```').length, 1);
    assert.equal(parseJsonArray('[{"term":"甲"},]').length, 1);
    assert.equal(parseJsonArray('前缀 [ {"term":"乙"} ] 后缀').length, 1);
    const lines = parseJsonArray('甲|人名|jia|甲一、甲二\n乙|地名');
    assert.equal(lines.length, 2);
    assert.deepEqual(lines[0].aliases, ['甲一', '甲二']);
    assert.equal(parseJsonArray('完全不是 JSON').length, 0);
});

test('aiExtract 解析模型输出并去重合并', async () => {
    let calls = 0;
    const ctx = {
        generateQuietPrompt: async () => {
            calls++;
            return JSON.stringify([
                { term: '苏千媚', type: '人名', pinyin: 'su qian mei', aliases: ['苏千眉', '苏迁媚'] },
                { term: '南离火洲', type: '地名', pinyin: 'nan li huo zhou', aliases: ['南离火州'] },
            ]);
        },
    };
    const long = '苏千媚与南离火洲。'.repeat(2000);
    const res = await aiExtract(ctx, [{ title: '素材', text: long }], { maxChunks: 3 });
    assert.ok(calls >= 2, `调用次数 ${calls}`);
    assert.equal(res.entries.length, 2);
    assert.deepEqual(res.entries[0].aliases.sort(), ['苏千迁媚'.slice(0, 0), '苏千眉', '苏迁媚'].filter(Boolean).sort());
    assert.equal(res.failed, 0);
});

test('polishText 解析 JSON 并返回 fixes', async () => {
    const ctx = { generateRaw: async () => '```json\n{"text":"苏千媚在南离火洲","fixes":[["苏千眉","苏千媚"]]}\n```' };
    const res = await polishText(ctx, '苏千眉在南离火洲', []);
    assert.equal(res.text, '苏千媚在南离火洲');
    assert.deepEqual(res.fixes, [{ from: '苏千眉', to: '苏千媚' }]);
});




