// 往酒馆输入框插入文本，并支持一次撤销。
const HISTORY_LIMIT = 20;

export class Inserter {
    constructor() {
        this.history = [];
    }

    textarea() {
        return document.querySelector('#send_textarea');
    }

    focus() {
        const ta = this.textarea();
        if (!ta) return false;
        ta.focus();
        return true;
    }

    /**
     * 在光标处插入文本。
     * @param {string} text
     * @param {{space?: boolean}} [opts]
     */
    insert(text, opts = {}) {
        const ta = this.textarea();
        if (!ta) throw new Error('找不到输入框 #send_textarea');
        const value = ta.value ?? '';
        let start;
        let end;
        // 录音期间焦点可能被悬浮球拿走；用开始前记下的光标位置，保证插在原来的地方
        const savedCaret = opts.caret;
        if (savedCaret && savedCaret.ta === ta && savedCaret.value === value) {
            start = savedCaret.start;
            end = savedCaret.end;
        } else {
            start = ta.selectionStart ?? value.length;
            end = ta.selectionEnd ?? start;
        }
        if (typeof start !== 'number' || start < 0) start = value.length;
        if (typeof end !== 'number' || end < start) end = start;

        let payload = text;
        if (opts.space !== false && start > 0) {
            const before = value[start - 1];
            const first = payload[0] || '';
            if (/[\p{L}\p{N}]/u.test(before) && /[\p{L}\p{N}]/u.test(first)) {
                // 中英文之间不硬塞空格，中文粘着更自然
                if (!/[\u3400-\u9fff]/.test(before) && !/[\u3400-\u9fff]/.test(first)) payload = ' ' + payload;
            }
        }

        const record = {
            valueBefore: value,
            selStart: start,
            selEnd: end,
            inserted: payload,
            at: Date.now(),
        };

        ta.value = value.slice(0, start) + payload + value.slice(end);
        const caret = start + payload.length;
        ta.setSelectionRange(caret, caret);
        ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: payload }));
        ta.dispatchEvent(new Event('change', { bubbles: true }));
        if (opts.keepFocus !== false) ta.focus();

        this.history.push(record);
        if (this.history.length > HISTORY_LIMIT) this.history.shift();
        return record;
    }

    /** 撤销最近一次插入（只在输入框内容没被改动时安全）。 */
    undo() {
        const record = this.history.pop();
        const ta = this.textarea();
        if (!record || !ta) return false;
        if (ta.value !== record.valueBefore.slice(0, record.selStart) + record.inserted + record.valueBefore.slice(record.selEnd)) {
            // 用户已经改过内容：退回到「删掉插入的那段」
            const caret = ta.selectionStart ?? ta.value.length;
            const expected = record.valueBefore.slice(0, record.selStart) + record.inserted;
            if (ta.value.startsWith(expected)) {
                const before = record.valueBefore.slice(0, record.selStart);
                const after = ta.value.slice(expected.length);
                ta.value = before + after;
                ta.setSelectionRange(before.length, before.length);
                ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
                return true;
            }
            return false;
        }
        ta.value = record.valueBefore;
        ta.setSelectionRange(record.selStart, record.selEnd);
        ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
        ta.focus();
        return true;
    }

    /** 用新文本替换最近一次插入（AI 精修回来时用）。 */
    replaceLast(text) {
        const record = this.history[this.history.length - 1];
        const ta = this.textarea();
        if (!record || !ta) return false;
        const caret = ta.selectionStart ?? ta.value.length;
        const end = caret;
        const begin = end - record.inserted.length;
        if (begin < 0 || ta.value.slice(begin, end) !== record.inserted) return false;
        ta.value = ta.value.slice(0, begin) + text + ta.value.slice(end);
        ta.setSelectionRange(begin + text.length, begin + text.length);
        ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: text }));
        record.inserted = text;
        return true;
    }
}

