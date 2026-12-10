// 屏幕上的两个入口：悬浮球 + 录音浮层/结果卡。
import { h, toast, copyText } from './dom.js';

export class Hud {
    /**
     * @param {{
     *   onToggle: () => void,
     *   onCancel: () => void,
     *   onUndo: () => void,
     *   onOpenPanel: () => void,
     *   onOpenSettings: () => void,
     * }} handlers
     */
    constructor(handlers) {
        this.handlers = handlers;
        this.state = 'idle';
        this.ball = null;
        this.overlay = null;
        this.result = null;
        this.resultTimer = null;
        this.drag = null;
        this.longPressTimer = null;
        this.moved = false;
        this.holdActive = false;
        this.mounted = false;
    }

    mount(settings) {
        if (this.mounted) return;
        this.mounted = true;

        this.ball = h('div', {
            class: 'vl-ball',
            title: '语音输入（点击开始/结束，长按打开面板）',
            role: 'button',
            tabindex: '0',
        },
            h('span', { class: 'vl-ball-icon', html: micSvg() }),
            h('span', { class: 'vl-ball-ring' }),
            h('span', { class: 'vl-ball-badge', title: '打开面板', onclick: ev => { ev.stopPropagation(); this.handlers.onOpenPanel?.(); } }, '⚙'),
        );
        this.ball.style.left = this.posToPx(settings?.floating?.x ?? 0.94, 'x');
        this.ball.style.top = this.posToPx(settings?.floating?.y ?? 0.74, 'y');
        this.ball.style.setProperty('--vl-size', `${settings?.floating?.size ?? 54}px`);
        this.ball.style.opacity = String(settings?.floating?.opacity ?? 0.95);

        this.ball.addEventListener('pointerdown', ev => this.onPointerDown(ev));
        this.ball.addEventListener('pointermove', ev => this.onPointerMove(ev));
        this.ball.addEventListener('pointerup', ev => this.onPointerUp(ev));
        this.ball.addEventListener('pointercancel', ev => this.onPointerUp(ev));
        // 不让点击冒泡到酒馆的全局处理（有些主题会在这里让输入框失焦）
        this.ball.addEventListener('mousedown', ev => { ev.preventDefault(); ev.stopPropagation(); });
        this.ball.addEventListener('click', ev => { ev.preventDefault(); ev.stopPropagation(); });
        this.ball.addEventListener('contextmenu', ev => { ev.preventDefault(); this.handlers.onOpenPanel?.(); });
        this.ball.addEventListener('keydown', ev => {
            if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); this.handlers.onToggle?.(); }
        });

        this.quick = h('div', { class: 'vl-quick', title: '纠错输入框（不打开面板）', role: 'button' }, '纠');
        this.quickPos = {
            x: settings?.floating?.quickX ?? 0.9,
            y: settings?.floating?.quickY ?? 0.68,
        };
        this.quickDrag = null;
        this.quickMoved = false;
        this.quick.addEventListener('pointerdown', ev => this.onQuickPointerDown(ev));
        this.quick.addEventListener('pointermove', ev => this.onQuickPointerMove(ev));
        this.quick.addEventListener('pointerup', ev => this.onQuickPointerUp(ev));
        this.quick.addEventListener('pointercancel', ev => this.onQuickPointerUp(ev));
        this.quick.addEventListener('mousedown', ev => { ev.preventDefault(); ev.stopPropagation(); });
        this.quick.addEventListener('click', ev => {
            ev.preventDefault();
            ev.stopPropagation();
            if (this.quickMoved) { this.quickMoved = false; return; }
            this.handlers.onQuickFix?.();
        });
        document.body.append(this.ball);
        document.body.append(this.quick);
        this.positionQuick();
        window.addEventListener('resize', () => { this.clamp(); this.positionQuick(); });
    }

    posToPx(frac, axis) {
        const size = this.ball?.offsetWidth || 54;
        const max = axis === 'x' ? window.innerWidth - size - 8 : window.innerHeight - size - 8;
        return `${Math.max(8, Math.min(max, frac * max))}px`;
    }

    clamp() {
        if (!this.ball) return;
        const r = this.ball.getBoundingClientRect();
        const left = Math.max(8, Math.min(window.innerWidth - r.width - 8, r.left));
        const top = Math.max(8, Math.min(window.innerHeight - r.height - 8, r.top));
        this.ball.style.left = `${left}px`;
        this.ball.style.top = `${top}px`;
    }

    onPointerDown(ev) {
        if (ev.button !== 0) return;
        // 别让悬浮球抢走输入框焦点（否则光标会跳出去）
        ev.preventDefault();
        ev.stopPropagation();
        const r = this.ball.getBoundingClientRect();
        this.drag = { id: ev.pointerId, dx: ev.clientX - r.left, dy: ev.clientY - r.top, startX: ev.clientX, startY: ev.clientY };
        this.moved = false;
        this.ball.setPointerCapture?.(ev.pointerId);
        clearTimeout(this.longPressTimer);
        const coarse = this.isCoarse();
        this.longPressTimer = setTimeout(() => {
            if (this.moved) return;
            this.longPressTimer = null;
            this.drag = null;
            if (coarse) {
                // 触屏：长按球 = 按住说话（松开结束）
                this.holdActive = true;
                this.handlers.onHoldStart?.();
            } else {
                this.handlers.onOpenPanel?.();
            }
        }, coarse ? 380 : 700);
    }

    isCoarse() {
        try {
            return window.matchMedia?.('(pointer: coarse)')?.matches === true;
        } catch {
            return false;
        }
    }

    onPointerMove(ev) {
        if (!this.drag || ev.pointerId !== this.drag.id) return;
        const dist = Math.hypot(ev.clientX - this.drag.startX, ev.clientY - this.drag.startY);
        if (!this.moved && dist < 4) return;
        this.moved = true;
        clearTimeout(this.longPressTimer);
        this.longPressTimer = null;
        const size = this.ball.offsetWidth;
        const left = Math.max(4, Math.min(window.innerWidth - size - 4, ev.clientX - this.drag.dx));
        const top = Math.max(4, Math.min(window.innerHeight - size - 4, ev.clientY - this.drag.dy));
        this.ball.style.left = `${left}px`;
        this.ball.style.top = `${top}px`;
    }

    onPointerUp(ev) {
        if (this.holdActive) {
            this.holdActive = false;
            clearTimeout(this.longPressTimer);
            this.longPressTimer = null;
            this.drag = null;
            ev.stopPropagation();
            try { this.ball.releasePointerCapture?.(ev.pointerId); } catch { /* ignore */ }
            this.handlers.onHoldEnd?.();
            return;
        }
        if (!this.drag || ev.pointerId !== this.drag.id) return;
        clearTimeout(this.longPressTimer);
        this.longPressTimer = null;
        const wasClick = !this.moved;
        ev.stopPropagation();
        this.drag = null;
        try { this.ball.releasePointerCapture?.(ev.pointerId); } catch { /* ignore */ }
        if (wasClick) this.handlers.onToggle?.();
        else { this.savePosition(); this.positionQuick(); }
    }

    positionQuick() {
        if (!this.quick || !this.ball) return;
        const size = 30;
        const ballShown = this.ball.style.display !== 'none';
        if (ballShown) {
            const r = this.ball.getBoundingClientRect();
            let left = r.left - size - 8;
            if (left < 4) left = r.right + 8;
            const top = r.top + (r.height - size) / 2;
            this.quick.style.left = `${Math.max(4, Math.min(window.innerWidth - size - 4, left))}px`;
            this.quick.style.top = `${Math.max(4, Math.min(window.innerHeight - size - 4, top))}px`;
            return;
        }
        const maxX = Math.max(1, window.innerWidth - size - 8);
        const maxY = Math.max(1, window.innerHeight - size - 8);
        const left = Math.max(8, Math.min(maxX, (this.quickPos?.x ?? 0.9) * maxX));
        const top = Math.max(8, Math.min(maxY, (this.quickPos?.y ?? 0.68) * maxY));
        this.quick.style.left = `${left}px`;
        this.quick.style.top = `${top}px`;
    }

    onQuickPointerDown(ev) {
        if (ev.button !== 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        const r = this.quick.getBoundingClientRect();
        this.quickDrag = { id: ev.pointerId, dx: ev.clientX - r.left, dy: ev.clientY - r.top, sx: ev.clientX, sy: ev.clientY };
        this.quickMoved = false;
        try { this.quick.setPointerCapture?.(ev.pointerId); } catch { /* ignore */ }
    }

    onQuickPointerMove(ev) {
        if (!this.quickDrag || ev.pointerId !== this.quickDrag.id) return;
        const dist = Math.hypot(ev.clientX - this.quickDrag.sx, ev.clientY - this.quickDrag.sy);
        if (!this.quickMoved && dist < 4) return;
        this.quickMoved = true;
        const size = this.quick.offsetWidth || 30;
        const left = Math.max(4, Math.min(window.innerWidth - size - 4, ev.clientX - this.quickDrag.dx));
        const top = Math.max(4, Math.min(window.innerHeight - size - 4, ev.clientY - this.quickDrag.dy));
        this.quick.style.left = `${left}px`;
        this.quick.style.top = `${top}px`;
    }

    onQuickPointerUp(ev) {
        if (!this.quickDrag || ev.pointerId !== this.quickDrag.id) return;
        ev.stopPropagation();
        this.quickDrag = null;
        try { this.quick.releasePointerCapture?.(ev.pointerId); } catch { /* ignore */ }
        if (!this.quickMoved) return;
        const r = this.quick.getBoundingClientRect();
        const size = r.width || 30;
        const fx = r.left / Math.max(1, window.innerWidth - size);
        const fy = r.top / Math.max(1, window.innerHeight - size);
        this.quickPos = { x: Math.max(0, Math.min(1, fx)), y: Math.max(0, Math.min(1, fy)) };
        this.handlers.onQuickPosition?.(this.quickPos.x, this.quickPos.y);
    }

    savePosition() {
        const r = this.ball.getBoundingClientRect();
        const fx = r.left / Math.max(1, window.innerWidth - r.width);
        const fy = r.top / Math.max(1, window.innerHeight - r.height);
        this.handlers.onPosition?.(Math.max(0, Math.min(1, fx)), Math.max(0, Math.min(1, fy)));
    }

    setVisible(visible) {
        if (this.ball) this.ball.style.display = visible ? '' : 'none';
        // 「纠」按钮是独立悬浮窗，不跟着悬浮球一起显示/隐藏
        this.positionQuick();
    }

    setQuickVisible(visible) {
        this.quickEnabled = !!visible;
        if (!this.quick) return;
        this.quick.style.display = visible ? '' : 'none';
        if (visible) this.positionQuick();
    }

    hideAll() {
        if (this.ball) this.ball.style.display = 'none';
        if (this.quick) this.quick.style.display = 'none';
    }

    setState(state, hint = '') {
        this.state = state;
        if (this.ball) {
            this.ball.classList.toggle('vl-listening', state === 'listening');
            this.ball.classList.toggle('vl-processing', state === 'processing');
        }
        if (state === 'idle') {
            this.hideOverlay();
            return;
        }
        if (!this.overlay) this.createOverlay();
        this.overlay.classList.toggle('vl-processing', state === 'processing');
        this.overlayHint.textContent = hint || (state === 'listening' ? '正在听…' : '识别中…');
        this.overlay.classList.add('vl-show');
        this.overlayText.textContent = '';
    }

    createOverlay() {
        this.overlayText = h('div', { class: 'vl-overlay-text' });
        this.overlayHint = h('div', { class: 'vl-overlay-hint' });
        this.overlay = h('div', { class: 'vl-overlay' },
            h('div', { class: 'vl-wave' }, ...[0, 1, 2, 3, 4].map(i => h('span', { style: { animationDelay: `${i * 0.11}s` } }))),
            h('div', { class: 'vl-overlay-body' }, this.overlayText, this.overlayHint),
            h('button', { class: 'vl-overlay-cancel', title: '取消', onclick: () => this.handlers.onCancel?.() }, '取消'),
        );
        document.body.append(this.overlay);
    }

    setPartial(text) {
        if (!this.overlay) return;
        this.overlayText.textContent = text || '';
        this.overlayText.classList.toggle('vl-empty', !text);
    }

    hideOverlay() {
        this.overlay?.classList.remove('vl-show');
    }

    showResult({ text, raw, fixes, engine }) {
        this.hideResult();
        const fixList = (fixes || []).slice(0, 8);
        const card = h('div', { class: 'vl-result' },
            h('div', { class: 'vl-result-head' },
                h('span', { class: 'vl-result-title' }, fixes?.length ? `已插入 · 纠正 ${fixes.length} 处` : '已插入'),
                h('span', { class: 'vl-result-engine' }, engine === 'whisper' ? 'whisper' : '浏览器识别'),
            ),
            h('div', { class: 'vl-result-text' }, text.length > 220 ? text.slice(0, 220) + '…' : text),
            fixes?.length ? h('div', { class: 'vl-fixes' }, ...fixList.map(f =>
                h('span', { class: 'vl-fix' }, h('s', {}, f.from), '→', h('b', {}, f.to)))) : null,
            h('div', { class: 'vl-result-actions' },
                h('button', { class: 'vl-btn vl-btn-ghost', onclick: () => { this.handlers.onUndo?.(); this.hideResult(); } }, '撤销插入'),
                h('button', { class: 'vl-btn vl-btn-ghost', onclick: async () => { (await copyText(text)) ? toast('已复制', 'success', 1200) : toast('复制失败', 'warning'); } }, '复制'),
                raw && raw !== text ? h('button', { class: 'vl-btn vl-btn-ghost', title: '查看识别原文', onclick: () => toast(raw, 'info', 8000) }, '原文') : null,
                h('button', { class: 'vl-btn vl-btn-ghost', onclick: () => this.hideResult() }, '关闭'),
            ),
        );
        this.result = card;
        document.body.append(card);
        requestAnimationFrame(() => card.classList.add('vl-show'));
        this.resultTimer = setTimeout(() => this.hideResult(), 9000);
    }

    hideResult() {
        clearTimeout(this.resultTimer);
        this.resultTimer = null;
        if (!this.result) return;
        this.result.classList.remove('vl-show');
        const el = this.result;
        this.result = null;
        setTimeout(() => el.remove(), 250);
    }
}

function micSvg() {
    return `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 15.5a3.5 3.5 0 0 0 3.5-3.5V6a3.5 3.5 0 1 0-7 0v6a3.5 3.5 0 0 0 3.5 3.5z"/>
      <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0"/>
      <path d="M12 18v3"/>
    </svg>`;
}






