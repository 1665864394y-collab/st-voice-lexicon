# 从 pypinyin 生成紧凑的"拼音 → 汉字串"表，供扩展在浏览器里做同音匹配。
# 输出：st-voice-lexicon/src/pinyin-data.js
import json
from collections import defaultdict

import pypinyin
from pypinyin import Style, pinyin
from pypinyin.constants import PINYIN_DICT

groups = defaultdict(list)
for code in PINYIN_DICT.keys():
    ch = chr(code)
    if not ch.strip():
        continue
    try:
        readings = pinyin(ch, style=Style.NORMAL, heteronym=False, errors='ignore')
    except Exception:
        continue
    if not readings or not readings[0]:
        continue
    syl = readings[0][0].lower().replace('ü', 'v')
    if not syl.isalpha():
        continue
    groups[syl].append(ch)

out = {syl: ''.join(sorted(set(chars))) for syl, chars in sorted(groups.items())}
payload = json.dumps(out, ensure_ascii=False, separators=(',', ':'))
js = (
    "// 自动生成，勿手改。来源：pypinyin %s（NORMAL 读音，无声调）。\n"
    "// 结构：{ 音节: '同音节汉字串' }，加载时反转为 字 → 音节。\n"
    "export const PINYIN_GROUPS = %s;\n"
    "export const PINYIN_META = { syllables: %d, chars: %d, source: 'pypinyin' };\n"
) % (pypinyin.__version__, payload, len(out), sum(len(v) for v in out.values()))

path = r'D:\dsh\酒馆\st-voice-lexicon\src\pinyin-data.js'
with open(path, 'w', encoding='utf-8', newline='\n') as f:
    f.write(js)

print('syllables', len(out), 'chars', sum(len(v) for v in out.values()))
print('bytes', len(js.encode('utf-8')))
for ch in '绿女路陆明非苏千媚血神绯月':
    hit = [s for s, cs in out.items() if ch in cs]
    print(ch, hit)
