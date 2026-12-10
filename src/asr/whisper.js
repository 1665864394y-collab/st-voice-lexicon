// 远端 / 本地 whisper 接口（OpenAI 兼容 or whisper.cpp server）。
// 一边录一边分段上传，做到「说话时就出字」；热词拼进 prompt，显著提升专名准确率。

const MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];

export function pickMimeType() {
    if (typeof MediaRecorder === 'undefined') return '';
    for (const mime of MIME_CANDIDATES) {
        try {
            if (MediaRecorder.isTypeSupported(mime)) return mime;
        } catch {
            /* ignore */
        }
    }
    return '';
}

export function normalizeEndpoint(baseUrl, protocol, model) {
    let base = String(baseUrl || '').trim().replace(/\/+$/, '');
    if (!base) return '';
    if (protocol === 'whispercpp') {
        if (/\/inference$/.test(base)) return base;
        return `${base}/inference`;
    }
    if (/\/audio\/transcriptions$/.test(base)) return base;
    if (/\/v1$/.test(base)) return `${base}/audio/transcriptions`;
    return `${base}/v1/audio/transcriptions`;
}

/** 生成 0.25 秒 440Hz 的测试音频（WAV），用于连接测试。 */
export function makeTestWav(seconds = 0.25, sampleRate = 16000) {
    const n = Math.floor(seconds * sampleRate);
    const bytes = new Uint8Array(44 + n * 2);
    const view = new DataView(bytes.buffer);
    const writeStr = (offset, str) => {
        for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + n * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) {
        const v = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.2;
        view.setInt16(44 + i * 2, Math.round(v * 32767), true);
    }
    return new Blob([bytes], { type: 'audio/wav' });
}

export class WhisperASR {
    constructor(opts = {}) {
        this.opts = opts;
        this.active = false;
        this.stream = null;
        this.recorder = null;
        this.buffer = [];
        this.queue = Promise.resolve();
        this.pending = 0;
        this.finalText = '';
        this.startedAt = 0;
        this.mime = pickMimeType();
        this.flushTimer = null;
        this.errors = [];
    }

    get name() {
        return 'whisper';
    }

    get endpoint() {
        return normalizeEndpoint(this.opts.baseUrl, this.opts.protocol, this.opts.model);
    }

    buildPrompt() {
        const hot = typeof this.opts.getHotwords === 'function' ? this.opts.getHotwords() : '';
        const tail = this.finalText.slice(-60);
        return [hot, tail].filter(Boolean).join(' ').slice(0, 900);
    }

    async transcribe(blob, { timeoutMs = 60000 } = {}) {
        const endpoint = this.endpoint;
        if (!endpoint) throw new Error('还没填 whisper 接口地址（设置 → 识别）');
        if (!blob || blob.size < 600) return '';

        const fd = new FormData();
        const ext = this.mime.includes('ogg') ? 'ogg' : 'webm';
        fd.append('file', new File([blob], `audio.${ext}`, { type: blob.type || 'audio/webm' }));
        if (this.opts.protocol === 'whispercpp') {
            fd.append('response_format', 'json');
            fd.append('temperature', '0');
            if (this.opts.lang) fd.append('language', this.opts.lang);
        } else {
            fd.append('model', this.opts.model || 'whisper-1');
            fd.append('language', this.opts.lang || 'zh');
            fd.append('response_format', 'json');
            fd.append('temperature', '0');
            fd.append('prompt', this.buildPrompt());
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const headers = {};
            if (this.opts.apiKey && this.opts.protocol !== 'whispercpp') headers.Authorization = `Bearer ${this.opts.apiKey}`;
            const res = await fetch(endpoint, { method: 'POST', body: fd, headers, signal: controller.signal });
            if (!res.ok) {
                const body = await res.text().catch(() => '');
                throw new Error(`接口返回 ${res.status}${body ? '：' + body.slice(0, 160) : ''}`);
            }
            const text = await res.text();
            let parsed = null;
            try {
                parsed = JSON.parse(text);
            } catch {
                return text.trim();
            }
            return String(parsed.text ?? parsed.result ?? parsed.transcription ?? '').trim();
        } catch (err) {
            if (err.name === 'AbortError') throw new Error('whisper 请求超时');
            if (err instanceof TypeError) throw new Error('连不上 whisper 接口（地址错/CORS/服务没开）');
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    async test() {
        const blob = makeTestWav();
        const t0 = performance.now();
        const text = await this.transcribe(blob, { timeoutMs: 30000 });
        return { ok: true, ms: Math.round(performance.now() - t0), text };
    }

    async start() {
        if (this.active) return;
        if (!this.endpoint) throw new Error('还没填 whisper 接口地址');
        this.active = true;
        this.finalText = '';
        this.buffer = [];
        this.pending = 0;
        this.errors = [];
        this.startedAt = Date.now();
        this.queue = Promise.resolve();

        this.stream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        });
        const options = this.mime ? { mimeType: this.mime, audioBitsPerSecond: 64000 } : { audioBitsPerSecond: 64000 };
        this.recorder = new MediaRecorder(this.stream, options);
        this.recorder.ondataavailable = ev => {
            if (ev.data && ev.data.size) this.buffer.push(ev.data);
        };
        this.recorder.onerror = ev => this.opts.onError?.(ev.error || new Error('录音失败'));
        this.recorder.start(1000);
        this.opts.onState?.('listening');

        const chunkMs = Math.max(1500, (Number(this.opts.chunkSec) || 3) * 1000);
        if (this.opts.stream !== false) {
            this.flushTimer = setInterval(() => this.flush(), chunkMs);
        }
    }

    flush() {
        if (!this.buffer.length) return;
        const blob = new Blob(this.buffer, { type: this.mime || 'audio/webm' });
        this.buffer = [];
        this.pending++;
        this.queue = this.queue
            .then(() => this.transcribe(blob))
            .then(text => {
                if (!text) return;
                if (!this.appendSegment(text)) return;
                this.opts.onFinal?.(this.finalText);
                this.opts.onPartial?.(this.finalText);
            })
            .catch(err => {
                this.errors.push(err.message);
                this.opts.onError?.(err);
            })
            .finally(() => {
                this.pending--;
            });
    }

    /** 拼接分段结果：去掉与已有尾部重叠的部分，避免同一句话被拼两遍。 */
    appendSegment(text) {
        const piece = String(text || '').trim();
        if (!piece) return false;
        if (!this.finalText) {
            this.finalText = piece;
            return true;
        }
        const tail = this.finalText;
        if (tail.endsWith(piece)) return false;
        const max = Math.min(Math.floor(piece.length / 2), 40);
        for (let k = max; k >= 2; k--) {
            if (tail.endsWith(piece.slice(0, k))) {
                this.finalText = tail + piece.slice(k);
                return true;
            }
        }
        this.finalText = tail + piece;
        return true;
    }

    async stop() {
        if (!this.active) return this.finalText.trim();
        this.active = false;
        if (this.flushTimer) clearInterval(this.flushTimer);
        this.flushTimer = null;

        const stopped = new Promise(resolve => {
            if (!this.recorder || this.recorder.state === 'inactive') return resolve();
            this.recorder.addEventListener('stop', () => resolve(), { once: true });
            try {
                this.recorder.stop();
            } catch {
                resolve();
            }
        });
        await stopped;
        this.flush();
        await this.queue.catch(() => {});
        try {
            this.stream?.getTracks().forEach(t => t.stop());
        } catch {
            /* ignore */
        }
        this.stream = null;
        this.recorder = null;
        return this.finalText.trim();
    }

    abort() {
        this.active = false;
        if (this.flushTimer) clearInterval(this.flushTimer);
        this.flushTimer = null;
        try {
            this.recorder?.stop();
        } catch {
            /* ignore */
        }
        try {
            this.stream?.getTracks().forEach(t => t.stop());
        } catch {
            /* ignore */
        }
        this.recorder = null;
        this.stream = null;
        this.buffer = [];
    }
}
