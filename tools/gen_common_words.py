# 生成"常见两字词"表，用于两字模糊纠错的保护（避免 音乐→银月 这类误伤）。
# 数据源：jieba 的 dict.txt（词 频次 词性）。
import os
import re
import jieba

DICT = os.path.join(os.path.dirname(jieba.__file__), 'dict.txt')
OUT = r'D:\dsh\酒馆\st-voice-lexicon\src\common-words.js'

words = []
with open(DICT, encoding='utf-8') as f:
    for line in f:
        parts = line.split()
        if len(parts) < 2:
            continue
        word, freq = parts[0], int(parts[1])
        if len(word) != 2:
            continue
        if not re.fullmatch(r'[\u3400-\u9fff]{2}', word):
            continue
        if freq < 300:
            continue
        words.append((word, freq))

# 频次高的优先，去重
words.sort(key=lambda x: -x[1])
seen = set()
ordered = []
for w, _ in words:
    if w in seen:
        continue
    seen.add(w)
    ordered.append(w)

payload = '"' + ' '.join(ordered) + '"'
js = (
    "// 自动生成，勿手改。来源：jieba dict.txt 中词频 >= 300 的两字词（%d 个）。\n"
    "// 用途：两字模糊纠错的保护名单——窗口里是这些常见词时不做同音替换，避免误伤。\n"
    "export const COMMON_WORDS = new Set(%s.split(' '));\n"
) % (len(ordered), payload)

with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
    f.write(js)

print('words', len(ordered), 'bytes', len(js.encode('utf-8')))
print('sample', ordered[:20])
