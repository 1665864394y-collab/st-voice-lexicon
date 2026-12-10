// 轻量 DOM 工具：建元素、提示、下载、选文件。
export function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class' || k === 'className') el.className = v;
        else if (k === 'dataset') Object.assign(el.dataset, v);
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'html') el.innerHTML = v;
        else if (k in el) el[k] = v;
        else el.setAttribute(k, v);
    }
    for (const child of children.flat(Infinity)) {
        if (child === null || child === undefined || child === false) continue;
        el.append(child.nodeType ? child : document.createTextNode(String(child)));
    }
    return el;
}

export function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

export function debounce(fn, ms = 250) {
    let timer = null;
    return (...args) => {
        clearTimeout(timer);
        timer = setTimeout(() => fn(...args), ms);
    };
}

let toastHost = null;

export function toast(message, type = 'info', timeOut = 3200) {
    const toastr = globalThis.toastr;
    if (toastr && typeof toastr[type] === 'function') {
        toastr[type](message, '语音输入·词库', { timeOut, extendedTimeOut: timeOut, closeButton: true });
        return;
    }
    if (!toastHost) {
        toastHost = h('div', { class: 'vl-toasts' });
        document.body.append(toastHost);
    }
    const item = h('div', { class: `vl-toast vl-toast-${type}` }, message);
    toastHost.append(item);
    requestAnimationFrame(() => item.classList.add('vl-show'));
    setTimeout(() => {
        item.classList.remove('vl-show');
        setTimeout(() => item.remove(), 300);
    }, timeOut);
}

export function downloadText(filename, text, mime = 'text/plain;charset=utf-8') {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: filename });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function pickFile(accept = '.txt,.csv,.json', multiple = false) {
    return new Promise(resolve => {
        const input = h('input', { type: 'file', accept, multiple, style: { display: 'none' } });
        document.body.append(input);
        input.addEventListener('change', () => {
            resolve(multiple ? [...input.files] : input.files?.[0] || null);
            input.remove();
        });
        input.click();
    });
}

export async function copyText(text) {
    try {
        await navigator.clipboard.writeText(String(text ?? ''));
        return true;
    } catch {
        return false;
    }
}

export function formatTime(ts) {
    const d = new Date(ts || Date.now());
    return d.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
