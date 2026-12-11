import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { compact, makeEntry, mergeEntries, createSet, effectiveEntries, parseLexicon, exportCsv, lexiconStats, buildHotwords } from '../src/lexicon.js';
import { ensurePinyin, syllablesOf, syllableKey, isPinyinReady } from '../src/pinyin.js';
import { createCorrector } from '../src/correct.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const LEX = path.resolve(ROOT, '..', '道渊词库');

before(async () => {
    await ensurePinyin();
});

test('拼音表可用', () => {
    assert.equal(isPinyinReady(), true);
    assert.deepEqual(syllablesOf('苏千媚'), ['su', 'qian', 'mei']);
    assert.deepEqual(syllablesOf('陆明飞'), ['lu', 'ming', 'fei']);
    assert.equal(syllableKey('zhang'), syllableKey('zang'));
    assert.equal(syllableKey('ning'), syllableKey('ling'));
});

test('compact 去掉标点空格', () => {
    assert.equal(compact('血神·绯月'), '血神绯月');
    assert.equal(compact(' 苏 千 媚 '), '苏千媚');
    assert.equal(compact('A-B_c'), 'abc');
});

test('makeEntry 去重别名、拒绝空词', () => {
    const e = makeEntry({ term: '苏千媚', aliases: ['苏千眉', '苏千媚', ''], type: '人名' });
    assert.equal(e.term, '苏千媚');
    assert.deepEqual(e.aliases, ['苏千眉']);
    assert.equal(makeEntry('   '), null);
});

test('mergeEntries 合并别名', () => {
    const { entries, added } = mergeEntries([{ term: '路明非', aliases: ['路鸣非'] }], [{ term: '路明非', aliases: ['陆明飞'], type: '人名' }]);
    assert.equal(added, 0);
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0].aliases.sort(), ['陆明飞', '路鸣非'].sort());
    assert.equal(entries[0].type, '人名');
});

test('解析 txt：注释、拼音、别名', () => {
    const text = ['# 注释', '苏千媚', '青衣 qing yi', '血神·绯月|绯月|人名', '1. 白薇'].join('\n');
    const { entries, format } = parseLexicon(text, 'a.txt');
    assert.equal(format, 'txt');
    const terms = entries.map(e => e.term);
    assert.ok(terms.includes('苏千媚'));
    assert.ok(terms.includes('青衣'));
    assert.ok(terms.includes('白薇'));
    const xue = entries.find(e => e.term === '血神·绯月');
    assert.deepEqual(xue.aliases, ['绯月']);
    assert.equal(xue.type, '人名');
});

test('解析 csv：表头映射', () => {
    const csv = '词条,分类,别名\n苏千媚,人名,"苏千眉,苏倩眉"\n南离火洲,地名,\n';
    const { entries, format } = parseLexicon(csv, 'x.csv');
    assert.equal(format, 'csv');
    assert.equal(entries.length, 2);
    assert.equal(entries[0].type, '人名');
    assert.equal(entries[0].aliases.length, 2);
});

test('解析 json：多种形态', () => {
    assert.equal(parseLexicon('["甲一","乙二"]', 'a.json').entries.length, 2);
    assert.equal(parseLexicon('{"entries":[{"term":"丙三","type":"人名"}]}', 'a.json').entries.length, 1);
    assert.equal(parseLexicon('{"人名":["丁四","戊五"]}', 'a.json').entries[0].type, '人名');
});

test('导入道渊词库：UTF-8 / GBK / 带拼音 / CSV', () => {
    const utf8 = fs.readFileSync(path.join(LEX, '道渊词库_纯词条_UTF8.txt'));
    const r1 = parseLexicon(utf8, '道渊词库_纯词条_UTF8.txt');
    assert.ok(r1.entries.length > 450, `条目数 ${r1.entries.length}`);
    assert.ok(r1.entries.some(e => e.term === '苏千媚'));
    assert.ok(!r1.entries.some(e => e.term.includes('#')), '不应把注释当词条');

    const gbk = fs.readFileSync(path.join(LEX, '道渊词库_纯词条_GBK.txt'));
    const r2 = parseLexicon(gbk, 'x.txt');
    assert.ok(r2.entries.some(e => e.term === '苏千媚'), 'GBK 解码失败');

    const withPinyin = fs.readFileSync(path.join(LEX, '道渊词库_带拼音_UTF8.txt'));
    const r3 = parseLexicon(withPinyin, 'p.txt');
    const su = r3.entries.find(e => e.term === '苏千媚');
    assert.ok(su, '带拼音文件没解析出苏千媚');
    assert.equal(su.pinyin, 'su qian mei');

    const csv = fs.readFileSync(path.join(LEX, '道渊词库_分类表.csv'), 'utf8');
    const r4 = parseLexicon(csv, 'c.csv');
    assert.equal(r4.entries.length, r1.entries.length);
    assert.ok(r4.entries.every(e => e.type));
});

test('effectiveEntries 合并启用集合', () => {
    const a = createSet({ name: 'A', entries: ['苏千媚'] });
    const b = createSet({ name: 'B', entries: ['苏千媚', '青衣'], enabled: false });
    assert.equal(effectiveEntries([a, b]).length, 1);
    b.enabled = true;
    assert.equal(effectiveEntries([a, b]).length, 2);
    assert.deepEqual(lexiconStats([a, b]).types.map(t => t[0]).sort(), ['未分类']);
});

function makeCorrector(terms) {
    const entries = terms.map(t => (typeof t === 'string' ? makeEntry(t) : makeEntry(t)));
    const c = createCorrector(() => entries);
    return { correct: c.correct, entries };
}

test('纠错：精确词条不动、别名归正、标点保留', () => {
    const { correct } = makeCorrector(['苏千媚', { term: '血神·绯月', aliases: ['绯月'] }]);
    assert.equal(correct('苏千媚看了我一眼').text, '苏千媚看了我一眼');
    const r = correct('苏千眉看了我一眼');
    assert.equal(r.text, '苏千媚看了我一眼');
    assert.deepEqual(r.fixes.map(f => [f.from, f.to]), [['苏千眉', '苏千媚']]);
    assert.equal(correct('我叫他「苏千眉」，他没理我。').text, '我叫他「苏千媚」，他没理我。');
    assert.equal(correct('绯月站在门口').text, '血神·绯月站在门口');
});

test('纠错：同音字（拼音）', () => {
    const { correct } = makeCorrector(['路明非', '苏千媚', '南离火洲']);
    assert.equal(correct('陆明飞走进了房间').text, '路明非走进了房间');
    assert.equal(correct('苏迁眉笑了').text, '苏千媚笑了');
    assert.equal(correct('南离火州很热').text, '南离火洲很热');
});

test('纠错：近音与前后鼻音', () => {
    const { correct } = makeCorrector(['林若悠', '青木璇', '姬昊天']);
    assert.equal(correct('林若优在看书').text, '林若悠在看书');
    assert.equal(correct('青木玄抬头').text, '青木璇抬头');
    assert.equal(correct('七号天从北边回来').text, '姬昊天从北边回来');
});

test('纠错：两字同音才改，普通句子不误伤', () => {
    const { correct } = makeCorrector(['青衣', '苏千媚', '路明非']);
    assert.equal(correct('我穿着一件青衣').text, '我穿着一件青衣');
    const long = '今天天气不错，我去了城里，买了些东西，然后回家吃饭，晚上看了一会儿书就睡了。';
    assert.equal(correct(long).text, long);
});

test('纠错：候选歧义时不猜', () => {
    const { correct } = makeCorrector(['林若悠', '林若游']);
    const r = correct('林若由走过来');
    assert.equal(r.text, '林若由走过来');
});

test('纠错：两字同音默认开，常见词不误伤', () => {
    const entries = [makeEntry('青衣'), makeEntry('灵玥'), makeEntry('银月')];
    assert.equal(createCorrector(() => entries).correct('轻衣推门进来').text, '青衣推门进来');
    assert.equal(createCorrector(() => entries).correct('林月走过来').text, '灵玥走过来');
    assert.equal(createCorrector(() => entries).correct('放着音乐').text, '放着音乐', '音乐是常见词，不能改成银月');
    const strict = createCorrector(() => entries, () => ({ shortFuzzy: false })).correct('林月走过来');
    assert.equal(strict.text, '林月走过来', '关掉后不改两字词');
});

test('纠错：不跨句拼接', () => {
    const { correct } = makeCorrector(['苏千媚']);
    assert.equal(correct('苏千。媚笑了').text, '苏千。媚笑了');
});

test('纠错：真实世界书词库下的常见错写', () => {
    const txt = fs.readFileSync(path.join(LEX, '道渊词库_纯词条_UTF8.txt'), 'utf8');
    const { entries } = parseLexicon(txt, 'x.txt');
    const correct = createCorrector(() => entries).correct;
    assert.equal(correct('苏千眉和南离火州').text, '苏千媚和南离火洲');
    assert.equal(correct('玄虚掌教站在云上摇池前').text, '玄虚掌教站在云上瑶池前');
    assert.equal(correct('他祭出虚天顶，念动天凤涅盘经').text, '他祭出虚天鼎，念动天凤涅槃经');
    assert.equal(correct('玄虚掌教站在云上瑶池前').text, '玄虚掌教站在云上瑶池前');
});

test('纠错：长文本性能', () => {
    const txt = fs.readFileSync(path.join(LEX, '道渊词库_纯词条_UTF8.txt'), 'utf8');
    const { entries } = parseLexicon(txt, 'x.txt');
    const correct = createCorrector(() => entries).correct;
    const long = '苏千眉说：'.concat('我们沿着南离火州一路向北，路上遇到了很多人，'.repeat(12));
    const t0 = performance.now();
    const r = correct(long);
    const ms = performance.now() - t0;
    assert.ok(r.changed);
    assert.ok(ms < 800, `耗时 ${ms.toFixed(0)}ms`);
});

test('热词与导出', () => {
    const entries = [makeEntry({ term: '苏千媚', type: '人名' }), makeEntry({ term: '路明非', type: '人名' }), makeEntry({ term: '南离火洲', type: '地名' })];
    const hw = buildHotwords(entries);
    assert.ok(hw.includes('南离火洲'));
    const csv = exportCsv(entries);
    assert.ok(csv.startsWith('词条,分类'));
    assert.ok(csv.includes('南离火洲'));
});

