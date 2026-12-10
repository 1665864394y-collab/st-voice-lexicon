// 挂在酒馆「扩展」设置面板里的紧凑入口。
import { h, toast } from './dom.js';

export function mountSettingsSection(controller) {
    const settings = controller.settings;
    const host = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
    if (!host) return null;

    const status = h('div', { class: 'vl-drawer-status' });
    const refresh = () => {
        const n = controller.effective().length;
        status.textContent = `${n} 条生效词条 · 引擎：${controller.engineName()} · ${controller.state === 'idle' ? '空闲' : '录音中'}`;
    };

    const section = h('div', { class: 'vl-drawer', id: 'vl-settings-drawer' },
        h('div', { class: 'vl-drawer-head', onclick: () => section.classList.toggle('vl-open') },
            h('span', { class: 'vl-drawer-title' }, '🎙 语音输入 · 词库'),
            h('span', { class: 'vl-drawer-caret' }, '▾'),
        ),
        h('div', { class: 'vl-drawer-body' },
            h('label', { class: 'vl-check' },
                h('input', {
                    type: 'checkbox', checked: settings.enabled,
                    onchange: ev => {
                        settings.enabled = ev.target.checked;
                        controller.save();
                        controller.hud?.setVisible(settings.enabled && settings.trigger.floating !== false);
                        refresh();
                    },
                }),
                h('span', {}, '启用语音输入'),
            ),
            h('div', { class: 'vl-row' },
                h('select', {
                    class: 'vl-input vl-grow',
                    onchange: ev => { settings.engine = ev.target.value; controller.save(); refresh(); },
                },
                    h('option', { value: 'auto', selected: settings.engine === 'auto' }, '自动选择引擎'),
                    h('option', { value: 'browser', selected: settings.engine === 'browser' }, '浏览器识别'),
                    h('option', { value: 'whisper', selected: settings.engine === 'whisper' }, 'Whisper 接口'),
                ),
                h('button', { class: 'vl-btn vl-primary', onclick: () => controller.panel.open('lexicon') }, '打开面板'),
            ),
            h('div', { class: 'vl-row' },
                h('button', { class: 'vl-btn', onclick: () => controller.panel.open('generate') }, '从角色卡生成词库'),
                h('button', { class: 'vl-btn', onclick: () => controller.startFromPanel() }, '试说一句'),
                h('button', { class: 'vl-btn', onclick: () => controller.panel?.correctInput() }, '纠错输入框'),
            ),
            status,
        ),
    );
    host.append(section);
    controller.onStatusChange = refresh;
    refresh();
    return section;
}

