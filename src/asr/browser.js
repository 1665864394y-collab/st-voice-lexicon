// 浏览器内置语音识别（Web Speech API / Edge 云端）。
// 优点：零配置、免 key；缺点：不支持热词，专名要靠词库后纠错。

export function browserSupport() {
    return typeof (globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition) === 'function';
}

const ERROR_TEXT = {
    'not-allowed': '麦克风被拒绝：请在系统/应用里允许麦克风权限',
    'service-not-allowed': '浏览器语音服务被禁用',
    'audio-capture': '没有找到可用的麦克风',
    network: '浏览器语音服务连不上网（可能需要代理），可在设置里改用 whisper 接口',
    'no-speech': '没有听到声音',
    aborted: '识别被中断',
    'language-not-supported': '当前语言不被支持',
};

export class BrowserASR {
    constructor(opts = {}) {
        this.opts = opts;
        this.active = false;
        this.rec = null;
        this.finalText = '';
        this.interim = '';
        this.restarts = 0;
        this.startedAt = 0;
        this.endedResolve = null;
        this.stopRequested = false;
    }

    get name() {
        return 'browser';
    }

    emitFinal() {
        const text = this.finalText + this.interim;
        this.opts.onFinal?.(text);
    }

    create() {
        const SR = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
        const rec = new SR();
        rec.lang = this.opts.lang || 'zh-CN';
        rec.continuous = true;
        rec.interimResults = true;
        rec.maxAlternatives = 1;

        rec.onstart = () => {
            this.opts.onState?.('listening');
        };

        rec.onresult = ev => {
            let interim = '';
            for (let i = ev.resultIndex; i < ev.results.length; i++) {
                const result = ev.results[i];
                const transcript = result[0]?.transcript ?? '';
                if (result.isFinal) {
                    this.finalText += transcript;
                } else {
                    interim += transcript;
                }
            }
            this.interim = interim;
            this.opts.onPartial?.(this.finalText + this.interim);
        };

        rec.onerror = ev => {
            if (ev.error === 'no-speech' || ev.error === 'aborted') {
                if (!this.active) this.settle();
                return;
            }
            this.opts.onError?.(new Error(ERROR_TEXT[ev.error] || `语音识别错误：${ev.error}`), ev.error);
        };

        rec.onend = () => {
            this.rec = null;
            if (this.active && !this.stopRequested) {
                // 浏览器在静音几秒后会自己结束：还开着就续上
                this.restarts++;
                if (this.restarts > 120) {
                    this.opts.onError?.(new Error('语音识别反复中断，已停止'));
                    this.active = false;
                    this.settle();
                    return;
                }
                setTimeout(() => {
                    if (this.active && !this.rec) {
                        try {
                            this.rec = this.create();
                            this.rec.start();
                        } catch (err) {
                            this.opts.onError?.(err);
                        }
                    }
                }, 180);
                return;
            }
            this.settle();
        };
        return rec;
    }

    settle() {
        if (this.endedResolve) {
            const fn = this.endedResolve;
            this.endedResolve = null;
            fn();
        }
    }

    async start() {
        if (!browserSupport()) throw new Error('当前环境不支持浏览器语音识别，请改用 whisper 接口');
        if (this.active) return;
        this.active = true;
        this.stopRequested = false;
        this.finalText = '';
        this.interim = '';
        this.restarts = 0;
        this.startedAt = Date.now();
        this.rec = this.create();
        this.rec.start();
    }

    async stop() {
        if (!this.active) return this.finalText + this.interim;
        this.active = false;
        this.stopRequested = true;
        const ended = new Promise(resolve => {
            this.endedResolve = resolve;
            setTimeout(resolve, 1500);
        });
        try {
            this.rec?.stop();
        } catch {
            /* ignore */
        }
        await ended;
        this.rec = null;
        const text = (this.finalText + this.interim).trim();
        this.interim = '';
        return text;
    }

    abort() {
        this.active = false;
        this.stopRequested = true;
        try {
            this.rec?.abort();
        } catch {
            /* ignore */
        }
        this.rec = null;
        this.settle();
    }
}
