// 酒馆语音输入 · 词库 —— 扩展入口。
// 功能：长按输入框 / 悬浮球说话；词库 + 拼音把专名纠回来；从角色卡自动生成词库。

import { loadSettings, saveSettings, rememberSession, EXT_VERSION } from './src/settings.js';
import { effectiveEntries, lexiconStats, buildHotwords, parseLexicon, createSet } from './src/lexicon.js';
import { ensurePinyin, isPinyinReady, pinyinMeta, getPinyinError } from './src/pinyin.js';
import { createCorrector } from './src/correct.js';
import { Inserter } from './src/insert.js';
import { BrowserASR, browserSupport } from './src/asr/browser.js';
import { WhisperASR, normalizeEndpoint, makeTestWav } from './src/asr/whisper.js';
import { polishText, hasModel } from './src/ai.js';
import { Hud } from './src/ui/hud.js';
import { Panel } from './src/ui/panel.js';
import { mountSettingsSection } from './src/ui/settings-section.js';
import { toast } from './src/ui/dom.js';

const LOG = '[voice-lexicon]';

function getCtx() {
    if (typeof SillyTavern?.getContext === 'function') return SillyTavern.getContext();
    throw new Error('酒馆上下文不可用');
}

function resolveEngine(settings) {
    if (settings.engine === 'whisper') return 'whisper';
    if (settings.engine === 'browser') return 'browser';
    return browserSupport() ? 'browser' : 'whisper';
}

function waitForInput(cb, tries = 60) {
    if (document.querySelector('#send_textarea')) return cb();
    if (tries <= 0) { console.warn(LOG, '没等到输入框，扩展仍会挂载'); return cb(); }
    setTimeout(() => waitForInput(cb, tries - 1), 500);
}

/* ---------------- 当前正在编辑的输入框 ---------------- */
let lastEditable = null;

function isEditable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) return true;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName === 'INPUT') {
        const type = String(el.type || 'text').toLowerCase();
        return type === 'text' || type === 'search';
    }
    return false;
}

function isVisible(el) {
    try {
        return !!el && el.getClientRects().length > 0;
    } catch {
        return false;
    }
}

/** 优先当前焦点；焦点被按钮拿走时，用最近聚焦过的那个输入框。 */
function currentEditable() {
    const ae = document.activeElement;
    if (isEditable(ae) && isVisible(ae)) return ae;
    if (lastEditable && document.contains(lastEditable) && isEditable(lastEditable) && isVisible(lastEditable)) return lastEditable;
    const ta = document.querySelector('#send_textarea');
    return ta && isVisible(ta) ? ta : null;
}

function readEditable(el) {
    return el.isContentEditable ? String(el.innerText ?? '') : String(el.value ?? '');
}

function writeEditable(el, text) {
    try { el.focus({ preventScroll: true }); } catch { /* ignore */ }
    if (el.isContentEditable) {
        const sel = window.getSelection();
        if (sel) {
            const range = document.createRange();
            range.selectNodeContents(el);
            sel.removeAllRanges();
            sel.addRange(range);
        }
        let ok = false;
        try { ok = document.execCommand('insertText', false, text); } catch { /* ignore */ }
        if (!ok) {
            el.textContent = text;
            el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: text }));
        }
        return;
    }
    try { el.setSelectionRange(0, el.value.length); } catch { /* ignore */ }
    let ok = false;
    try { ok = document.execCommand('insertText', false, text); } catch { /* ignore */ }
    if (!ok) {
        el.value = text;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: text }));
    }
    try { el.setSelectionRange(text.length, text.length); } catch { /* ignore */ }
}

function boot() {
    if (globalThis.__VL_BOOTED__) return;
    globalThis.__VL_BOOTED__ = true;

    const ctx = getCtx();
    // 注意：getContext() 返回的是快照对象，characterId / chat 这类字段会变；
    // 所有运行时读取都要现取，不能一直用 boot 时那一份。
    const ctxNow = () => {
        try {
            if (typeof SillyTavern?.getContext === 'function') return SillyTavern.getContext();
        } catch { /* ignore */ }
        return ctx;
    };
    const settings = loadSettings(ctx);
    const corrector = createCorrector(() => effectiveEntries(settings.sets), () => ({
        exact: settings.correct.exact,
        fuzzy: settings.correct.fuzzy,
        pinyin: settings.correct.pinyin,
        shortFuzzy: settings.correct.shortFuzzy,
    }));
    const inserter = new Inserter();

    let state = 'idle';
    let engine = null;
    let session = null;
    let maxTimer = null;
    let hotkeyHeld = false;

    const effective = () => (settings.enabled ? effectiveEntries(settings.sets) : []);

    const save = () => saveSettings(settings);

    const updateStatus = () => {
        controller.onStatusChange?.();
    };

    const afterLexiconChange = () => {
        corrector.invalidate();
        save();
        updateStatus();
    };

    const engineName = () => {
        const kind = resolveEngine(settings);
        return kind === 'whisper' ? 'Whisper' : '浏览器识别';
    };

    const controller = {
        get ctx() { return ctxNow(); },
        get settings() { return settings; },
        genOptions: { card: true, book: true, world: false, chat: false, chatLimit: 8, characterId: null, excludeRuntime: true },
        get state() { return state; },
        save,
        afterLexiconChange,
        effective,
        correct: text => corrector.correct(text),
        engineName,
        statusText() {
            const stats = lexiconStats(settings.sets);
            return `${state === 'idle' ? '待命' : state === 'listening' ? '正在听' : '识别中'} · ${stats.effective} 条生效词条 · ${engineName()}`;
        },
        charKey(characterId) {
            const c = ctxNow();
            const chid = characterId === 0 || characterId ? characterId : c.characterId;
            const ch = c.characters?.[chid];
            return String(ch?.avatar || ch?.data?.name || ch?.name || '');
        },
        applyTriggerSettings() {
            save();
            hud.setVisible(settings.enabled && settings.trigger.floating !== false);
            hud.setQuickVisible(settings.enabled && settings.trigger.quickFix !== false);
        },
        correctInput() {
            const el = currentEditable();
            if (!el) { toast('没有找到正在编辑的输入框', 'warning'); return { changed: false, fixes: [] }; }
            const raw = readEditable(el);
            if (!raw.trim()) { toast('这个输入框里还没有文字', 'warning'); return { changed: false, fixes: [] }; }
            const res = corrector.correct(raw);
            if (!res.changed) { toast('词库里没有可纠正的词', 'info', 1800); return res; }
            writeEditable(el, res.text);
            const list = res.fixes.slice(0, 3).map(f => `${f.from}→${f.to}`).join('、');
            const where = el.id === 'send_textarea' ? '' : '（当前输入框）';
            toast(`已纠正 ${res.fixes.length} 处${where}：${list}`, 'success', 4000);
            return res;
        },
        correctBeforeSend() {
            if (!settings.insert.correctOnSend) return;
            const ta = document.querySelector('#send_textarea');
            if (!ta || !ta.value.trim()) return;
            const res = corrector.correct(ta.value);
            if (!res.changed) return;
            ta.value = res.text;
            ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: res.text }));
            toast(`发送前纠正 ${res.fixes.length} 处`, 'info', 1800);
        },
        startFromPanel() {
            panel?.close();
            start('panel');
        },
        async testMic() {
            if (!window.isSecureContext) {
                throw new Error('当前页面不是安全上下文（HTTP 地址）。浏览器会直接禁用麦克风——手机通过局域网 IP 打开酒馆时就是这个原因。请改用 localhost 或 HTTPS 访问（或手机端 App）。');
            }
            if (!navigator.mediaDevices?.getUserMedia) {
                throw new Error('这个浏览器/页面没有 getUserMedia（可能被安全策略或权限策略禁用）');
            }
            let permission = 'unknown';
            try {
                permission = (await navigator.permissions.query({ name: 'microphone' })).state;
            } catch { /* ignore */ }
            if (permission === 'denied') {
                throw new Error('麦克风权限被拒绝：点地址栏的锁/摄像头图标改回「允许」，或到系统设置里给浏览器/应用打开麦克风，然后刷新页面');
            }
            let stream;
            try {
                stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            } catch (err) {
                const android = /Android/i.test(navigator.userAgent);
                const map = {
                    NotAllowedError: android
                        ? '麦克风权限被拒绝（NotAllowedError）。安卓版需要在系统里给 App 开麦克风：设置 → 应用 → TauriTavern → 权限 → 麦克风 → 允许；如果那里没有「麦克风」这一项，说明这个安装包的 WebView 没接好录音权限（App 层问题，插件绕不过去），需要换支持麦克风的客户端或等 App 更新。'
                        : '麦克风权限被拒绝（NotAllowedError）：点地址栏的锁/摄像头图标改回允许，或到系统设置里给浏览器/应用开麦克风',
                    SecurityError: '安全策略阻止了麦克风（SecurityError）',
                    NotFoundError: '没有检测到麦克风设备（NotFoundError）',
                    NotReadableError: '麦克风被其它程序占用或无法读取（NotReadableError）',
                };
                throw new Error(map[err.name] || `${err.name}: ${err.message}`);
            }
            const track = stream.getAudioTracks()[0];
            const label = track?.label || '';
            let peak = 0;
            try {
                const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
                const actx = new AudioCtx();
                const source = actx.createMediaStreamSource(stream);
                const analyser = actx.createAnalyser();
                analyser.fftSize = 1024;
                source.connect(analyser);
                const buf = new Float32Array(analyser.fftSize);
                const until = performance.now() + 700;
                while (performance.now() < until) {
                    analyser.getFloatTimeDomainData(buf);
                    for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i]));
                    await new Promise(r => setTimeout(r, 70));
                }
                await actx.close();
            } catch (err) {
                console.warn(LOG, '电平检测失败', err);
            }
            stream.getTracks().forEach(t => t.stop());
            return { label, peak: peak.toFixed(2), permission, secure: window.isSecureContext };
        },
        async testWhisper() {
            const w = settings.whisper;
            const tester = new WhisperASR({ ...w, onError: () => {} });
            return tester.test();
        },
        diagnose() {
            const c = ctxNow();
            return {
                版本: EXT_VERSION,
                平台: /Android/i.test(navigator.userAgent) ? 'Android WebView' : /iPhone|iPad/i.test(navigator.userAgent) ? 'iOS' : 'Desktop',
                浏览器内核: navigator.userAgent.includes('Edg/') ? 'Edge WebView2' : navigator.userAgent.slice(0, 60),
                安全上下文: window.isSecureContext ? '是（可用麦克风）' : '否（HTTP 页面，浏览器禁用麦克风）',
                getUserMedia: navigator.mediaDevices?.getUserMedia ? '可用' : '不可用',
                浏览器语音识别: browserSupport() ? '可用' : '不可用',
                录音API: typeof MediaRecorder === 'function' ? '可用' : '不可用',
                拼音表: isPinyinReady() ? `已加载（${pinyinMeta?.chars ?? '?'} 字）` : getPinyinError() ? '加载失败（只用字形）' : '加载中',
                当前引擎: engineName(),
                Whisper地址: normalizeEndpoint(settings.whisper.baseUrl, settings.whisper.protocol, settings.whisper.model) || '（未填）',
                词条: `${lexiconStats(settings.sets).effective} 条生效 / ${lexiconStats(settings.sets).entries} 条总计`,
                当前角色: c.characters?.[c.characterId]?.name || c.name2 || '（无）',
                模型调用: hasModel(c) ? '可用' : '不可用',
            };
        },
        panel: null,
        hud: null,
        onStatusChange: null,
    };

    const hud = new Hud({
        onToggle: () => (state === 'listening' ? stop() : start('floating')),
        onCancel: () => stop({ cancel: true }),
        onUndo: () => {
            if (inserter.undo()) toast('已撤销插入', 'info', 1600);
            else toast('撤销失败：输入框内容已经变了', 'warning');
        },
        onOpenPanel: () => panel?.open(),
        onQuickFix: () => controller.correctInput(),
        onQuickPosition: (x, y) => { settings.floating.quickX = x; settings.floating.quickY = y; save(); },
        onHoldStart: () => start('ball'),
        onHoldEnd: () => stop(),
        onPosition: (x, y) => { settings.floating.x = x; settings.floating.y = y; save(); },
    });
    controller.hud = hud;

    const panel = new Panel(controller);
    controller.panel = panel;

    /** 录音刚开始时，若焦点被别的东西抢走（body/悬浮球），把光标拉回输入框。 */
    function keepInputFocus(caret, duration = 1600) {
        if (!caret?.ta) return;
        const t0 = performance.now();
        const tick = () => {
            if (state !== 'listening') return;
            const active = document.activeElement;
            const stray = !active || active === document.body || active.classList?.contains('vl-ball');
            if (stray && document.contains(caret.ta)) {
                try {
                    caret.ta.focus({ preventScroll: true });
                    caret.ta.setSelectionRange(caret.start, caret.end);
                } catch { /* ignore */ }
            }
            if (performance.now() - t0 < duration) setTimeout(tick, 120);
        };
        setTimeout(tick, 0);
    }

    async function start(source) {
        if (state !== 'idle') return;        if (!settings.enabled) { toast('语音输入已在设置里关掉了', 'warning'); return; }
        if (!window.isSecureContext) {
            toast('当前页面是 HTTP 地址，浏览器会禁用麦克风和语音识别。手机通过局域网 IP 打开酒馆时无法录音，请改用 localhost 或 HTTPS。', 'error', 9000);
            return;
        }
        const kind = resolveEngine(settings);
        if (kind === 'whisper' && !normalizeEndpoint(settings.whisper.baseUrl, settings.whisper.protocol, settings.whisper.model)) {
            toast('还没填 Whisper 接口地址，先在面板「识别」里配置', 'warning', 5000);
            panel.open('recognize');
            return;
        }
        // 记住开始说话前的光标：点悬浮球/切窗都可能让输入框失焦
        const ta = document.querySelector('#send_textarea');
        let caret = null;
        if (ta) {
            let start = ta.selectionStart ?? 0;
            let end = ta.selectionEnd ?? 0;
            if (document.activeElement !== ta && start === 0 && end === 0 && ta.value) {
                start = end = ta.value.length;
            }
            caret = { ta, start, end, value: ta.value };
            try {
                ta.focus({ preventScroll: true });
                ta.setSelectionRange(start, end);
            } catch { /* ignore */ }
        }
        // 有些主题/脚本会在点击时让输入框失焦：录音开始后 1.6 秒内把焦点拉回来
        if (caret) keepInputFocus(caret);
        session = { source, kind, raw: '', partial: '', at: Date.now(), caret };
        state = 'listening';
        hud.setState('listening', source === 'longpress' || source === 'ball' ? '松开结束 · 正在听' : '正在听…（再点悬浮球结束）');
        updateStatus();

        const common = {
            lang: settings.language,
            onPartial: text => { session.partial = text; hud.setPartial(text); },
            onFinal: text => { session.partial = text; hud.setPartial(text); },
            onError: err => { console.warn(LOG, err); toast(err.message || String(err), 'error', 5000); },
            onState: () => {},
        };

        if (kind === 'whisper') {
            engine = new WhisperASR({
                ...settings.whisper,
                ...common,
                lang: settings.whisper.lang || 'zh',
                getHotwords: () => (settings.whisper.hotwords ? buildHotwords(effective(), { limit: 200, maxChars: 900 }) : ''),
            });
        } else {
            engine = new BrowserASR(common);
        }
        try {
            await engine.start();
        } catch (err) {
            console.warn(LOG, '启动失败', err);
            engine = null;
            state = 'idle';
            hud.setState('idle');
            updateStatus();
            toast(err.message || String(err), 'error', 6000);
            return;
        }
        clearTimeout(maxTimer);
        maxTimer = setTimeout(() => {
            toast(`超过 ${settings.trigger.maxSeconds} 秒，自动结束`, 'info');
            stop();
        }, Math.max(10, settings.trigger.maxSeconds) * 1000);
    }

    async function stop(opts = {}) {
        clearTimeout(maxTimer);
        if (state !== 'listening' || !engine) return;
        const current = engine;
        engine = null;
        state = 'processing';
        hud.setState('processing', opts.cancel ? '已取消' : '识别中…');
        updateStatus();
        let raw = '';
        try {
            raw = await current.stop();
        } catch (err) {
            console.warn(LOG, '停止失败', err);
        }
        hud.hideOverlay();
        state = 'idle';
        hud.setState('idle');
        updateStatus();
        if (opts.cancel) return;
        await handleResult(raw);
    }

    async function handleResult(raw) {
        const text = String(raw || '').trim();
        if (!text) { toast('没听清，再说一遍？', 'warning', 2400); return; }
        const result = settings.correct.enabled ? corrector.correct(text) : { text, fixes: [] };
        if (!result.text.trim()) return;
        let record;
        try {
            record = inserter.insert(result.text, {
                space: settings.insert.space,
                keepFocus: settings.insert.keepFocus,
                caret: session?.caret,
            });
        } catch (err) {
            toast(err.message, 'error', 5000);
            return;
        }
        hud.showResult({ text: result.text, raw: text, fixes: result.fixes, engine: session?.kind });
        rememberSession(settings, {
            at: Date.now(),
            engine: session?.kind || 'browser',
            raw: text,
            text: result.text,
            fixes: result.fixes,
        });
        save();

        if (settings.correct.aiPolish && hasModel(ctxNow())) {
            polishAfterInsert(result, record);
        }
    }

    async function polishAfterInsert(result, record) {
        try {
            toast('AI 精修中…', 'info', 1500);
            const polished = await polishText(ctxNow(), result.text, effective(), { responseLength: 1600 });
            if (polished.text && polished.text !== result.text && inserter.replaceLast(polished.text)) {
                toast('AI 精修已应用', 'success', 2000);
                const last = settings.history[0];
                if (last && last.text === result.text) last.text = polished.text;
                save();
            }
        } catch (err) {
            console.warn(LOG, 'AI 精修失败', err);
            toast('AI 精修失败：' + err.message, 'warning', 3500);
        }
    }

    /* ---------------- 长按输入框 ---------------- */
    function bindLongPress() {
        // 触屏上长按输入框会被系统的文本选择/放大镜占用，改用悬浮球按住说话
        if (window.matchMedia?.('(pointer: coarse)')?.matches) return;
        document.addEventListener('pointerdown', ev => {
            if (!settings.enabled || !settings.trigger.longPress) return;
            if (ev.button !== 0 || ev.isPrimary === false) return;
            if (state !== 'idle') return;
            const target = ev.target instanceof Element ? ev.target.closest('#send_textarea') : null;
            if (!target) return;

            const startX = ev.clientX;
            const startY = ev.clientY;
            let fired = false;
            const cleanup = () => {
                clearTimeout(timer);
                document.removeEventListener('pointermove', onMove, true);
                document.removeEventListener('pointerup', onUp, true);
                document.removeEventListener('pointercancel', onUp, true);
            };
            const onMove = e => {
                if (Math.hypot(e.clientX - startX, e.clientY - startY) > 10) cleanup();
            };
            const onUp = () => {
                if (fired) stop();
                cleanup();
            };
            const timer = setTimeout(() => {
                fired = true;
                start('longpress');
            }, Math.max(200, settings.trigger.longPressMs));

            document.addEventListener('pointermove', onMove, true);
            document.addEventListener('pointerup', onUp, true);
            document.addEventListener('pointercancel', onUp, true);
        }, true);
    }

    /* ---------------- 快捷键（按住说） ---------------- */
    function bindHotkey() {
        document.addEventListener('keydown', ev => {
            if (!settings.enabled || !settings.trigger.hotkey) return;
            if (ev.key !== 'v' && ev.code !== 'KeyV') return;
            if (!ev.altKey || ev.ctrlKey || ev.metaKey) return;
            const tag = ev.target?.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || ev.target?.isContentEditable) return;
            if (hotkeyHeld) return;
            hotkeyHeld = true;
            ev.preventDefault();
            start('hotkey');
        });
        document.addEventListener('keyup', ev => {
            if (!hotkeyHeld) return;
            if (ev.key === 'v' || ev.code === 'KeyV' || ev.key === 'Alt') {
                hotkeyHeld = false;
                if (state === 'listening') stop();
            }
        });
        window.addEventListener('blur', () => {
            if (state === 'listening') stop();
            hotkeyHeld = false;
        });
    }

    /* ---------------- 魔杖菜单入口 ---------------- */
    function mountWandMenu() {
        const menu = document.querySelector('#extensionsMenu');
        if (!menu || menu.querySelector('.vl-wand-item')) return;
        const item = document.createElement('div');
        item.className = 'list-group-item flex-container flexGap5 vl-wand-item';
        item.title = '语音输入 · 词库';
        item.tabIndex = 0;
        item.innerHTML = '<span class="vl-wand-icon">🎙</span><span>语音输入</span>';
        item.addEventListener('click', () => panel.open());
        menu.append(item);
    }

    /* ---------------- 发送前纠错 ---------------- */
    function bindSendCorrect() {
        document.addEventListener('click', ev => {
            const t = ev.target instanceof Element ? ev.target.closest('#send_but') : null;
            if (!t) return;
            controller.correctBeforeSend();
        }, true);
        document.addEventListener('keydown', ev => {
            if (ev.key !== 'Enter' || ev.shiftKey || ev.isComposing) return;
            const ta = ev.target;
            if (!(ta instanceof Element) || ta.id !== 'send_textarea') return;
            controller.correctBeforeSend();
        }, true);
    }
    /* ---------------- 状态广播 ---------------- */
    function bindEvents() {
        try {
            const c = ctxNow();
            const es = c.eventSource;
            const types = c.eventTypes || c.event_types || {};
            for (const name of ['CHARACTER_SELECTED', 'CHAT_CHANGED', 'GROUP_CHAT_DELETED']) {
                const type = types[name];
                if (type) es?.on?.(type, () => {
                    updateStatus();
                    // 角色/聊天变了：素材清单需要重扫
                    panel?.sources && (panel.sourcesKey = '');
                });
            }
        } catch (err) {
            console.warn(LOG, '事件绑定失败', err);
        }
    }

    /* ---------------- 启动 ---------------- */
    waitForInput(() => {
        ensurePinyin();
        hud.mount(settings);
        hud.setVisible(settings.enabled && settings.trigger.floating !== false);
        hud.setQuickVisible(settings.enabled && settings.trigger.quickFix !== false);
        mountSettingsSection(controller);
        mountWandMenu();
        bindLongPress();
        bindHotkey();
        bindSendCorrect();
        document.addEventListener('focusin', ev => { if (isEditable(ev.target)) lastEditable = ev.target; }, true);
        bindEvents();
        console.log(LOG, `已加载 v${EXT_VERSION}`, { sets: settings.sets.length, engine: engineName() });

        if (!settings.sets.length && !settings.ui.welcomed) {
            settings.ui.welcomed = true;
            save();
            setTimeout(() => {
                toast('语音输入已就绪：长按输入框说话，或点右下角悬浮球。先去「从角色卡生成」建个词库吧。', 'info', 7000);
            }, 1500);
        }
    });

    // 调试 / 测试接口
    globalThis.__VL__ = {
        get settings() { return settings; },
        get state() { return state; },
        get session() { return session; },
        get ctx() { return ctxNow(); },
        panel,
        hud,
        correct: text => corrector.correct(text),
        effective,
        insert: (text, opts) => inserter.insert(text, opts),
        start,
        stop,
        engineName,
        buildHotwords: () => buildHotwords(effective(), { limit: 200, maxChars: 900 }),
        makeTestWav,
        parseLexicon,
        createSet,
        version: EXT_VERSION,
    };
}

try {
    boot();
} catch (err) {
    console.error(LOG, '启动失败', err);
    try { globalThis.toastr?.error?.(`语音输入插件启动失败：${err.message}`, '语音输入·词库'); } catch { /* ignore */ }
}













