// 主面板：词库管理 / 从角色卡生成 / 识别设置 / 诊断。
import { h, toast, downloadText, pickFile, copyText, formatTime, escapeHtml } from './dom.js';
import { parseLexicon, exportSetJson, exportTxt, exportCsv, effectiveEntries, createSet, lexiconStats, buildHotwords } from '../lexicon.js';
import { collectSources, quickExtract, aiEnrich, characterName, inferType } from '../card.js';
import { runExtraction, testExtractModel, abortExtraction, makeCaller, listModels } from '../extract.js';
import { stopModelCall } from '../ai.js';
import { syllablesOf } from '../pinyin.js';
import { browserSupport } from '../asr/browser.js';
import { normalizeEndpoint } from '../asr/whisper.js';
import { EXT_VERSION } from '../settings.js';

const TABS = [
    ['lexicon', '词库'],
    ['generate', '从角色卡生成'],
    ['recognize', '识别'],
    ['diagnose', '诊断'],
];

export class Panel {
    constructor(controller) {
        this.c = controller;
        this.root = null;
        this.tab = 'lexicon';
        this.search = '';
        this.limit = 300;
        this.draft = null;
        this.pendingImport = null;
        this.generated = null;
        this.generating = false;
        this.cancelled = false;
        this.cancelText = '';
        this.progress = '';
        this.aiState = 'idle';
        this.importText = '';
        this.testingExtract = false;
        this.extractTest = '';
        this.sources = null;
        this.sourcesKey = '';
        this.sourcesLoading = false;
        this.sourcesError = '';
        this.sourceQuery = '';
        this.sourceLimit = 150;
        this.modelList = null;
        this.modelListError = '';
        this.fetchingModels = false;
    }

    get settings() {
        return this.c.settings;
    }

    open(tab) {
        if (tab) this.tab = tab;
        if (!this.root) this.mount();
        this.c.hud?.setVisible(false);
        this.root.classList.add('vl-show');
        this.render();
        if (this.tab === 'generate') this.scanSources();
    }

    close() {
        this.root?.classList.remove('vl-show');
        if (this.c.settings?.trigger?.floating !== false) this.c.hud?.setVisible(true);
    }

    mount() {
        this.root = h('div', { class: 'vl-backdrop', onclick: ev => { if (ev.target === this.root) this.close(); } });
        document.body.append(this.root);
        this.onKey = ev => { if (ev.key === 'Escape' && this.root.classList.contains('vl-show')) this.close(); };
        document.addEventListener('keydown', this.onKey);
    }

    render() {
        if (!this.root) return;
        const s = this.settings;
        const stats = lexiconStats(s.sets);
        this.root.innerHTML = '';

        const shell = h('div', { class: 'vl-panel', role: 'dialog', 'aria-modal': 'true' },
            h('div', { class: 'vl-panel-head' },
                h('div', { class: 'vl-brand' },
                    h('span', { class: 'vl-logo', html: '🎙' }),
                    h('div', {},
                        h('div', { class: 'vl-title' }, '语音输入 · 词库'),
                        h('div', { class: 'vl-sub' }, `v${EXT_VERSION} · ${stats.effective} 条生效词条 · ${this.c.engineName()}`),
                    ),
                ),
                h('div', { class: 'vl-head-actions' },
                    h('span', { class: `vl-dot ${this.c.state === 'idle' ? '' : 'vl-dot-live'}` }),
                    h('button', { class: 'vl-icon', title: '关闭', onclick: () => this.close() }, '✕'),
                ),
            ),
            h('div', { class: 'vl-tabs' }, ...TABS.map(([id, label]) =>
                h('button', {
                    class: `vl-tab ${this.tab === id ? 'vl-active' : ''}`,
                    onclick: () => {
                        this.tab = id;
                        this.render();
                        if (id === 'generate') this.scanSources();
                    },
                }, label))),
            h('div', { class: 'vl-body' }),
            h('div', { class: 'vl-panel-foot' },
                h('span', {}, this.c.statusText()),
                h('span', { class: 'vl-foot-right' },
                    h('button', { class: 'vl-link', onclick: () => this.close() }, '关闭'),
                ),
            ),
        );
        this.root.append(shell);
        const body = shell.querySelector('.vl-body');

        if (this.tab === 'lexicon') this.renderLexicon(body);
        else if (this.tab === 'generate') this.renderGenerate(body);
        else if (this.tab === 'recognize') this.renderRecognize(body);
        else this.renderDiagnose(body);
    }

    /* ------------------------------ 词库 ------------------------------ */

    renderLexicon(body) {
        const s = this.settings;
        const stats = lexiconStats(s.sets);
        const activeSet = s.sets.find(x => x.id === s.activeSetId) || s.sets[0] || null;

        const toolbar = h('div', { class: 'vl-toolbar' },
            h('input', {
                class: 'vl-input vl-grow', placeholder: '搜索词条 / 别名…', value: this.search,
                oninput: ev => { this.search = ev.target.value; this.limit = 300; this.refreshTable(); },
            }),
            h('button', { class: 'vl-btn vl-primary', onclick: () => this.startDraft(activeSet) }, '＋ 新增词条'),
            h('button', { class: 'vl-btn', onclick: () => this.importFile() }, '导入文件'),
            h('button', { class: 'vl-btn', onclick: () => this.correctInput(), title: '把输入框里已有的文字用词库纠错（适合用系统语音输入法口述后）' }, '纠错输入框'),
            h('button', { class: 'vl-btn', onclick: () => this.togglePaste() }, '粘贴导入'),
            h('button', { class: 'vl-btn', onclick: () => this.exportMenu() }, '导出'),
        );
        body.append(toolbar);

        if (this.pasteOpen) {
            body.append(h('div', { class: 'vl-card vl-paste' },
                h('div', { class: 'vl-card-title' }, '粘贴词表：一行一个词；也支持「词条|别名|分类|拼音」或 CSV'),
                h('textarea', {
                    class: 'vl-textarea', rows: 6, placeholder: '苏千媚\n南离火洲\n血神·绯月|绯月|人名\n…',
                    oninput: ev => { this.importText = ev.target.value; },
                }, this.importText),
                h('div', { class: 'vl-row' },
                    h('button', { class: 'vl-btn vl-primary', onclick: () => this.importPasted() }, '解析并导入'),
                    h('button', { class: 'vl-btn', onclick: () => { this.pasteOpen = false; this.render(); } }, '取消'),
                ),
            ));
        }

        if (this.pendingImport) {
            const p = this.pendingImport;
            body.append(h('div', { class: 'vl-card vl-import' },
                h('div', { class: 'vl-card-title' }, `识别到 ${p.entries.length} 条词条（${p.format} / ${p.encoding}）`),
                p.warnings?.length ? h('div', { class: 'vl-warn' }, p.warnings.slice(0, 4).join('；')) : null,
                h('div', { class: 'vl-row' },
                    h('input', {
                        class: 'vl-input vl-grow', value: p.setName,
                        oninput: ev => { p.setName = ev.target.value; },
                    }),
                    h('button', { class: 'vl-btn', onclick: () => { this.pendingImport = null; this.render(); } }, '取消'),
                    h('button', {
                        class: 'vl-btn vl-primary',
                        onclick: () => {
                            const set = createSet({ name: p.setName || '导入词库', source: 'import', entries: p.entries });
                            this.settings.sets.push(set);
                            this.settings.activeSetId = set.id;
                            this.pendingImport = null;
                            this.c.afterLexiconChange();
                            toast(`已导入 ${set.entries.length} 条`, 'success');
                            this.render();
                        },
                    }, '确认导入'),
                ),
            ));
        }

        // 词库集合
        const setList = s.sets.length
            ? h('div', { class: 'vl-sets' }, ...s.sets.map(set =>
                h('div', { class: `vl-set ${set.enabled ? 'vl-on' : ''}` },
                    h('label', { class: 'vl-set-check' },
                        h('input', {
                            type: 'checkbox', checked: set.enabled,
                            onchange: ev => { set.enabled = ev.target.checked; set.updatedAt = Date.now(); this.c.afterLexiconChange(); this.render(); },
                        }),
                    ),
                    h('div', { class: 'vl-set-main', onclick: () => { s.activeSetId = set.id; this.render(); } },
                        h('div', { class: 'vl-set-name' }, set.name, set.charKey ? h('span', { class: 'vl-tag' }, '角色') : null),
                        h('div', { class: 'vl-set-meta' }, `${set.entries.length} 条 · ${sourceLabel(set.source)}${s.activeSetId === set.id ? ' · 当前' : ''}`),
                    ),
                    h('button', { class: 'vl-icon', title: '重命名', onclick: () => this.renameSet(set) }, '✎'),
                    h('button', { class: 'vl-icon vl-danger', title: '删除', onclick: () => this.deleteSet(set) }, '🗑'),
                )))
            : h('div', { class: 'vl-empty' }, '还没有词库。可以「导入文件」，或到「从角色卡生成」用角色卡自动生成。');

        body.append(h('div', { class: 'vl-section-title' }, h('span', {}, '词库集合'), h('span', { class: 'vl-muted' }, `${stats.enabledSets}/${stats.sets} 启用`)), setList);

        // 词条表
        body.append(h('div', { class: 'vl-section-title' },
            h('span', {}, activeSet ? `词条 · ${activeSet.name}` : '词条'),
            h('span', { class: 'vl-muted vl-entry-count' }, ''),
        ));

        if (this.draft) {
            const d = this.draft;
            body.append(h('div', { class: 'vl-card vl-editor' },
                h('div', { class: 'vl-grid2' },
                    field('词条', h('input', { class: 'vl-input', value: d.term, placeholder: '苏千媚', oninput: ev => { d.term = ev.target.value; } })),
                    field('分类', h('input', { class: 'vl-input', value: d.type, placeholder: '人名 / 地名 / …', oninput: ev => { d.type = ev.target.value; } })),
                    field('别名（逗号分隔）', h('input', { class: 'vl-input', value: d.aliases, placeholder: '苏千眉、苏迁媚', oninput: ev => { d.aliases = ev.target.value; } })),
                    field('拼音（可选）', h('input', { class: 'vl-input', value: d.pinyin, placeholder: 'su qian mei', oninput: ev => { d.pinyin = ev.target.value; } })),
                ),
                h('div', { class: 'vl-row' },
                    h('button', { class: 'vl-btn vl-primary', onclick: () => this.saveDraft() }, d.editKey ? '保存修改' : '添加词条'),
                    h('button', { class: 'vl-btn', onclick: () => { this.draft = null; this.render(); } }, '取消'),
                ),
            ));
        }

        this.tableHost = h('div', { class: 'vl-table-host' });
        body.append(this.tableHost);
        this.fillTable(activeSet);
    }

    fillTable(activeSet) {
        const host = this.tableHost;
        if (!host) return;
        host.innerHTML = '';
        const entries = this.filteredEntries(activeSet);
        const shown = entries.slice(0, this.limit);
        const count = this.root?.querySelector('.vl-entry-count');
        if (count) count.textContent = `${entries.length} 条${entries.length > shown.length ? `（显示前 ${shown.length}）` : ''}`;

        if (!shown.length) {
            host.append(h('div', { class: 'vl-empty' }, entries.length ? '没有匹配的词条' : '这个词库还是空的'));
            return;
        }
        host.append(h('div', { class: 'vl-table' },
            h('div', { class: 'vl-tr vl-th' },
                h('span', {}, '词条'), h('span', {}, '分类'), h('span', {}, '别名'), h('span', {}, '拼音'), h('span', {}, ''),
            ),
            ...shown.map(e => h('div', { class: 'vl-tr' },
                h('span', { class: 'vl-term' }, e.term),
                h('span', { class: 'vl-muted' }, e.type || '—'),
                h('span', { class: 'vl-aliases', title: (e.aliases || []).join('、') }, (e.aliases || []).slice(0, 3).join('、') || '—'),
                h('span', { class: 'vl-muted vl-mono' }, e.pinyin || '—'),
                h('span', { class: 'vl-td-actions' },
                    h('button', { class: 'vl-icon', title: '编辑', onclick: () => this.startDraft(activeSet, e) }, '✎'),
                    h('button', { class: 'vl-icon vl-danger', title: '删除', onclick: () => this.deleteEntry(activeSet, e) }, '✕'),
                ),
            )),
        ));
        if (entries.length > shown.length) {
            host.append(h('div', { class: 'vl-row vl-center' },
                h('button', { class: 'vl-btn', onclick: () => { this.limit += 400; this.fillTable(activeSet); } }, `显示更多（还有 ${entries.length - shown.length} 条）`)));
        }
    }

    refreshTable() {
        const set = this.settings.sets.find(x => x.id === this.settings.activeSetId) || this.settings.sets[0] || null;
        this.fillTable(set);
    }

    filteredEntries(set) {
        if (!set) return [];
        const q = this.search.trim().toLowerCase();
        if (!q) return set.entries;
        return set.entries.filter(e =>
            e.term.toLowerCase().includes(q) ||
            (e.aliases || []).some(a => a.toLowerCase().includes(q)) ||
            (e.type || '').toLowerCase().includes(q));
    }

    startDraft(set, entry = null) {
        if (!set) { toast('先建一个词库，或导入文件', 'warning'); return; }
        this.settings.activeSetId = set.id;
        this.draft = entry
            ? { editKey: entry.term, term: entry.term, type: entry.type || '', aliases: (entry.aliases || []).join('、'), pinyin: entry.pinyin || '' }
            : { editKey: null, term: '', type: '', aliases: '', pinyin: '' };
        this.render();
        setTimeout(() => this.root?.querySelector('.vl-editor input')?.focus(), 30);
    }

    saveDraft() {
        const d = this.draft;
        if (!d) return;
        const set = this.settings.sets.find(x => x.id === this.settings.activeSetId) || this.settings.sets[0];
        if (!set) return;
        const term = d.term.trim();
        if (!term) { toast('词条不能为空', 'warning'); return; }
        const aliases = d.aliases.split(/[,，、;；\s]+/).map(x => x.trim()).filter(Boolean);
        const entry = { term, type: d.type.trim(), aliases, pinyin: d.pinyin.trim(), note: '', source: 'manual' };
        if (d.editKey) {
            const idx = set.entries.findIndex(e => e.term === d.editKey);
            if (idx >= 0) set.entries[idx] = { ...set.entries[idx], ...entry };
            else set.entries.push(entry);
        } else {
            if (set.entries.some(e => e.term === term)) { toast('词条已存在', 'warning'); return; }
            set.entries.push(entry);
        }
        set.updatedAt = Date.now();
        this.draft = null;
        this.c.afterLexiconChange();
        this.render();
    }

    deleteEntry(set, entry) {
        if (!set) return;
        set.entries = set.entries.filter(e => e !== entry);
        set.updatedAt = Date.now();
        this.c.afterLexiconChange();
        this.render();
    }

    async deleteSet(set) {
        const ok = await this.confirm(`删除词库「${set.name}」（${set.entries.length} 条）？`);
        if (!ok) return;
        this.settings.sets = this.settings.sets.filter(x => x.id !== set.id);
        if (this.settings.activeSetId === set.id) this.settings.activeSetId = this.settings.sets[0]?.id || null;
        this.c.afterLexiconChange();
        this.render();
    }

    async renameSet(set) {
        const name = await this.prompt('词库名称', set.name);
        if (name === null) return;
        set.name = name.trim().slice(0, 60) || set.name;
        set.updatedAt = Date.now();
        this.c.save();
        this.render();
    }

    togglePaste() {
        this.pasteOpen = !this.pasteOpen;
        this.render();
    }

    async importFile() {
        const file = await pickFile('.txt,.csv,.json,.md');
        if (!file) return;
        try {
            const buf = await file.arrayBuffer();
            const parsed = parseLexicon(buf, file.name);
            if (!parsed.entries.length) { toast('没解析出词条，看看格式', 'warning'); return; }
            const filled = decorateEntries(parsed.entries);
            this.pendingImport = {
                ...parsed,
                setName: file.name.replace(/\.[^.]+$/, '').slice(0, 40),
                filled,
            };
            this.render();
        } catch (err) {
            toast('导入失败：' + err.message, 'error');
        }
    }

    importPasted() {
        const text = String(this.importText || '').trim();
        if (!text) { toast('先粘点内容', 'warning'); return; }
        const parsed = parseLexicon(text, 'pasted.txt');
        if (!parsed.entries.length) { toast('没解析出词条', 'warning'); return; }
        const filled = decorateEntries(parsed.entries);
        const set = createSet({ name: `粘贴导入 ${new Date().toLocaleDateString('zh-CN')}`, source: 'import', entries: parsed.entries });
        this.settings.sets.push(set);
        this.settings.activeSetId = set.id;
        this.pasteOpen = false;
        this.importText = '';
        this.c.afterLexiconChange();
        toast(`已导入 ${set.entries.length} 条${filled ? `，自动补全 ${filled} 条拼音/分类` : ''}`, 'success');
        this.render();
    }

    exportMenu() {
        const entries = effectiveEntries(this.settings.sets);
        if (!entries.length) { toast('没有可导出的词条', 'warning'); return; }
        const set = this.settings.sets.find(x => x.id === this.settings.activeSetId);
        const stamp = new Date().toISOString().slice(0, 10);
        this.menu([
            ['导出全部（TXT）', () => downloadText(`词库-${stamp}.txt`, exportTxt(entries))],
            ['导出全部（CSV）', () => downloadText(`词库-${stamp}.csv`, exportCsv(entries), 'text/csv;charset=utf-8')],
            set ? [`导出当前词库「${set.name}」（JSON）`, () => downloadText(`${set.name}-${stamp}.json`, exportSetJson(set), 'application/json')] : null,
        ].filter(Boolean));
    }

    /* ------------------------------ 生成 ------------------------------ */

    renderGenerate(body) {
        const opts = this.c.genOptions;
        const ctx = this.c.ctx;
        const chars = (ctx?.characters?.length ? ctx.characters : null)
            || (typeof ctx?.getCharacters === 'function' ? ctx.getCharacters() : [])
            || [];
        const currentId = ctx?.characterId;
        const chosen = opts.characterId ?? null;
        const name = characterName(ctx, chosen);
        const ex = this.settings.extract;
        const cacheCount = Object.keys(this.settings.extract.cache?.[this.c.charKey(chosen) || 'default'] || {}).length;

        body.append(h('div', { class: 'vl-card' },
            h('div', { class: 'vl-card-title' }, '素材来源',
                h('span', { class: 'vl-muted vl-src-summary' }, this.sourceSummary())),
            h('div', { class: 'vl-row' },
                h('span', { class: 'vl-field-label' }, '角色卡'),
                h('select', {
                    class: 'vl-input vl-grow',
                    onchange: ev => {
                        const picked = ev.target.value === '' ? null : Number(ev.target.value);
                        opts.characterId = picked;
                        this.settings.extract.lastCharacterId = picked;
                        this.c.save();
                        this.sourceQuery = '';
                        this.scanSources(true);
                    },
                },
                    h('option', { value: '' }, '（不绑定角色卡，只读当前聊天）'),
                    ...chars.map((ch, i) => h('option', {
                        value: i,
                        selected: String(chosen) === String(i),
                    }, `${ch.name || ch?.data?.name || '未命名'}${String(i) === String(currentId) ? ' · 当前聊天' : ''}`)),
                ),
            ),
            h('div', { class: 'vl-hint' }, name ? `当前读取：${name}（内嵌世界书取卡 PNG 里的原始条目，记忆表格/运行时注入默认排除）` : '没有选中角色卡；可以选一张卡，直接读它内嵌世界书的条目（不需要先进聊天）。'),
            h('div', { class: 'vl-checks' },
                check('角色卡', opts.card, v => { opts.card = v; this.scanSources(true); }),
                check('内嵌世界书', opts.book, v => { opts.book = v; this.scanSources(true); }),
                check('绑定的世界书', opts.world, v => { opts.world = v; this.scanSources(true); }),
                check('最近对话', opts.chat, v => { opts.chat = v; this.scanSources(true); }),
                check('排除记忆表格 / 运行时条目', opts.excludeRuntime !== false, v => { opts.excludeRuntime = v; this.scanSources(true); }),
                h('label', { class: 'vl-inline' }, '对话条数',
                    h('input', { class: 'vl-input vl-num', type: 'number', min: 1, max: 40, value: opts.chatLimit, onchange: ev => { opts.chatLimit = Number(ev.target.value) || 8; this.scanSources(true); } })),
            ),
            h('div', { class: 'vl-row' },
                h('button', { class: 'vl-btn', disabled: this.sourcesLoading, onclick: () => this.scanSources(true) }, this.sourcesLoading ? '扫描中…' : '重新扫描'),
                h('button', { class: 'vl-link', onclick: () => { (this.sources || []).forEach(s => { s.checked = true; }); this.refreshSourceList(); } }, '全选'),
                h('button', { class: 'vl-link', onclick: () => { (this.sources || []).forEach(s => { s.checked = false; }); this.refreshSourceList(); } }, '全不选'),
                h('button', { class: 'vl-link', onclick: () => { (this.sources || []).forEach(s => { s.checked = s.kind === 'book' || s.kind === 'world'; }); this.refreshSourceList(); } }, '只选世界书'),
                h('button', { class: 'vl-link', onclick: () => { (this.sources || []).forEach(s => { s.checked = s.kind === 'card'; }); this.refreshSourceList(); } }, '只选角色卡'),
            ),
            this.sourcesError ? h('div', { class: 'vl-warn' }, this.sourcesError) : null,
            h('input', {
                class: 'vl-input vl-src-search',
                placeholder: '筛选素材（标题 / 内容关键字）',
                value: this.sourceQuery,
                oninput: ev => { this.sourceQuery = ev.target.value; this.sourceLimit = 150; this.refreshSourceList(); },
            }),
            h('div', { class: 'vl-src-list' }, this.buildSourceRows()),
            h('div', { class: 'vl-row' },
                h('button', { class: 'vl-btn', disabled: this.generating, onclick: () => this.runExtract('quick') }, '本地快速提取（0 token）'),
                h('button', { class: 'vl-btn vl-primary', disabled: this.generating, onclick: () => this.runExtract('ai') }, 'AI 提取（代码 + 模型）'),
                this.generating ? h('button', {
                    class: 'vl-btn vl-cancel-btn',
                    onclick: () => this.cancelExtraction(),
                }, this.cancelText || '取消') : null,
            ),
            h('div', { class: 'vl-hint' }, '代码先抽关键词/书名号/条目标题（免费），模型只负责补"代码漏掉的新词"：按世界书条目切段、只输出「词|分类」、逐字校验原文、结果按段缓存。重跑同一张卡几乎不花钱。'),
        ));

        // 提取模型（独立接口）
        body.append(h('div', { class: 'vl-card' },
            h('div', { class: 'vl-card-title' }, '提取模型'),
            h('div', { class: 'vl-radios' },
                radio('酒馆当前模型（不用额外配置）', ex.provider !== 'custom', () => { ex.provider = 'st'; this.c.save(); this.render(); }),
                radio('独立接口（OpenAI 兼容，推荐用小模型）', ex.provider === 'custom', () => { ex.provider = 'custom'; this.c.save(); this.render(); }),
            ),
            ex.provider === 'custom' ? h('div', {},
                h('div', { class: 'vl-grid2' },
                    field('接口地址', h('input', { class: 'vl-input', value: ex.baseUrl, placeholder: 'https://api.deepseek.com/v1', onchange: ev => { ex.baseUrl = ev.target.value.trim(); this.c.save(); } })),
                    field('模型名', h('div', { class: 'vl-row' },
                        h('input', { class: 'vl-input vl-grow', value: ex.model, placeholder: 'deepseek-chat', onchange: ev => { ex.model = ev.target.value.trim(); this.c.save(); } }),
                        h('button', {
                            class: 'vl-btn',
                            disabled: this.fetchingModels || !ex.baseUrl,
                            title: ex.baseUrl ? '从接口拉取模型列表' : '先填接口地址',
                            onclick: () => this.fetchModels(),
                        }, this.fetchingModels ? '拉取中…' : '拉取模型'),
                    )),
                    field('API Key', h('input', { class: 'vl-input', type: 'password', value: ex.apiKey, placeholder: 'sk-…', onchange: ev => { ex.apiKey = ev.target.value.trim(); this.c.save(); } })),
                    field('温度', h('input', { class: 'vl-input vl-num', type: 'number', min: 0, max: 1, step: 0.1, value: ex.temperature, onchange: ev => { ex.temperature = Number(ev.target.value) || 0; this.c.save(); } })),
                ),
                h('div', { class: 'vl-row' },
                    h('button', { class: 'vl-btn', disabled: this.testingExtract, onclick: () => this.testExtract() }, this.testingExtract ? '测试中…' : '测试连接'),
                    this.extractTest ? h('span', { class: /失败/.test(this.extractTest) ? 'vl-warn' : 'vl-ok' }, this.extractTest) : null,
                ),
                this.modelListError ? h('div', { class: 'vl-warn' }, this.modelListError) : null,
                this.modelList?.length ? h('div', { class: 'vl-row' },
                    h('span', { class: 'vl-muted' }, `接口模型（${this.modelList.length}）`),
                    h('select', {
                        class: 'vl-input vl-grow',
                        onchange: ev => {
                            if (!ev.target.value) return;
                            ex.model = ev.target.value;
                            this.c.save();
                            this.render();
                        },
                    },
                        h('option', { value: '' }, '选择一个模型…'),
                        ...this.modelList.slice(0, 300).map(m => h('option', { value: m, selected: m === ex.model }, m)),
                    ),
                ) : null,
                h('div', { class: 'vl-hint' }, '任何 OpenAI 兼容的 /chat/completions 都行（DeepSeek、通义、硅基流动、本地 llama.cpp…）。建议用便宜快速的小模型：这个任务只输出「词|分类」，不需要强模型。'),
            ) : h('div', { class: 'vl-hint' }, '用酒馆当前聊天模型；如果它很慢/很贵，建议切到独立接口。'),
            h('div', { class: 'vl-row' },
                h('label', { class: 'vl-inline' }, '并发',
                    h('select', { class: 'vl-input vl-num', onchange: ev => { ex.concurrency = Number(ev.target.value) || 2; this.c.save(); } },
                        ...[1, 2, 3].map(n => h('option', { value: n, selected: ex.concurrency === n }, String(n))))),
                h('label', { class: 'vl-inline' }, '每段字数',
                    h('input', { class: 'vl-input vl-num', type: 'number', min: 800, max: 6000, step: 200, value: ex.chunkChars, onchange: ev => { ex.chunkChars = Number(ev.target.value) || 2200; this.c.save(); } })),
                h('label', { class: 'vl-inline' }, '最多段数',
                    h('input', { class: 'vl-input vl-num', type: 'number', min: 1, max: 120, value: ex.maxChunks, onchange: ev => { ex.maxChunks = Number(ev.target.value) || 30; this.c.save(); } })),
                check('跳过无关键词的长条目', ex.skipLongLore, v => { ex.skipLongLore = v; this.c.save(); }),
            ),
            h('div', { class: 'vl-row' },
                h('span', { class: 'vl-muted' }, `当前角色缓存：${cacheCount} 段`),
                h('button', { class: 'vl-link', onclick: () => { this.settings.extract.cache[this.c.charKey(this.c.genOptions.characterId) || 'default'] = {}; this.c.save(); this.render(); } }, '清除缓存'),
            ),
        ));

        if (this.generating) {
            body.append(h('div', { class: 'vl-card vl-progress' },
                h('span', { class: 'vl-spinner' }),
                h('span', { class: 'vl-progress-text' }, this.progress || '准备中…'),
            ));
        }

        if (this.generated) {
            const g = this.generated;
            const selected = g.items.filter(x => x.checked);
            const stats = g.stats;
            body.append(h('div', { class: 'vl-card' },
                h('div', { class: 'vl-card-title' }, `提取结果：${g.items.length} 条`,
                    h('button', { class: 'vl-link', onclick: () => { g.items.forEach(x => { x.checked = true; }); this.render(); } }, '全选'),
                    h('button', { class: 'vl-link', onclick: () => { g.items.forEach(x => { x.checked = false; }); this.render(); } }, '全不选'),
                ),
                stats ? h('div', {},
                    h('div', { class: 'vl-hint' }, `单元 ${stats.units} · 预算内 ${stats.planned ?? stats.units} · ${stats.chunks} 段 · 调用 ${stats.calls} 次 · 缓存 ${stats.cached} · 丢弃 ${stats.rejected} 条 · 跳过 ${stats.skipped}${stats.ms ? ` · ${(stats.ms / 1000).toFixed(1)}s` : ''}`),
                    stats.dropped > 0 ? h('div', { class: 'vl-warn' }, `有 ${stats.dropped} 个单元超出预算没扫到；调大「最多段数 / 每段字数」可以覆盖更多。`) : null,
                ) : null,
                g.errors?.length ? h('div', { class: 'vl-warn' }, g.errors.slice(0, 4).join('；')) : null,
                h('div', { class: 'vl-gen-list' }, ...g.items.slice(0, 400).map((item, i) =>
                    h('label', { class: 'vl-gen-item' },
                        h('input', { type: 'checkbox', checked: item.checked, onchange: ev => { item.checked = ev.target.checked; this.updateSelectedCount(); } }),
                        h('span', { class: 'vl-term' }, item.term),
                        h('span', { class: 'vl-tag' }, item.type || '未分类'),
                        item.aliases?.length ? h('span', { class: 'vl-aliases' }, item.aliases.slice(0, 3).join('、')) : null,
                    ))),
                h('div', { class: 'vl-row' },
                    h('span', { class: 'vl-muted vl-gen-count' }, `已选 ${selected.length} 条`),
                    h('button', { class: 'vl-btn', disabled: !selected.length, onclick: () => this.commitGenerated(false) }, '合并到当前词库'),
                    h('button', { class: 'vl-btn vl-primary', disabled: !selected.length, onclick: () => this.commitGenerated(true) }, '存为新词库'),
                    h('button', { class: 'vl-btn', onclick: () => { this.generated = null; this.render(); } }, '丢弃'),
                ),
            ));
        }

        // 给已有词库补别名
        const sets = this.settings.sets;
        body.append(h('div', { class: 'vl-card' },
            h('div', { class: 'vl-card-title' }, '给已有词库补同音别名（AI）'),
            h('div', { class: 'vl-hint' }, '导入的词库往往只有词条、没有错写别名。补一遍之后，本地纠错的命中率会高很多。'),
            h('div', { class: 'vl-row' },
                h('select', {
                    class: 'vl-input vl-grow', onchange: ev => { this.enrichTarget = ev.target.value; },
                }, ...sets.map(x => h('option', { value: x.id, selected: x.id === (this.enrichTarget || this.settings.activeSetId) }, `${x.name}（${x.entries.length} 条）`))),
                h('button', { class: 'vl-btn', disabled: this.generating || !sets.length, onclick: () => this.runEnrich() }, '补别名'),
            ),
        ));
    }

    sourceSummary() {
        const all = this.sources || [];
        if (this.sourcesLoading) return '扫描中…';
        if (!this.sources) return '未扫描';
        if (!all.length) return '0 条';
        const sel = all.filter(s => s.checked);
        const chars = sel.reduce((n, s) => n + s.text.length, 0);
        const size = chars >= 10000 ? `${(chars / 10000).toFixed(1)} 万字` : `${chars} 字`;
        return `共 ${all.length} 条 · 已选 ${sel.length} · ${size}`;
    }

    filteredSources() {
        const q = this.sourceQuery.trim();
        const all = this.sources || [];
        if (!q) return all;
        return all.filter(s => s.title.includes(q) || s.text.includes(q));
    }

    buildSourceRows() {
        if (this.sourcesLoading) return [h('div', { class: 'vl-empty' }, '正在扫描素材…')];
        if (!this.sources) return [h('div', { class: 'vl-empty' }, '还没扫描；点「重新扫描」')];
        if (!this.sources.length) {
            const c = this.c.ctx;
            const noChar = c?.characterId === undefined || c?.characterId === null || c?.characterId === '';
            return [h('div', { class: 'vl-empty' }, noChar
                ? '当前不在角色聊天里；在上面选一张角色卡，就能直接读它内嵌的世界书条目'
                : '没有读到素材：确认勾选了角色卡 / 内嵌世界书，且这个角色卡确实带世界书')];
        }
        const list = this.filteredSources();
        if (!list.length) return [h('div', { class: 'vl-empty' }, '没有匹配的素材')];
        const shown = list.slice(0, this.sourceLimit);
        const rows = shown.map(s => h('label', { class: 'vl-src' },
            h('input', {
                type: 'checkbox',
                checked: s.checked,
                onchange: ev => { s.checked = ev.target.checked; this.updateSourceSummary(); },
            }),
            h('span', { class: `vl-src-kind vl-kind-${s.kind}` }, KIND_LABEL[s.kind] || '素材'),
            h('span', { class: 'vl-src-title', title: s.title }, s.title),
            h('span', { class: 'vl-src-meta' }, `${s.text.length} 字`),
            h('span', { class: 'vl-src-excerpt', title: s.text.replace(/\s+/g, ' ').slice(0, 220) }, s.text.replace(/\s+/g, ' ').slice(0, 46)),
        ));
        if (list.length > shown.length) {
            rows.push(h('div', { class: 'vl-row vl-center' },
                h('button', { class: 'vl-btn', onclick: () => { this.sourceLimit += 300; this.refreshSourceList(); } },
                    `显示更多（还有 ${list.length - shown.length} 条）`)));
        }
        return rows;
    }

    refreshSourceList() {
        const host = this.root?.querySelector('.vl-src-list');
        if (host) {
            host.innerHTML = '';
            host.append(...this.buildSourceRows());
        }
        this.updateSourceSummary();
    }

    updateSourceSummary() {
        const node = this.root?.querySelector('.vl-src-summary');
        if (node) node.textContent = this.sourceSummary();
    }

    async scanSources(force = false) {
        if (this.sourcesLoading) return;
        const ctx = this.c.ctx;
        const currentId = ctx?.characterId;
        // 不在角色聊天里时，自动恢复上次选的角色卡，避免一进来就是 0 条
        if ((this.c.genOptions.characterId === null || this.c.genOptions.characterId === undefined)
            && (currentId === null || currentId === undefined || currentId === '')
            && this.settings.extract.lastCharacterId !== null
            && this.settings.extract.lastCharacterId !== undefined) {
            this.c.genOptions.characterId = this.settings.extract.lastCharacterId;
        }
        const key = JSON.stringify(this.c.genOptions) + '|' + this.c.charKey(this.c.genOptions.characterId);
        if (!force && this.sources && this.sourcesKey === key) return;
        this.sourcesLoading = true;
        this.sourcesError = '';
        this.render();
        try {
            const list = await collectSources(this.c.ctx, this.c.genOptions);
            const prev = new Map((this.sources || []).map(s => [s.title, s.checked]));
            this.sources = list.map(s => ({
                title: s.title,
                text: s.text,
                kind: s.kind || 'book',
                checked: prev.has(s.title) ? prev.get(s.title) : true,
            }));
            this.sourcesKey = key;
        } catch (err) {
            this.sourcesError = err.message || String(err);
            this.sources = [];
        } finally {
            this.sourcesLoading = false;
            this.render();
        }
    }

    async fetchModels() {
        if (this.fetchingModels) return;
        const ex = this.settings.extract;
        if (!ex.baseUrl) { toast('先填接口地址', 'warning'); return; }
        this.fetchingModels = true;
        this.modelListError = '';
        this.render();
        try {
            this.modelList = await listModels({ baseUrl: ex.baseUrl, apiKey: ex.apiKey });
            if (!this.modelList.length) this.modelListError = '接口返回了空模型列表';
        } catch (err) {
            this.modelList = null;
            this.modelListError = '拉取失败：' + err.message;
        } finally {
            this.fetchingModels = false;
            this.render();
        }
    }

    /** 把输入框里已有的文字用词库纠错（适合先用系统语音输入法口述）。 */
    correctInput() {
        const ta = document.querySelector('#send_textarea');
        if (!ta) { toast('找不到输入框', 'warning'); return; }
        const raw = ta.value || '';
        if (!raw.trim()) { toast('输入框里还没有文字', 'warning'); return; }
        const res = this.c.correct(raw);
        if (!res.changed) { toast('词库里没有可纠正的词', 'info'); return; }
        ta.value = res.text;
        ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: res.text }));
        const list = res.fixes.slice(0, 3).map(f => `${f.from}→${f.to}`).join('、');
        toast(`已纠正 ${res.fixes.length} 处：${list}`, 'success', 5000);
    }

    updateSelectedCount() {
        const g = this.generated;
        if (!g) return;
        const sel = g.items.filter(x => x.checked).length;
        const hint = this.root?.querySelector('.vl-gen-count');
        if (hint) hint.textContent = `已选 ${sel} 条`;
    }

    async runExtract(mode) {
        if (this.generating) return;
        if (!this.sources || this.sourcesLoading) await this.scanSources(true);
        const picked = (this.sources || []).filter(s => s.checked);
        if (!picked.length) {
            toast('素材清单里一条都没勾选；先勾上要用的条目', 'warning', 4000);
            return;
        }
        const sources = picked.map(s => ({ title: s.title, text: s.text }));
        this.generating = true;
        this.cancelled = false;
        this.cancelText = '';
        this.progress = `正在处理 ${sources.length} 条素材…`;
        this.generated = null;
        this.render();
        try {
            if (mode === 'quick') {
                const entries = quickExtract(sources);
                this.generated = { items: entries.map(e => ({ ...e, checked: true })), errors: [], mode };
                if (!entries.length) toast('本地提取没找到词条，试试 AI 提取', 'warning');
            } else {
                const cfg = this.settings.extract;
                const charKey = this.c.charKey(this.c.genOptions.characterId) || 'default';
                const cache = cfg.cache?.[charKey] || {};
                const res = await runExtraction({
                    ctx: this.c.ctx,
                    settings: this.settings,
                    sources,
                    cache,
                    onProgress: p => this.onExtractProgress(p),
                    shouldCancel: () => this.cancelled,
                });
                cfg.cache[charKey] = this.pruneCache(res.cache);
                this.c.save();
                this.generated = {
                    items: res.entries.map(e => ({ ...e, checked: true })),
                    errors: res.errors,
                    mode,
                    stats: res.stats,
                };
                if (res.cancelled) {
                    toast(`已取消，保留已提取的 ${res.entries.length} 条`, 'info', 4000);
                } else if (!res.entries.length) {
                    toast('这段素材里没提取到专有名词', 'warning');
                } else {
                    toast(`提取完成：${res.entries.length} 条 · 调用 ${res.stats.calls} 次 · 丢弃 ${res.stats.rejected} 条`, 'success', 4000);
                }
            }
        } catch (err) {
            toast('提取失败：' + err.message, 'error', 6000);
            this.generated = { items: [], errors: [err.message] };
        } finally {
            this.generating = false;
            this.cancelText = '';
            this.progress = '';
            this.render();
        }
    }

    onExtractProgress(p) {
        this.progress = p.done >= p.total
            ? '收尾中…'
            : `第 ${p.done + 1}/${p.total} 段 · 新词 ${p.terms} · 缓存 ${p.cached} · 丢弃 ${p.rejected} · 调用 ${p.calls}`;
        const node = this.root?.querySelector('.vl-progress-text');
        if (node) node.textContent = this.progress;
        else this.render();
    }

    cancelExtraction() {
        if (!this.generating) return;
        this.cancelled = true;
        this.cancelText = '正在取消…';
        const btn = this.root?.querySelector('.vl-cancel-btn');
        if (btn) {
            btn.textContent = '正在取消…';
            btn.disabled = true;
        }
        const node = this.root?.querySelector('.vl-progress-text');
        if (node) node.textContent = '正在取消…（已在飞请求会被中断）';
        // 双保险：中断独立接口的 fetch + 停下酒馆自己的生成
        abortExtraction();
        stopModelCall(this.c.ctx);
    }

    pruneCache(cache) {
        const keys = Object.keys(cache || {});
        if (keys.length <= 600) return cache;
        const out = {};
        for (const k of keys.slice(-600)) out[k] = cache[k];
        return out;
    }

    async testExtract() {
        if (this.testingExtract) return;
        this.testingExtract = true;
        this.extractTest = '测试中…';
        this.render();
        try {
            const res = await testExtractModel(this.settings);
            this.extractTest = `连接成功 ${res.ms}ms${res.text ? ` · 返回「${res.text}」` : ''}`;
        } catch (err) {
            this.extractTest = '失败：' + err.message;
        } finally {
            this.testingExtract = false;
            this.render();
        }
    }

    commitGenerated(asNew) {
        const items = (this.generated?.items || []).filter(x => x.checked);
        if (!items.length) return;
        if (asNew) {
            const name = characterName(this.c.ctx, this.c.genOptions.characterId) || '生成';
            const set = createSet({ name: `${name}·词库`, source: 'llm', charKey: this.c.charKey(this.c.genOptions.characterId), entries: items });
            this.settings.sets.push(set);
            this.settings.activeSetId = set.id;
            toast(`已创建「${set.name}」：${set.entries.length} 条`, 'success');
        } else {
            const set = this.settings.sets.find(x => x.id === this.settings.activeSetId) || this.settings.sets[0];
            if (!set) { toast('没有可合并的词库，先用「存为新词库」', 'warning'); return; }
            const before = set.entries.length;
            const { entries, added } = mergeInto(set.entries, items);
            set.entries = entries;
            set.updatedAt = Date.now();
            toast(`合并完成：新增 ${added} 条（${before} → ${entries.length}）`, 'success');
        }
        this.generated = null;
        this.c.afterLexiconChange();
        this.tab = 'lexicon';
        this.render();
    }

    async runEnrich() {
        const set = this.settings.sets.find(x => x.id === (this.enrichTarget || this.settings.activeSetId));
        if (!set) return;
        this.generating = true;
        this.cancelled = false;
        this.progress = `正在给「${set.name}」补别名…`;
        this.render();
        try {
            const res = await aiEnrich(this.c.ctx, set.entries, {
                onProgress: p => { this.progress = `补别名 ${p.done}/${p.total} · ${p.note}`; this.render(); },
                shouldCancel: () => this.cancelled,
                call: makeCaller(this.c.ctx, this.settings),
            });
            let merged = 0;
            for (const item of res) {
                const target = set.entries.find(e => e.term === item.term);
                if (!target) continue;
                for (const a of item.aliases || []) {
                    if (!target.aliases.some(x => x.toLowerCase() === String(a).toLowerCase())) {
                        target.aliases.push(String(a));
                        merged++;
                    }
                }
                if (!target.pinyin && item.pinyin) target.pinyin = item.pinyin;
            }
            set.updatedAt = Date.now();
            toast(`补了 ${merged} 个别名`, 'success');
            this.c.afterLexiconChange();
        } catch (err) {
            toast('补别名失败：' + err.message, 'error', 6000);
        } finally {
            this.generating = false;
            this.progress = '';
            this.render();
        }
    }

    /* ------------------------------ 识别 ------------------------------ */

    renderRecognize(body) {
        const s = this.settings;

        body.append(h('div', { class: 'vl-card' },
            h('div', { class: 'vl-card-title' }, '语音识别引擎'),
            h('div', { class: 'vl-radios' },
                radio('自动（有浏览器识别就用它）', s.engine === 'auto', () => { s.engine = 'auto'; this.saveAndRefresh(); }),
                radio('浏览器内置（Web Speech）', s.engine === 'browser', () => { s.engine = 'browser'; this.saveAndRefresh(); }),
                radio('Whisper 接口（更准/支持热词）', s.engine === 'whisper', () => { s.engine = 'whisper'; this.saveAndRefresh(); }),
            ),
            h('div', { class: 'vl-hint' }, browserSupport() ? '浏览器识别可用（需要联网到 Edge/Chrome 的语音服务）。' : '⚠ 当前环境没有浏览器语音识别，必须配 Whisper 接口。'),
            h('div', { class: 'vl-row' }, h('label', { class: 'vl-inline' }, '识别语言',
                h('input', { class: 'vl-input', value: s.language, onchange: ev => { s.language = ev.target.value || 'zh-CN'; this.c.save(); } }))),
        ));

        const w = s.whisper;
        body.append(h('div', { class: 'vl-card' },
            h('div', { class: 'vl-card-title' }, 'Whisper 接口'),
            h('div', { class: 'vl-grid2' },
                field('协议', h('select', { class: 'vl-input', onchange: ev => { w.protocol = ev.target.value; this.c.save(); } },
                    h('option', { value: 'openai', selected: w.protocol === 'openai' }, 'OpenAI 兼容（/v1/audio/transcriptions）'),
                    h('option', { value: 'whispercpp', selected: w.protocol === 'whispercpp' }, 'whisper.cpp server（/inference）'),
                )),
                field('模型', h('input', { class: 'vl-input', value: w.model, placeholder: 'whisper-1', onchange: ev => { w.model = ev.target.value; this.c.save(); } })),
                field('接口地址', h('input', { class: 'vl-input', value: w.baseUrl, placeholder: 'http://127.0.0.1:8000/v1', onchange: ev => { w.baseUrl = ev.target.value.trim(); this.c.save(); } })),
                field('API Key（可空）', h('input', { class: 'vl-input', type: 'password', value: w.apiKey, onchange: ev => { w.apiKey = ev.target.value; this.c.save(); } })),
            ),
            h('div', { class: 'vl-row' },
                h('label', { class: 'vl-inline' }, '分段长度',
                    h('input', { class: 'vl-input vl-num', type: 'number', min: 1, max: 15, value: w.chunkSec, onchange: ev => { w.chunkSec = Number(ev.target.value) || 3; this.c.save(); } }), '秒'),
                check('实时分段出字', w.stream, v => { w.stream = v; this.c.save(); }),
                check('热词拼进 prompt', w.hotwords, v => { w.hotwords = v; this.c.save(); }),
                h('button', { class: 'vl-btn', onclick: () => this.testWhisper() }, '测试连接'),
            ),
            h('div', { class: 'vl-hint' }, `实际请求：${escapeHtml(normalizeEndpoint(w.baseUrl, w.protocol, w.model) || '（未填）')}`),
            this.whisperResult ? h('div', { class: this.whisperResult.ok ? 'vl-ok' : 'vl-warn' }, this.whisperResult.text) : null,
        ));

        const c = s.correct;
        body.append(h('div', { class: 'vl-card' },
            h('div', { class: 'vl-card-title' }, '纠错'),
            h('div', { class: 'vl-checks' },
                check('总开关', c.enabled, v => { c.enabled = v; this.c.afterLexiconChange(); }),
                check('别名精确匹配', c.exact, v => { c.exact = v; this.c.afterLexiconChange(); }),
                check('模糊匹配（错字）', c.fuzzy, v => { c.fuzzy = v; this.c.afterLexiconChange(); }),
                check('同音/近音（拼音）', c.pinyin, v => { c.pinyin = v; this.c.afterLexiconChange(); }),
                check('两字词也模糊匹配（易误伤）', c.shortFuzzy, v => { c.shortFuzzy = v; this.c.afterLexiconChange(); }),
                check('AI 精修（慢，模型纠错）', c.aiPolish, v => { c.aiPolish = v; this.c.save(); }),
            ),
        ));

        const t = s.trigger;
        body.append(h('div', { class: 'vl-card' },
            h('div', { class: 'vl-card-title' }, '触发方式'),
            h('div', { class: 'vl-checks' },
                check('长按输入框说话', t.longPress, v => { t.longPress = v; this.c.applyTriggerSettings(); }),
                h('label', { class: 'vl-inline' }, '长按',
                    h('input', { class: 'vl-input vl-num', type: 'number', min: 200, max: 2000, step: 50, value: t.longPressMs, onchange: ev => { t.longPressMs = Number(ev.target.value) || 450; this.c.applyTriggerSettings(); } }), '毫秒'),
                check('显示悬浮球', t.floating, v => { t.floating = v; this.c.applyTriggerSettings(); }),
            ),
            h('div', { class: 'vl-hint' }, `快捷键：${t.hotkey}（按住说，松开插入）；悬浮球：点击开始/结束。桌面长按悬浮球打开面板；触屏长按悬浮球 = 按住说话。「长按输入框」只在鼠标设备上启用（触屏会被系统选字占用）。`),
        ));

        const hot = buildHotwords(this.c.effective(), { limit: 200, maxChars: 900 });
        body.append(h('div', { class: 'vl-card' },
            h('div', { class: 'vl-card-title' }, '热词（发给 Whisper 的 prompt）',
                h('button', { class: 'vl-link', onclick: async () => (await copyText(hot)) ? toast('已复制', 'success', 1200) : toast('复制失败', 'warning') }, '复制')),
            h('div', { class: 'vl-hotwords' }, hot || '（词库为空）'),
        ));
    }

    async testWhisper() {
        const w = this.settings.whisper;
        this.whisperResult = { ok: true, text: '测试中…' };
        this.render();
        try {
            const res = await this.c.testWhisper();
            this.whisperResult = { ok: true, text: `连接成功：${res.ms}ms${res.text ? `，返回「${res.text}」` : '（返回空文本，通常正常）'}` };
        } catch (err) {
            this.whisperResult = { ok: false, text: '连接失败：' + err.message };
        }
        this.render();
    }

    /* ------------------------------ 诊断 ------------------------------ */

    renderDiagnose(body) {
        const info = this.c.diagnose();
        body.append(h('div', { class: 'vl-card' },
            h('div', { class: 'vl-card-title' }, '环境'),
            h('div', { class: 'vl-kv' }, ...Object.entries(info).flatMap(([k, v]) => [h('span', { class: 'vl-k' }, k), h('span', { class: 'vl-v' }, String(v))])),
        ));

        body.append(h('div', { class: 'vl-card' },
            h('div', { class: 'vl-card-title' }, '自检'),
            h('div', { class: 'vl-row' },
                h('button', { class: 'vl-btn', onclick: () => this.micTest() }, '测试麦克风'),
                h('button', { class: 'vl-btn', onclick: () => this.c.startFromPanel() }, '试一段语音'),
                h('button', { class: 'vl-btn', onclick: () => { this.c.afterLexiconChange(); toast('已重建索引'); } }, '重建纠错索引'),
                h('button', { class: 'vl-btn', onclick: () => this.copyDiagnose() }, '复制诊断信息'),
            ),
            h('div', { class: 'vl-hint' }, '测试麦克风不可用时：先看页面地址是不是 localhost / HTTPS（手机用局域网 IP 的 http 打开时，浏览器会直接禁用麦克风）；再看系统与浏览器的麦克风权限。这不是插件能绕过的限制。'),
            this.micResult ? h('div', { class: this.micResult.ok ? 'vl-ok' : 'vl-warn' }, this.micResult.text) : null,
        ));

        const history = this.settings.history || [];
        body.append(h('div', { class: 'vl-card' },
            h('div', { class: 'vl-card-title' }, `最近识别（${history.length}）`,
                history.length ? h('button', { class: 'vl-link', onclick: () => { this.settings.history = []; this.c.save(); this.render(); } }, '清空') : null),
            history.length ? h('div', { class: 'vl-history' }, ...history.slice(0, 12).map(item =>
                h('div', { class: 'vl-history-item' },
                    h('div', { class: 'vl-history-head' },
                        h('span', {}, formatTime(item.at)),
                        h('span', { class: 'vl-tag' }, item.engine === 'whisper' ? 'whisper' : '浏览器'),
                        item.fixes?.length ? h('span', { class: 'vl-tag vl-tag-fix' }, `纠正 ${item.fixes.length}`) : null,
                    ),
                    h('div', { class: 'vl-history-text' }, item.text || ''),
                    item.fixes?.length ? h('div', { class: 'vl-fixes' }, ...item.fixes.slice(0, 6).map(f =>
                        h('span', { class: 'vl-fix' }, h('s', {}, f.from), '→', h('b', {}, f.to)))) : null,
                ))) : h('div', { class: 'vl-empty' }, '还没有记录'),
        ));
    }

    async copyDiagnose() {
        const info = {
            url: location.href,
            ua: navigator.userAgent,
            version: EXT_VERSION,
            diagnose: this.c.diagnose?.(),
            mic: this.micResult?.text || '（没测过）',
        };
        const ok = await copyText(JSON.stringify(info, null, 2));
        toast(ok ? '诊断信息已复制' : '复制失败', ok ? 'success' : 'warning');
    }
    async micTest() {
        this.micResult = { ok: true, text: '正在请求麦克风…' };
        this.render();
        try {
            const res = await this.c.testMic();
            this.micResult = { ok: true, text: `可用：${res.label || '默认麦克风'}${res.peak ? `（电平 ${res.peak}）` : ''}` };
        } catch (err) {
            this.micResult = { ok: false, text: '不可用：' + err.message };
        }
        this.render();
    }

    /* ------------------------------ 小工具 ------------------------------ */

    saveAndRefresh() {
        this.c.save();
        this.render();
    }

    menu(items) {
        const box = h('div', { class: 'vl-menu' }, ...items.map(([label, fn]) =>
            h('button', { class: 'vl-menu-item', onclick: () => { fn(); box.remove(); } }, label)));
        this.root.querySelector('.vl-panel').append(box);
        setTimeout(() => document.addEventListener('pointerdown', function off(ev) {
            if (!box.contains(ev.target)) { box.remove(); document.removeEventListener('pointerdown', off); }
        }), 0);
    }

    prompt(title, value = '') {
        return new Promise(resolve => {
            const input = h('input', { class: 'vl-input', value });
            const box = h('div', { class: 'vl-modal' },
                h('div', { class: 'vl-modal-title' }, title),
                input,
                h('div', { class: 'vl-row vl-end' },
                    h('button', { class: 'vl-btn', onclick: () => { box.remove(); resolve(null); } }, '取消'),
                    h('button', { class: 'vl-btn vl-primary', onclick: () => { const v = input.value; box.remove(); resolve(v); } }, '确定'),
                ),
            );
            const wrap = h('div', { class: 'vl-modal-backdrop' }, box);
            this.root.append(wrap);
            setTimeout(() => { input.focus(); input.select(); }, 30);
        });
    }

    confirm(message) {
        return new Promise(resolve => {
            const box = h('div', { class: 'vl-modal' },
                h('div', { class: 'vl-modal-title' }, '确认'),
                h('div', { class: 'vl-modal-text' }, message),
                h('div', { class: 'vl-row vl-end' },
                    h('button', { class: 'vl-btn', onclick: () => { wrap.remove(); resolve(false); } }, '取消'),
                    h('button', { class: 'vl-btn vl-danger-btn', onclick: () => { wrap.remove(); resolve(true); } }, '删除'),
                ),
            );
            const wrap = h('div', { class: 'vl-modal-backdrop' }, box);
            this.root.append(wrap);
        });
    }
}

/* ------------------------------------------------------------------ */

function field(label, control) {
    return h('label', { class: 'vl-field' }, h('span', { class: 'vl-field-label' }, label), control);
}

const KIND_LABEL = { card: '角色卡', book: '内嵌世界书', world: '世界书', chat: '对话' };

function check(label, checked, onChange) {
    return h('label', { class: 'vl-check' },
        h('input', { type: 'checkbox', checked: !!checked, onchange: ev => onChange(ev.target.checked) }),
        h('span', {}, label),
    );
}

function radio(label, checked, onChange) {
    return h('label', { class: 'vl-radio' },
        h('input', { type: 'radio', checked: !!checked, onchange: ev => { if (ev.target.checked) onChange(); } }),
        h('span', {}, label),
    );
}

function sourceLabel(source) {
    return ({ manual: '手动', import: '导入', card: '角色卡', llm: 'AI 生成', example: '示例' })[source] || source;
}

/** 导入时本地补全分类与拼音（不花 token）。 */
function decorateEntries(entries) {
    let n = 0;
    for (const e of entries || []) {
        if (!e.type) {
            const t = inferType(e.term);
            if (t) { e.type = t; n++; }
        }
        if (!e.pinyin) {
            const syl = syllablesOf(e.term);
            if (syl) { e.pinyin = syl.join(' '); n++; }
        }
    }
    return n;
}

function mergeInto(base, incoming) {    const map = new Map(base.map(e => [e.term, e]));
    let added = 0;
    for (const item of incoming) {
        if (map.has(item.term)) {
            const target = map.get(item.term);
            for (const a of item.aliases || []) {
                if (!target.aliases.some(x => x === a)) target.aliases.push(a);
            }
            if (!target.type && item.type) target.type = item.type;
            if (!target.pinyin && item.pinyin) target.pinyin = item.pinyin;
        } else {
            map.set(item.term, item);
            added++;
        }
    }
    return { entries: [...map.values()], added };
}











