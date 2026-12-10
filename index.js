// ST-Ghostwrite Extension
// 대필 입력 및 실행 확장 프로그램
// ─────────────────────────────────────────────────────

import {
    eventSource,
    event_types,
    saveSettingsDebounced,
    getRequestHeaders,
} from '../../../../script.js';

import { extension_settings, getContext } from '../../../extensions.js';
import { getSortedEntries, loadWorldInfo } from '../../../world-info.js';
import { callGenericPopup, POPUP_TYPE } from '../../../popup.js';

const MODULE_NAME = 'ST-ghostwrite';

// ── Default instruction template ──────────────────────
const DEFAULT_INSTRUCTION_TEMPLATE = `You are {{user}}. Next story development: [대필]`;
const MAX_HISTORY_LIMIT = 50;

// ── Default Settings ──────────────────────────────────
const defaultSettings = {
    enabled: true,
    // Generation mode: true = 메인 API 모델(현재 연결), false = 실리태번 연결 프로필 사용
    useMainApi: true,
    // 연결 프로필 ID (useMainApi가 false일 때 사용)
    connectionProfile: '',
    // 대필 완료 시 알림음 재생 여부 (ST-Customizer 연동)
    playNotificationSound: true,
    // 메시지를 보내면 대필 칸 자동으로 닫기
    closeOnSend: false,
    // Instruction template
    instructionTemplate: DEFAULT_INSTRUCTION_TEMPLATE,
    // Template presets { name: templateString }
    templatePresets: { 'Default': DEFAULT_INSTRUCTION_TEMPLATE },
    // 지금 선택된 프리셋 이름 ('' = 사용자 지정)
    activeTemplatePreset: 'Default',
    // 대필 언어: '' = 설정 안 함, 'ko' | 'en' | 'ja', 'custom' = 직접 입력
    outputLanguage: '',
    outputLanguageCustom: '',
    // 결과가 비어 오면(검열 등) 자동으로 다시 요청하는 횟수
    retryCount: 0,
    // History
    inputHistory: [],
    // 대필 결과 기록 [{ at, char, input, text }] (최근 것이 앞)
    resultHistory: [],
    maxHistory: 30,
    // Extensions to exclude during ghostwrite (by extension folder name)
    excludedExtensions: [],
    // World Info exclusion: entire books or specific entries
    excludedWIBooks: [],       // ['bookName1', 'bookName2']
    excludedWIEntries: [],     // [{ world: 'bookName', uid: 0 }, ...]
    // 대필 입력 내용도 월드인포 키워드 스캔에 포함
    scanInputForWI: true,
    // 대필할 때만 넣는 어시스턴트 프리필 (Chat Completion 전용)
    prefillEnabled: false,
    prefillPrompt: '',
    prefillDepth: 0,   // 0: 프롬프트 맨 끝, N: 끝에서 N번째 위치
    // Persist active draft input
    draftInput: '',
    // 설정 패널에서 펼쳐 둔 섹션
    openSections: { model: true, template: true },
};

// ── State ─────────────────────────────────────────────
let panelVisible = false;
let isGenerating = false;

// ── Settings Management ───────────────────────────────
/** 기본값 채우기를 마친 설정 객체 (같은 객체면 다시 검사하지 않음) */
let settingsChecked = null;

function getSettings() {
    if (!extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = JSON.parse(JSON.stringify(defaultSettings));
    }
    const s = extension_settings[MODULE_NAME];
    if (s === settingsChecked) return s;
    settingsChecked = s;
    wiExclusionIndex = null;
    for (const key of Object.keys(defaultSettings)) {
        if (s[key] === undefined || s[key] === null) {
            // Deep clone arrays/objects so they aren't shared with defaults
            const def = defaultSettings[key];
            s[key] = (typeof def === 'object' && def !== null) ? JSON.parse(JSON.stringify(def)) : def;
        }
    }
    return s;
}

function saveSettings() {
    saveSettingsDebounced();
}

// ── Utility ───────────────────────────────────────────
function escapeHtml(str) {
    const div = document.createElement('div');
    div.appendChild(document.createTextNode(str));
    return div.innerHTML;
}

function escapeAttr(str) {
    return escapeHtml(String(str ?? '')).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function normalizeId(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/^third-party\//, '')
        .replace(/^st[-_]/, '')
        .replace(/[\s._-]+/g, '');
}

// ══════════════════════════════════════════════════════
//  EXTENSION PROMPT EXCLUSION
// ══════════════════════════════════════════════════════

const GW_PROMPT_KEY = 'ST-ghostwrite_instructions';
const SCRIPT_INJECT_PREFIX = 'script_inject_';

// SillyTavern 기본 기능이 넣는 프롬프트 (항상 목록에 표시)
const BUILTIN_PROMPTS = [
    { id: '1_memory', label: '요약 (Summarize)', aliases: ['memory'] },
    { id: '2_floating_prompt', label: '작가 노트 (Author\'s Note)', aliases: ['note'] },
    { id: 'DEPTH_PROMPT', label: '캐릭터 노트 (Character\'s Note)' },
    { id: '3_vectors', label: '벡터 저장소 · 채팅', aliases: ['vectors'] },
    { id: '4_vectors_data_bank', label: '벡터 저장소 · 데이터 뱅크' },
];

// 감지됐을 때만 목록에 표시하는 기본 기능 프롬프트
const OPTIONAL_BUILTINS = {
    PERSONA_DESCRIPTION: '페르소나 설명',
};

// 월드인포 자체 / 내부용 키 — 확장 목록에는 숨김 (월드인포는 아래 월드인포 섹션에서 관리)
function isHiddenPromptKey(key) {
    return key === GW_PROMPT_KEY
        || key === `${SCRIPT_INJECT_PREFIX}ghostwrite_instructions`
        || key === '__STORY_STRING__'
        || key === 'QUIET_PROMPT'
        || key.startsWith('customDepthWI')
        || key.startsWith('customWIOutlet_');
}

/** 저장된 제외 ID가 런타임 프롬프트 키에 해당하는지 (정확히 일치만 허용) */
/**
 * 프롬프트를 넣는 방식이 특이해서 따로 다루는 확장. 키는 extension_settings 이름.
 * - label: 목록에 보일 이름
 * - keys: 이 확장이 extensionPrompts 에 쓰는 키인지 (목록에서 하나로 묶고 함께 가린다)
 * - switches: CHAT_COMPLETION_PROMPT_READY 에서 직접 끼워 넣는 확장이 확인하는 값. 대필하는 동안만 false 로 둔다.
 *   확장 전체를 끄는 값은 피한다(꺼지고 켜질 때 알림을 띄우는 확장이 있다).
 */
const PROMPT_OWNERS = {
    // 전개지시M: extensionEnabled 가 꺼져 있으면 주입·월드인포 검사용 프롬프트를 모두 건너뛴다. 꺼질 때 알림 없음.
    'Direction-Manager-DB': {
        label: '🪄전개지시M',
        keys: k => k.startsWith('Direction-Manager-DB-') || k.startsWith('Direction-Manager-DB::'),
        switches: [['extensionEnabled']],
        // 칸마다 따로 끼워 넣고, 지시문 틀(directionPrompt)이 빈 칸은 건너뛴다.
        // '::' 가 들어간 ID 는 실제 프롬프트 키가 아니라 칸을 가리키는 가상 ID.
        subs: {
            'Direction-Manager-DB::global': '📜 규칙',
            'Direction-Manager-DB::au': '🌐 AU',
            'Direction-Manager-DB::char': '🎭 캐릭터',
            'Direction-Manager-DB::plotMain': '📖 큰 줄거리',
            'Direction-Manager-DB::plotNext': '🎬 작은 줄거리',
            'Direction-Manager-DB::chat': '🗨️ 채팅',
            'Direction-Manager-DB-wi-scan': '월드인포 검사용',
        },
        subSwitches: Object.fromEntries(['global', 'au', 'char', 'plotMain', 'plotNext', 'chat']
            .map(scope => [`Direction-Manager-DB::${scope}`, [{ path: ['directionPrompt', scope], off: '' }]])),
        // 예전에는 이 키만 목록에 보여서 확장 전체를 빼려고 고른 것이므로 확장 항목으로 바꾼다
        legacyWhole: ['Direction-Manager-DB-wi-scan'],
        note: '칸을 고르면 그 칸의 전개 지시만 빠집니다. 월드인포 검사용은 키워드로 월드인포를 켜는 데만 쓰이는 사본입니다.',
    },
    // 레모나 도우미: 캐해(insight) 블록·사고 지침 줄, MVU 규칙·출력 형식, 반복 끊기 메모.
    // enabled 를 끄면 "껐어요" 알림이 뜨므로 기능별 스위치만 끈다.
    'lemona_companion': {
        label: '🍋 레모나 도우미',
        keys: k => k.startsWith('lemona_'),
        switches: [['insight_enabled'], ['mvu_enabled'], ['repeat_enabled']],
        subs: {
            lemona_insight: '캐해',
            lemona_mvu_rules: 'MVU 규칙',
            lemona_mvu_format: 'MVU 출력 형식',
            lemona_breaker: '반복 끊기',
        },
        note: '세부 항목은 그 프롬프트만 빠집니다. 레모나 프리셋에 직접 끼워 넣는 캐해 블록과 MVU 줄은 전체를 체크해야 빠집니다.',
    },
    // 코끼리를 생각하지마: 핵심 기억·현재 상태·관련 옛 기억 (long_memory_main/anchor/recall)
    'long_memory': {
        label: '🐘 코끼리를 생각하지마',
        keys: k => k.startsWith('long_memory_'),
        subs: {
            long_memory_main: '핵심 기억',
            long_memory_anchor: '현재 상태',
            long_memory_recall: '관련 옛 기억',
        },
    },
    // 캐릭터 에셋: 이미지 출력 지침 (setExtensionPrompt)
    'character-assets': {
        label: '캐릭터 에셋',
        keys: k => k === 'character_assets_image_prompt',
    },
};

/** 이 키를 쓰는 PROMPT_OWNERS 이름 (확장 이름 자체는 제외) */
function promptOwnerOfKey(key) {
    return Object.keys(PROMPT_OWNERS).find(name => key !== name && PROMPT_OWNERS[name].keys?.(key)) || null;
}

/** 설치되어 있는(설정이 있는) PROMPT_OWNERS 이름 */
function installedPromptOwners() {
    return Object.keys(PROMPT_OWNERS).filter(name => extension_settings?.[name] && typeof extension_settings[name] === 'object');
}

/** 제외 대상 확장의 이벤트 주입 스위치 { obj, prop } 목록 */
/**
 * 제외 항목(확장 이름 또는 세부 항목 ID)을 대필하는 동안 끄기 위해 바꿀 값 목록.
 * @returns {{obj: object, prop: string, off: unknown}[]}
 */
function getInjectionSwitches(id) {
    const switches = [];
    const resolve = (conf, spec) => {
        const { path, off = false } = Array.isArray(spec) ? { path: spec } : spec;
        let obj = conf;
        for (const part of path.slice(0, -1)) obj = obj?.[part];
        const prop = path[path.length - 1];
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
        // 켜기/끄기 값은 boolean 일 때만 건드린다
        if (off === false && typeof obj[prop] !== 'boolean') return;
        switches.push({ obj, prop, off });
    };

    const owner = promptOwnerOfKey(id);
    if (owner) {
        const conf = extension_settings?.[owner];
        if (conf && typeof conf === 'object') for (const spec of PROMPT_OWNERS[owner].subSwitches?.[id] || []) resolve(conf, spec);
        return switches;
    }

    const conf = extension_settings?.[id];
    if (!conf || typeof conf !== 'object') return switches;
    if (conf.promptInjection && typeof conf.promptInjection === 'object' && conf.promptInjection.enabled !== undefined) {
        switches.push({ obj: conf.promptInjection, prop: 'enabled', off: false });
    }
    for (const spec of PROMPT_OWNERS[id]?.switches || []) resolve(conf, spec);
    return switches;
}

/**
 * 값을 잠깐 바꾸고 복원 함수를 돌려준다.
 * 바꾼 동안 다른 곳에서 설정을 저장해도(JSON.stringify) 원래 값이 저장되도록 toJSON 을 잠깐 달아 둔다.
 * 그래서 대필 중에 브라우저가 닫혀도 바꾼 값(빈 지시문 틀 등)이 남지 않는다.
 * @param {{obj: object, prop: string, off: unknown}[]} switches
 * @returns {() => void}
 */
function applyInjectionSwitches(switches) {
    /** @type {Map<object, Map<string, {had: boolean, value: unknown}>>} */
    const saved = new Map();
    for (const { obj, prop, off } of switches) {
        let props = saved.get(obj);
        if (!props) saved.set(obj, props = new Map());
        if (!props.has(prop)) props.set(prop, { had: Object.prototype.hasOwnProperty.call(obj, prop), value: obj[prop] });
        obj[prop] = off;
    }

    const guarded = [];
    for (const [obj, props] of saved) {
        if (Object.prototype.hasOwnProperty.call(obj, 'toJSON')) continue;
        try {
            Object.defineProperty(obj, 'toJSON', {
                configurable: true,
                enumerable: false,
                writable: true,
                value() {
                    const copy = { ...this };
                    for (const [prop, { had, value }] of props) {
                        if (had) copy[prop] = value;
                        else delete copy[prop];
                    }
                    return copy;
                },
            });
            guarded.push(obj);
        } catch (_) { /* 고정된 객체 등 */ }
    }

    return () => {
        for (const obj of guarded) {
            try { delete obj.toJSON; } catch (_) { /* ignore */ }
        }
        for (const [obj, props] of saved) {
            for (const [prop, { had, value }] of props) {
                try {
                    if (had) obj[prop] = value;
                    else delete obj[prop];
                } catch (e) {
                    console.warn('[ST-ghostwrite] Injection switch restore failed', e);
                }
            }
        }
    };
}

function promptIdMatchesKey(id, key) {
    if (id === key) return true;
    if (id === 'DEPTH_PROMPT') return /^DEPTH_PROMPT_\d+$/.test(key);
    // 특이한 확장이 쓰는 프롬프트 키 (예: Direction-Manager-DB-wi-scan, lemona_insight)
    if (PROMPT_OWNERS[id]?.keys?.(key)) return true;
    return false;
}

function classifyPromptId(id) {
    const builtin = BUILTIN_PROMPTS.find(b => b.id === id);
    if (builtin) return { kind: 'builtin', label: builtin.label };
    if (OPTIONAL_BUILTINS[id]) return { kind: 'builtin', label: OPTIONAL_BUILTINS[id] };
    if (id.startsWith(SCRIPT_INJECT_PREFIX)) return { kind: 'inject', label: id.slice(SCRIPT_INJECT_PREFIX.length) };
    if (PROMPT_OWNERS[id]) return { kind: 'extension', label: PROMPT_OWNERS[id].label };
    return { kind: 'extension', label: extensionDisplayNames.get(normalizeId(id)) || id };
}

// 확장 폴더명 → manifest display_name (정규화된 키)
const extensionDisplayNames = new Map();
let extensionFolderList = null;

async function resolveExtensionDisplayNames(ids) {
    try {
        if (!extensionFolderList) {
            const res = await fetch('/api/extensions/discover', { headers: getRequestHeaders() });
            extensionFolderList = res.ok ? await res.json() : [];
        }
        const wanted = new Set(ids.map(normalizeId).filter(n => n && !extensionDisplayNames.has(n)));
        const jobs = [];
        for (const ext of extensionFolderList) {
            const folder = String(ext?.name || '');
            const norm = normalizeId(folder);
            if (!wanted.has(norm)) continue;
            wanted.delete(norm);
            jobs.push(fetch(`/scripts/extensions/${folder.split('/').map(encodeURIComponent).join('/')}/manifest.json`)
                .then(r => (r.ok ? r.json() : null))
                .then(m => { extensionDisplayNames.set(norm, m?.display_name ? String(m.display_name) : ''); })
                .catch(() => { extensionDisplayNames.set(norm, ''); }));
        }
        await Promise.all(jobs);
        // 폴더를 못 찾은 ID 도 기록해 두어 새로고침할 때마다 다시 찾지 않는다
        for (const n of wanted) extensionDisplayNames.set(n, '');
    } catch (e) {
        console.debug('[ST-ghostwrite] Could not resolve extension names', e);
    }
}

/**
 * 제외 목록 후보 수집.
 * @returns {{id:string,label:string,kind:'builtin'|'extension'|'inject',detected:boolean}[]}
 */
function collectPromptCandidates() {
    const s = getSettings();
    const prompts = getContext().extensionPrompts || {};
    const runtimeKeys = Object.keys(prompts);
    const items = new Map();
    const add = (id, detected) => {
        if (!id || isHiddenPromptKey(id)) return;
        const prev = items.get(id);
        if (prev) {
            prev.detected = prev.detected || detected;
            return;
        }
        items.set(id, { id, ...classifyPromptId(id), detected });
    };

    for (const b of BUILTIN_PROMPTS) {
        add(b.id, runtimeKeys.some(k => promptIdMatchesKey(b.id, k) && prompts[k]?.value));
    }
    const injectorIds = installedPromptOwners();
    for (const key of runtimeKeys) {
        if (BUILTIN_PROMPTS.some(b => promptIdMatchesKey(b.id, key))) continue;
        // 보조 프롬프트는 확장 항목 하나로 묶는다
        if (injectorIds.some(id => promptIdMatchesKey(id, key))) continue;
        add(key, true);
    }
    // 이벤트로 직접 프롬프트를 끼워넣는 확장 (AutoPic 등: promptInjection 설정 보유, 전개지시M 등: PROMPT_OWNERS)
    for (const [name, conf] of Object.entries(extension_settings)) {
        if (name === MODULE_NAME) continue;
        if (conf && typeof conf === 'object' && conf.promptInjection && typeof conf.promptInjection === 'object') {
            add(name, true);
        }
    }
    for (const name of injectorIds) add(name, true);
    for (const raw of s.excludedExtensions || []) {
        const id = String(raw);
        const owner = promptOwnerOfKey(id);
        // 세부 항목은 확장 항목 아래에 붙인다
        add(owner || id, false);
    }

    // 세부 항목: 알려진 키 + 지금 있는 키 + 골라 둔 키
    for (const item of items.values()) {
        const conf = PROMPT_OWNERS[item.id];
        if (!conf) continue;
        const subs = new Map();
        for (const [key, label] of Object.entries(conf.subs || {})) subs.set(key, { id: key, label, detected: false });
        for (const key of runtimeKeys) {
            if (promptOwnerOfKey(key) !== item.id) continue;
            const sub = subs.get(key) || { id: key, label: key, detected: false };
            sub.detected = true;
            subs.set(key, sub);
        }
        for (const raw of s.excludedExtensions || []) {
            const id = String(raw);
            if (promptOwnerOfKey(id) === item.id && !subs.has(id)) subs.set(id, { id, label: id, detected: false });
        }
        if (subs.size >= 2) item.subs = Array.from(subs.values());
    }

    return Array.from(items.values());
}

/** 현재 런타임 프롬프트 중 제외 대상 키 목록 (+ 아직 없지만 생성 중 만들어질 수 있는 키) */
function getExcludedPromptKeys(settings, ctx) {
    const selected = (settings.excludedExtensions || []).map(String).filter(Boolean);
    const keys = new Set();
    for (const key of Object.keys(ctx?.extensionPrompts || {})) {
        if (selected.some(id => promptIdMatchesKey(id, key))) keys.add(key);
    }
    // '::' 가 들어간 가상 ID(칸 단위 제외)는 프롬프트 키가 아니다
    for (const id of selected) if (!id.includes('::')) keys.add(id);
    return Array.from(keys);
}

/**
 * 생성하는 동안 지정한 확장 프롬프트를 숨긴다.
 * 작가 노트처럼 생성 도중에 다시 쓰여지는 프롬프트도 확실히 가리기 위해
 * extensionPrompts의 해당 키를 열거되지 않는 accessor로 바꿔 둔다.
 * (생성 도중 새로 써지는 값은 보관했다가 복원 시 그대로 돌려놓음)
 * @returns {() => void} 복원 함수
 */
function hideExtensionPrompts(keys) {
    const prompts = getContext().extensionPrompts;
    if (!prompts) return () => { };
    const restorers = [];

    for (const key of keys) {
        const existing = Object.getOwnPropertyDescriptor(prompts, key);
        if (existing && existing.get) continue; // 이미 숨김 처리됨
        const holder = { value: prompts[key] };
        Object.defineProperty(prompts, key, {
            configurable: true,
            enumerable: false,
            get() { return holder.value ? { ...holder.value, value: '' } : holder.value; },
            set(v) { holder.value = v; },
        });
        restorers.push(() => {
            const desc = Object.getOwnPropertyDescriptor(prompts, key);
            if (!desc || !desc.get) return;
            delete prompts[key];
            if (holder.value !== undefined) prompts[key] = holder.value;
        });
    }

    return () => {
        for (const restore of restorers) {
            try { restore(); } catch (e) { console.warn('[ST-ghostwrite] Prompt restore failed', e); }
        }
    };
}

// ══════════════════════════════════════════════════════
//  WORLD INFO EXCLUSION
// ══════════════════════════════════════════════════════

function normalizeWIEntryKey(world, uid) {
    return `${String(world || '')}::${String(uid)}`;
}

function normalizeExcludedWIEntries(entries) {
    const result = [];
    const seen = new Set();

    for (const item of Array.isArray(entries) ? entries : []) {
        const world = String(item?.world || '').trim();
        const uid = Number(item?.uid);
        if (!world || !Number.isFinite(uid)) continue;
        const key = normalizeWIEntryKey(world, uid);
        if (seen.has(key)) continue;
        seen.add(key);
        result.push({ world, uid });
    }

    return result;
}

/**
 * 제외 목록 조회용 색인. 항목마다 배열을 훑지 않도록 Set 으로 만들어 두고,
 * 제외 목록이 바뀔 때(invalidateWIExclusionIndex) 다시 만든다.
 * @type {{books: Set<string>, entries: Set<string>, perBook: Map<string, number>} | null}
 */
let wiExclusionIndex = null;

function invalidateWIExclusionIndex() {
    wiExclusionIndex = null;
}

function getWIExclusionIndex() {
    if (wiExclusionIndex) return wiExclusionIndex;
    const s = getSettings();
    const books = new Set((s.excludedWIBooks || []).map(String));
    const entries = new Set();
    const perBook = new Map();
    for (const e of s.excludedWIEntries || []) {
        const key = normalizeWIEntryKey(e?.world, Number(e?.uid));
        if (entries.has(key)) continue;
        entries.add(key);
        perBook.set(String(e.world), (perBook.get(String(e.world)) || 0) + 1);
    }
    wiExclusionIndex = { books, entries, perBook };
    return wiExclusionIndex;
}

function isWIBookExcluded(book) {
    return getWIExclusionIndex().books.has(String(book));
}

function isWIEntryExcluded(book, uid) {
    return getWIExclusionIndex().entries.has(normalizeWIEntryKey(book, Number(uid)));
}

function setWIBookExcluded(book, excluded) {
    const s = getSettings();
    s.excludedWIBooks = (s.excludedWIBooks || []).filter(b => b !== book);
    if (excluded) s.excludedWIBooks.push(book);
    invalidateWIExclusionIndex();
    saveSettings();
}

function setWIEntryExcluded(book, uid, excluded) {
    const s = getSettings();
    uid = Number(uid);
    s.excludedWIEntries = (s.excludedWIEntries || []).filter(e => !(e.world === book && Number(e.uid) === uid));
    if (excluded) s.excludedWIEntries.push({ world: book, uid });
    invalidateWIExclusionIndex();
    saveSettings();
}

/**
 * 예전에 확장의 개별 프롬프트 키를 골라 둔 설정 정리 (한 번만 실행).
 * - 세부 항목이 없는 확장(예: Direction-Manager-DB-wi-scan): 확장 항목으로 바꾼다.
 * - 세부 항목이 있는 확장: 알려진 키를 전부 골라 뒀을 때만 확장 항목으로 합치고, 일부만 골랐으면 그대로 둔다.
 */
function mergeInjectorSubKeys(s) {
    if ((s.promptOwnerMerge || 0) >= 1) return;
    const list = (Array.isArray(s.excludedExtensions) ? s.excludedExtensions : []).map(String);
    const result = [];
    for (const id of list) {
        const owner = promptOwnerOfKey(id);
        const subs = owner ? Object.keys(PROMPT_OWNERS[owner].subs || {}) : [];
        const conf = owner ? PROMPT_OWNERS[owner] : null;
        const mergeAll = owner && (!subs.length || conf.legacyWhole?.includes(id)
            || subs.filter(k => !k.includes('::')).every(k => list.includes(k)));
        const next = mergeAll ? owner : id;
        if (!result.includes(next)) result.push(next);
    }
    s.excludedExtensions = result;
    s.promptOwnerMerge = 1;
    saveSettings();
}

/** 구버전 설정 자동 정리 (한 번만 실행) */
function migrateSettings() {
    const s = getSettings();
    mergeInjectorSubKeys(s);
    const version = s.exclusionVersion || 0;
    if (version >= 4) return;
    if (version < 3) migrateExclusions(s);

    // v4: 프리셋 선택 상태를 명시적으로 저장
    if (!s.templatePresets || typeof s.templatePresets !== 'object' || !Object.keys(s.templatePresets).length) {
        s.templatePresets = { 'Default': DEFAULT_INSTRUCTION_TEMPLATE };
    }
    s.activeTemplatePreset = Object.keys(s.templatePresets).find(k => s.templatePresets[k] === s.instructionTemplate) || '';
    s.maxHistory = Math.min(Math.max(parseInt(s.maxHistory, 10) || defaultSettings.maxHistory, 1), MAX_HISTORY_LIMIT);

    s.exclusionVersion = 4;
    saveSettings();
}

function migrateExclusions(s) {
    const aliasMap = new Map();
    for (const b of BUILTIN_PROMPTS) for (const a of b.aliases || []) aliasMap.set(a, b.id);

    const ext = [];
    for (const raw of Array.isArray(s.excludedExtensions) ? s.excludedExtensions : []) {
        const id = aliasMap.get(String(raw || '').trim()) || String(raw || '').trim();
        if (id && !ext.includes(id)) ext.push(id);
    }
    s.excludedExtensions = ext;
    s.excludedWIBooks = Array.from(new Set((s.excludedWIBooks || []).map(b => String(b || '').trim()).filter(Boolean)));
    s.excludedWIEntries = normalizeExcludedWIEntries(s.excludedWIEntries);
    invalidateWIExclusionIndex();
}

function shouldExcludeWIEntry(entry, excludedBooks, excludedEntryKeys) {
    if (!entry || typeof entry !== 'object') return false;
    if (excludedBooks.has(String(entry.world || ''))) return true;
    return excludedEntryKeys.has(normalizeWIEntryKey(entry.world, entry.uid));
}

function filterWIEntriesInPlace(entries, excludedBooks, excludedEntryKeys) {
    if (!Array.isArray(entries) || entries.length === 0) return;
    for (let i = entries.length - 1; i >= 0; i--) {
        if (shouldExcludeWIEntry(entries[i], excludedBooks, excludedEntryKeys)) {
            entries.splice(i, 1);
        }
    }
}

function createWILoadFilterHandler(settings, stateRef = { active: true }) {
    const excludedBooks = new Set((settings.excludedWIBooks || []).map(String));
    const excludedEntryKeys = new Set(
        (settings.excludedWIEntries || []).map(e => normalizeWIEntryKey(e?.world, e?.uid)),
    );

    return function onWILoaded(payload) {
        if (!stateRef.active) return;
        if (!payload || (!excludedBooks.size && !excludedEntryKeys.size)) return;
        filterWIEntriesInPlace(payload.globalLore, excludedBooks, excludedEntryKeys);
        filterWIEntriesInPlace(payload.characterLore, excludedBooks, excludedEntryKeys);
        filterWIEntriesInPlace(payload.chatLore, excludedBooks, excludedEntryKeys);
        filterWIEntriesInPlace(payload.personaLore, excludedBooks, excludedEntryKeys);
    };
}

// ══════════════════════════════════════════════════════
//  CONNECTION PROFILE SWAP HELPER
// ══════════════════════════════════════════════════════

/**
 * Temporarily switch connection to the selected Connection Profile,
 * run main impersonate pipeline, then restore the previous connection.
 * @param {string} targetProfileId - Connection profile ID to switch to
 * @returns {Promise<Function>} - Async function to restore the previous state
 */
async function swapConnectionProfile(targetProfileId) {
    const ctx = getContext();
    const profiles = getConnectionProfiles();
    const targetProfile = profiles.find(p => p.id === targetProfileId);

    if (!targetProfile) {
        throw new Error(`연결 프로필을 찾을 수 없습니다 (ID: ${targetProfileId})`);
    }

    const originalProfileId = extension_settings?.connectionManager?.selectedProfile || null;
    const originalProfile = profiles.find(p => p.id === originalProfileId) || null;

    // If the target profile is already active, no need to swap or restore
    if (originalProfileId === targetProfileId) {
        return async () => { };
    }

    // If no profile was originally selected (custom settings), snapshot current settings
    let fallbackSnapshot = null;
    if (!originalProfile) {
        try {
            fallbackSnapshot = {
                chatCompletionSettings: JSON.parse(JSON.stringify(ctx.chatCompletionSettings || {})),
            };
        } catch (e) {
            console.warn('[ST-ghostwrite] Failed to snapshot fallback settings:', e);
        }
    }

    console.info(`[ST-ghostwrite] Switching connection profile to: "${targetProfile.name}"`);

    // Switch profile using SillyTavern's /profile slash command
    try {
        await ctx.executeSlashCommandsWithOptions(`/profile await=true "${targetProfile.name.replace(/"/g, '\\"')}"`, {
            handleParserErrors: true,
            handleExecutionErrors: false,
        });
    } catch (err) {
        console.error('[ST-ghostwrite] Failed to switch profile:', err);
        throw new Error(`연결 프로필("${targetProfile.name}") 전환 실패: ${err.message || err}`);
    }

    // Return restore function
    return async function restore() {
        console.info('[ST-ghostwrite] Restoring previous connection state...');
        try {
            if (originalProfile) {
                // Restore original profile
                await ctx.executeSlashCommandsWithOptions(`/profile await=true "${originalProfile.name.replace(/"/g, '\\"')}"`, {
                    handleParserErrors: true,
                    handleExecutionErrors: false,
                });
            } else {
                // Restore <None> profile selection and cached settings
                try {
                    await ctx.executeSlashCommandsWithOptions(`/profile await=true "<None>"`, {
                        handleParserErrors: true,
                        handleExecutionErrors: false,
                    });
                } catch (_) { }

                if (fallbackSnapshot?.chatCompletionSettings && ctx.chatCompletionSettings) {
                    for (const key of Object.keys(ctx.chatCompletionSettings)) {
                        if (!Object.prototype.hasOwnProperty.call(fallbackSnapshot.chatCompletionSettings, key)) {
                            delete ctx.chatCompletionSettings[key];
                        }
                    }
                    Object.assign(ctx.chatCompletionSettings, fallbackSnapshot.chatCompletionSettings);
                }
            }
            saveSettingsDebounced();
        } catch (err) {
            console.warn('[ST-ghostwrite] Connection restore failed:', err);
        }
    };
}

// ══════════════════════════════════════════════════════
//  GHOSTWRITE GENERATION
// ══════════════════════════════════════════════════════

/** 중지 버튼을 눌렀는지 (복원이 끝날 때까지 isGenerating 은 유지) */
let cancelRequested = false;

const OUTPUT_LANGUAGES = {
    ko: { label: '한국어', name: 'Korean' },
    en: { label: 'English', name: 'English' },
    ja: { label: '日本語', name: 'Japanese' },
};
const MAX_RETRY = 3;

/** 지시문 끝에 덧붙일 언어 지시 ('' = 덧붙이지 않음) */
function getLanguageLine(settings = getSettings()) {
    let lang = '';
    if (settings.outputLanguage === 'custom') lang = String(settings.outputLanguageCustom || '').trim();
    else lang = OUTPUT_LANGUAGES[settings.outputLanguage]?.name || '';
    if (!lang) return '';
    return `Write this reply in ${lang}${/[.!?。]$/.test(lang) ? '' : '.'}`;
}

function getLanguageLabel(settings = getSettings()) {
    if (settings.outputLanguage === 'custom') return String(settings.outputLanguageCustom || '').trim();
    return OUTPUT_LANGUAGES[settings.outputLanguage]?.label || '';
}

function buildInstructionPrompt(userInput) {
    const settings = getSettings();
    const template = settings.instructionTemplate || DEFAULT_INSTRUCTION_TEMPLATE;
    // [대필] 매크로가 없으면 지시문 끝에 붙인다
    const prompt = template.includes('[대필]')
        // 함수로 치환해야 입력에 들어 있는 $&, $1 같은 문자열이 특수 패턴으로 해석되지 않는다
        ? template.replace(/\[대필\]/g, () => userInput)
        : `${template.trimEnd()}\n${userInput}`;
    const languageLine = getLanguageLine(settings);
    return languageLine ? `${prompt.trimEnd()}\n${languageLine}` : prompt;
}

async function runImpersonate(userInput) {
    const ctx = getContext();
    const settings = getSettings();
    const instruction = buildInstructionPrompt(userInput);

    // 지시문을 quiet prompt 로 넘긴다 (/impersonate <지시문> 과 동일한 경로).
    // 채팅 깊이 0 이 아니라 프롬프트 맨 끝(프리셋의 Chat History 아래 항목과 사칭 프롬프트 뒤)에 들어간다.
    // 슬래시 명령 문자열에 넣지 않으므로 입력에 '|' 등이 있어도 깨지지 않는다.

    // quiet prompt 는 항상 월드인포 스캔 대상이므로, 스캔 옵션이 꺼져 있으면 스캔에서만 가린다.
    const restoreScan = settings.scanInputForWI ? null : hideExtensionPrompts(['QUIET_PROMPT']);

    try {
        // Prevent generate recursion (/impersonate 와 동일)
        const textarea = document.querySelector('#send_textarea');
        if (textarea) {
            textarea.value = '';
            textarea.dispatchEvent(new Event('input', { bubbles: true }));
        }

        await ctx.generate('impersonate', { quiet_prompt: instruction, quietToLoud: true });

        // The result of impersonate goes to #send_textarea
        return textarea ? (textarea.value || '') : '';
    } finally {
        if (restoreScan) restoreScan();
    }
}

/**
 * 대필 완료 시 알림음 재생
 * ST-Customizer 확장이 설치/커스텀되어 있으면 ST-Customizer의 커스텀 알림음을 사용하고,
 * 없으면 SillyTavern 기본 알림음을 재생합니다.
 */
function playGhostwriteNotification() {
    if (!getSettings().playNotificationSound) return;

    try {
        // 실리태번은 사칭(impersonate) 생성이 끝나면 '메시지 소리' 설정에 따라 직접 알림음을 울린다.
        // 그 경우 여기서 또 울리면 두 번 나므로 건너뛴다.
        const pu = getContext().powerUserSettings;
        if (pu?.play_message_sound && !(pu.play_sound_unfocused && document.hasFocus())) return;

        // 1. ST-Customizer가 존재하는 경우: 커스텀 사운드 및 볼륨 설정이 적용된 테스트 이벤트 트리거
        if (extension_settings?.['ST-Customizer']?.notification) {
            window.dispatchEvent(new CustomEvent('stc-notification-test'));
            return;
        }

        // 2. ST-Customizer가 없는 경우: SillyTavern 기본 알림음 재생
        const stAudio = document.getElementById('audio_message_sound');
        if (stAudio) {
            stAudio.currentTime = 0;
            stAudio.play().catch(e => console.warn('[ST-ghostwrite] Audio playback error:', e));
        }
    } catch (e) {
        console.warn('[ST-ghostwrite] Failed to play notification sound:', e);
    }
}

function getConnectionProfiles() {
    const profiles = extension_settings?.connectionManager?.profiles;
    return Array.isArray(profiles) ? profiles : [];
}

/**
 * 대필 생성에만 프리필(assistant 메시지)을 끼워 넣는 핸들러.
 * 대필하는 동안만 등록되므로 일반 메시지에는 들어가지 않는다.
 */
function createPrefillHandler(settings, stateRef) {
    const text = String(settings.prefillPrompt || '');
    const depth = Math.max(0, parseInt(settings.prefillDepth, 10) || 0);

    return function onPromptReady(eventData) {
        if (!stateRef.active || !eventData || eventData.dryRun) return;
        const messages = eventData.chat || eventData.messages;
        if (!Array.isArray(messages)) return;

        let content = text;
        try {
            const substitute = getContext().substituteParams;
            if (typeof substitute === 'function') content = substitute(content);
        } catch (_) { /* 매크로 치환 실패 시 원문 사용 */ }
        if (!content.trim()) return;

        const message = { role: 'assistant', content };
        if (depth === 0) messages.push(message);
        else messages.splice(Math.max(messages.length - depth, 0), 0, message);
    };
}

/** 마지막 대필 때 모델에 실제로 보낸 프롬프트 (메모리에만 보관) */
let lastGhostwritePrompt = null;

function messageText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map(part => (typeof part?.text === 'string' ? part.text : `[${part?.type || 'data'}]`)).join('\n');
    return content == null ? '' : JSON.stringify(content);
}

/** 다른 확장이 모두 끼워 넣은 뒤의 최종 프롬프트를 기록한다 (이 핸들러는 생성 직전에 등록되어 맨 마지막에 돈다) */
function createPromptCaptureHandlers(stateRef) {
    return {
        chat(eventData) {
            if (!stateRef.active || !eventData || eventData.dryRun) return;
            const messages = eventData.chat || eventData.messages;
            if (!Array.isArray(messages)) return;
            lastGhostwritePrompt = { at: Date.now(), messages: messages.map(m => ({ role: String(m?.role || ''), content: messageText(m?.content) })) };
        },
        text(data) {
            if (!stateRef.active || !data || data.dryRun || typeof data.prompt !== 'string') return;
            lastGhostwritePrompt = { at: Date.now(), text: data.prompt };
        },
    };
}

async function showLastGhostwritePrompt() {
    const last = lastGhostwritePrompt;
    if (!last) {
        toastr.info('아직 대필한 기록이 없습니다. 대필을 한 번 실행한 뒤 다시 눌러 주세요.');
        return;
    }
    const root = document.createElement('div');
    root.className = 'gw-prompt-view';
    const time = new Date(last.at).toLocaleTimeString();
    let body = '';
    if (last.messages) {
        body = last.messages.map((m, i) => `
            <div class="gw-pv-msg">
                <div class="gw-pv-role">${i + 1}. ${escapeHtml(m.role)}</div>
                <pre class="gw-pv-text">${escapeHtml(m.content)}</pre>
            </div>`).join('');
    } else {
        body = `<pre class="gw-pv-text">${escapeHtml(last.text)}</pre>`;
    }
    root.innerHTML = `
        <div class="gw-pv-head">${escapeHtml(time)} 대필 · ${last.messages ? `메시지 ${last.messages.length}개` : '텍스트 프롬프트'}</div>
        <p class="gw-pv-hint">모델에 실제로 보낸 내용입니다. 다른 확장이 넣은 내용까지 모두 들어간 최종본입니다.</p>
        ${body}`;
    await callGenericPopup(root, POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true, okButton: '닫기' });
}

async function doGhostwrite() {
    if (isGenerating) return;

    const settings = getSettings();
    const input = document.querySelector('#gw-input');
    if (!input) return;

    // ── 시작 전 검사: 아무것도 건드리기 전에 끝낸다 ──
    const userInput = input.value.trim();
    if (!userInput) {
        toastr.warning('대필할 내용을 입력하세요.');
        return;
    }
    if (document.body.dataset.generating) {
        toastr.warning('다른 응답을 생성하는 중입니다. 끝난 뒤 다시 시도하세요.');
        return;
    }
    if (!settings.useMainApi) {
        if (!settings.connectionProfile) {
            toastr.warning('선택된 연결 프로필이 없습니다. 설정에서 연결 프로필을 선택하거나 메인 API로 바꿔주세요.');
            return;
        }
        if (!getConnectionProfiles().some(p => p.id === settings.connectionProfile)) {
            toastr.warning('선택한 연결 프로필을 찾을 수 없습니다. 설정에서 다시 선택해주세요.');
            return;
        }
    }

    addToHistory(userInput);

    isGenerating = true;
    cancelRequested = false;
    updateGenerateButton();

    let restoreConnection = null;
    let wiLoadFilterHandler = null;
    let wiFilterState = null;
    let prefillHandler = null;
    let restorePrompts = null;
    /** 잠깐 끈 이벤트 주입 스위치 복원 */
    let restoreSwitches = null;
    let captureHandlers = null;

    try {
        const ctx = getContext();

        // ── WI exclusion: filter scan input arrays (safe, does not touch stored WI data) ──
        wiFilterState = { active: true };
        wiLoadFilterHandler = createWILoadFilterHandler(settings, wiFilterState);
        eventSource.on(event_types.WORLDINFO_ENTRIES_LOADED, wiLoadFilterHandler);

        // ── Prefill: 대필 요청에만 assistant 메시지 추가 ──
        if (settings.prefillEnabled && String(settings.prefillPrompt || '').trim()) {
            prefillHandler = createPrefillHandler(settings, wiFilterState);
            eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, prefillHandler);
        }

        // ── Layer 1: Hide extensionPrompts entries for the duration of generation ──
        // Handles setExtensionPrompt()-based injections, including ones that are
        // rewritten mid-generation (e.g. Author's Note). Restored in finally.
        restorePrompts = hideExtensionPrompts(getExcludedPromptKeys(settings, ctx));

        // ── Layer 2: Temporarily suppress event-based prompt injection ──
        // Some extensions (AutoPic, Direction-Manager-DB, etc.) inject prompts by
        // directly modifying eventData.chat in CHAT_COMPLETION_PROMPT_READY,
        // bypassing the extensionPrompts cache entirely. They check their own
        // on/off flag before injecting, so we temporarily turn it off.
        restoreSwitches = applyInjectionSwitches(
            (settings.excludedExtensions || []).flatMap(id => getInjectionSwitches(String(id))));

        // ── 최종 프롬프트 기록 (맨 마지막에 등록 → 다른 확장이 넣은 뒤의 내용) ──
        captureHandlers = createPromptCaptureHandlers(wiFilterState);
        eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, captureHandlers.chat);
        if (event_types.GENERATE_AFTER_COMBINE_PROMPTS) eventSource.on(event_types.GENERATE_AFTER_COMBINE_PROMPTS, captureHandlers.text);

        // ── Connection profile swap ──
        if (!settings.useMainApi) {
            restoreConnection = await swapConnectionProfile(settings.connectionProfile);
        }

        if (cancelRequested) {
            toastr.info('대필을 중지했습니다.');
            return;
        }

        // 결과가 비어 오면(검열로 막힘 등) 설정한 횟수만큼 다시 요청한다
        const tries = 1 + Math.min(Math.max(parseInt(settings.retryCount, 10) || 0, 0), MAX_RETRY);
        let result = '';
        for (let attempt = 1; attempt <= tries; attempt++) {
            if (attempt > 1) toastr.info(`결과가 비어 있어 다시 요청합니다 (${attempt - 1}/${tries - 1})`);
            try {
                result = await runImpersonate(userInput);
            } catch (err) {
                if (cancelRequested || attempt === tries) throw err;
                console.warn('[ST-ghostwrite] Attempt failed, retrying', err);
                continue;
            }
            if (cancelRequested || String(result).trim()) break;
        }

        // 결과는 따로 남겨 둔다 (입력창에서 실수로 지워도 다시 꺼낼 수 있게). 중지했어도 받은 만큼은 남긴다.
        if (String(result || '').trim()) addResultHistory(userInput, result);

        if (cancelRequested) {
            toastr.info('대필을 중지했습니다.');
        } else if (result) {
            toastr.success('대필 완료!');
            playGhostwriteNotification();
        } else {
            toastr.warning('대필 결과가 비어 있습니다.');
        }
    } catch (err) {
        console.error('[ST-ghostwrite] Generation error:', err);
        toastr.error('대필 실패: ' + (err?.message || err));
    } finally {
        // ── Restore hidden extension prompts ──
        if (restorePrompts) restorePrompts();

        // ── Restore event-based injection flags ──
        if (restoreSwitches) restoreSwitches();
        if (captureHandlers) {
            eventSource.removeListener(event_types.CHAT_COMPLETION_PROMPT_READY, captureHandlers.chat);
            if (event_types.GENERATE_AFTER_COMBINE_PROMPTS) eventSource.removeListener(event_types.GENERATE_AFTER_COMBINE_PROMPTS, captureHandlers.text);
        }

        if (wiFilterState) wiFilterState.active = false;
        if (wiLoadFilterHandler) {
            eventSource.removeListener(event_types.WORLDINFO_ENTRIES_LOADED, wiLoadFilterHandler);
        }
        if (prefillHandler) {
            eventSource.removeListener(event_types.CHAT_COMPLETION_PROMPT_READY, prefillHandler);
        }

        // ── Restore original connection profile/state ──
        try {
            if (restoreConnection) await restoreConnection();
        } catch (e) {
            console.warn('[ST-ghostwrite] Connection restore failed', e);
        }

        // 복원이 모두 끝난 뒤에야 다시 실행할 수 있게 한다
        isGenerating = false;
        cancelRequested = false;
        updateGenerateButton();

        // 생성 중에 미뤄 둔 월드인포 목록 갱신
        if (wiState.stale) {
            wiState.stale = false;
            refreshWIListIfVisible();
        }
    }
}

function cancelGhostwrite() {
    if (!isGenerating || cancelRequested) return;
    cancelRequested = true;
    try {
        getContext().stopGeneration();
    } catch (_) { /* ignore */ }
    // isGenerating 은 doGhostwrite 의 finally 에서 복원이 끝난 뒤 해제된다
    updateGenerateButton();
}

// ── History Management ────────────────────────────────
function addToHistory(text) {
    const settings = getSettings();
    if (!Array.isArray(settings.inputHistory)) settings.inputHistory = [];

    // Remove duplicates
    const idx = settings.inputHistory.indexOf(text);
    if (idx !== -1) settings.inputHistory.splice(idx, 1);

    settings.inputHistory.unshift(text);

    const max = settings.maxHistory || defaultSettings.maxHistory;
    if (settings.inputHistory.length > max) {
        settings.inputHistory = settings.inputHistory.slice(0, max);
    }

    saveSettings();
}

function addResultHistory(input, text) {
    const settings = getSettings();
    if (!Array.isArray(settings.resultHistory)) settings.resultHistory = [];
    let char = '';
    try { char = String(getContext().name2 || ''); } catch (_) { /* ignore */ }
    settings.resultHistory.unshift({ at: Date.now(), char, input: String(input || ''), text: String(text) });
    const max = settings.maxHistory || defaultSettings.maxHistory;
    if (settings.resultHistory.length > max) settings.resultHistory = settings.resultHistory.slice(0, max);
    saveSettings();
}

function removeFromHistory(index) {
    const settings = getSettings();
    if (settings.inputHistory && index >= 0 && index < settings.inputHistory.length) {
        settings.inputHistory.splice(index, 1);
        saveSettings();
    }
}

function loadFromHistory(index) {
    const settings = getSettings();
    if (settings.inputHistory && index >= 0 && index < settings.inputHistory.length) {
        const input = document.querySelector('#gw-input');
        if (input) {
            input.value = settings.inputHistory[index];
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
    }
    closeHistoryModal();
}

// ══════════════════════════════════════════════════════
//  UI CONSTRUCTION
// ══════════════════════════════════════════════════════

function createGhostwriteUI() {
    // Idempotent: only create elements if they don't exist yet
    // This prevents the button position from changing on chat change

    const settings = getSettings();

    // ── Panel (above #send_form) ──
    let panel = document.querySelector('#gw-panel');
    if (!panel) {
        panel = document.createElement('div');
        panel.id = 'gw-panel';
        panel.className = 'gw-panel' + (panelVisible ? ' gw-panel-visible' : '');
        panel.innerHTML = `
            <div class="gw-panel-inner">
                <div class="gw-input-row">
                    <textarea id="gw-input" class="gw-input" placeholder="대필할 내용을 입력하세요" rows="2" spellcheck="false">${escapeHtml(settings.draftInput || '')}</textarea>
                    <div class="gw-input-actions">
                        <div class="gw-util-btns">
                            <button id="gw-history-btn" class="gw-icon-btn" title="히스토리">
                                <i class="fa-solid fa-clock-rotate-left"></i>
                            </button>
                            <button id="gw-clear-btn" class="gw-icon-btn" title="입력 지우기">
                                <i class="fa-solid fa-eraser"></i>
                            </button>
                        </div>
                        <button id="gw-generate-btn" class="gw-generate-btn" title="대필 실행">
                            <i class="fa-solid fa-feather-pointed"></i>
                            <span class="gw-btn-label">대필</span>
                        </button>
                    </div>
                </div>
            </div>
        `;

        const sendForm = document.querySelector('#send_form');
        if (sendForm) {
            sendForm.parentNode.insertBefore(panel, sendForm);
        }

        panel.querySelector('#gw-history-btn')?.addEventListener('click', openHistoryModal);
        panel.querySelector('#gw-clear-btn')?.addEventListener('click', () => {
            const textarea = document.querySelector('#gw-input');
            if (textarea) {
                textarea.value = '';
                const s = getSettings();
                s.draftInput = '';
                saveSettingsDebounced();
                textarea.focus();
            }
        });
        panel.querySelector('#gw-generate-btn')?.addEventListener('click', () => {
            if (isGenerating) {
                cancelGhostwrite();
            } else {
                doGhostwrite();
            }
        });

        // Persist draft
        const textarea = panel.querySelector('#gw-input');
        if (textarea) {
            textarea.addEventListener('input', () => {
                const s = getSettings();
                s.draftInput = textarea.value;
                saveSettingsDebounced();
            });
        }
    }

    // ── Left button (#leftSendForm) ──
    let leftBtn = document.querySelector('#gw-left-btn');
    if (!leftBtn) {
        leftBtn = document.createElement('div');
        leftBtn.id = 'gw-left-btn';
        leftBtn.className = 'gw-left-btn fa-solid fa-feather-pointed interactable' + (panelVisible ? ' gw-tab-active' : '');
        leftBtn.title = '대필 패널 열기/닫기';

        const leftSendForm = document.querySelector('#leftSendForm');
        if (leftSendForm) {
            leftSendForm.appendChild(leftBtn);
        }

        leftBtn.addEventListener('click', togglePanel);
    }
}

function togglePanel() {
    panelVisible = !panelVisible;
    const panel = document.querySelector('#gw-panel');
    const leftBtn = document.querySelector('#gw-left-btn');

    if (panel) {
        if (panelVisible) {
            panel.classList.add('gw-panel-visible');
            panel.classList.remove('gw-panel-closing');
        } else {
            panel.classList.remove('gw-panel-visible');
            panel.classList.add('gw-panel-closing');
            panel.addEventListener('animationend', function onEnd() {
                panel.removeEventListener('animationend', onEnd);
                panel.classList.remove('gw-panel-closing');
            });
        }
    }
    if (leftBtn) leftBtn.classList.toggle('gw-tab-active', panelVisible);

    // Focus when opening
    if (panelVisible) {
        setTimeout(() => {
            document.querySelector('#gw-input')?.focus();
        }, 100);
    }
}

function updateGenerateButton() {
    const btn = document.querySelector('#gw-generate-btn');
    if (!btn) return;

    const stopping = isGenerating && cancelRequested;
    if (isGenerating) {
        btn.innerHTML = stopping
            ? '<i class="fa-solid fa-spinner fa-spin"></i><span class="gw-btn-label">중지 중</span>'
            : '<i class="fa-solid fa-stop"></i><span class="gw-btn-label">중지</span>';
        btn.title = stopping ? '원래 상태로 되돌리는 중' : '대필 중지';
        btn.classList.add('gw-generating');
    } else {
        btn.innerHTML = '<i class="fa-solid fa-feather-pointed"></i><span class="gw-btn-label">대필</span>';
        btn.title = '대필 실행';
        btn.classList.remove('gw-generating');
    }
    btn.disabled = stopping;
}

// ── History Modal ─────────────────────────────────────
/** 히스토리 창에서 마지막으로 본 탭 */
let historyTab = 'input';

function formatHistoryTime(at) {
    const d = new Date(at);
    if (Number.isNaN(d.getTime())) return '';
    const pad = n => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function historyListHtml(tab) {
    const settings = getSettings();
    if (tab === 'result') {
        const results = Array.isArray(settings.resultHistory) ? settings.resultHistory : [];
        if (!results.length) return '<div class="gw-history-empty">저장된 대필 결과가 없습니다.<br>대필이 끝나면 결과가 여기에 자동으로 남습니다.</div>';
        return results.map((item, idx) => {
            const meta = [formatHistoryTime(item.at), item.char].filter(Boolean).join(' · ');
            return `
                <div class="gw-history-item gw-result-item" data-index="${idx}">
                    <div class="gw-result-body">
                        <div class="gw-result-meta">${escapeHtml(meta)}${item.input ? ` · <span class="gw-result-input">${escapeHtml(item.input)}</span>` : ''}</div>
                        <div class="gw-history-text gw-result-text" title="눌러서 펼치기/접기">${escapeHtml(item.text)}</div>
                    </div>
                    <div class="gw-history-item-actions">
                        <button class="gw-history-load" data-act="use" data-index="${idx}" title="채팅 입력창에 넣기">
                            <i class="fa-solid fa-arrow-turn-down"></i>
                        </button>
                        <button class="gw-history-load" data-act="copy" data-index="${idx}" title="복사">
                            <i class="fa-solid fa-copy"></i>
                        </button>
                        <button class="gw-history-delete" data-act="delete" data-index="${idx}" title="삭제">
                            <i class="fa-solid fa-trash"></i>
                        </button>
                    </div>
                </div>`;
        }).join('');
    }

    const history = settings.inputHistory || [];
    if (!history.length) return '<div class="gw-history-empty">히스토리가 비어 있습니다.</div>';
    return history.map((item, idx) => `
        <div class="gw-history-item" data-index="${idx}">
            <div class="gw-history-text">${escapeHtml(item)}</div>
            <div class="gw-history-item-actions">
                <button class="gw-history-load" data-act="load" data-index="${idx}" title="불러오기">
                    <i class="fa-solid fa-arrow-rotate-left"></i>
                </button>
                <button class="gw-history-delete" data-act="delete" data-index="${idx}" title="삭제">
                    <i class="fa-solid fa-trash"></i>
                </button>
            </div>
        </div>`).join('');
}

async function useResult(index) {
    const item = getSettings().resultHistory?.[index];
    const textarea = document.querySelector('#send_textarea');
    if (!item || !textarea) return;
    const current = textarea.value;
    if (current.trim() && current !== item.text) {
        const ok = await callGenericPopup('채팅 입력창에 쓰던 내용이 있습니다. 이 대필 결과로 바꿀까요?', POPUP_TYPE.CONFIRM);
        if (!ok) return;
    }
    textarea.value = item.text;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    closeHistoryModal();
    textarea.focus();
    toastr.success('대필 결과를 입력창에 넣었습니다.');
}

async function copyResult(index) {
    const item = getSettings().resultHistory?.[index];
    if (!item) return;
    try {
        await navigator.clipboard.writeText(item.text);
        toastr.success('복사했습니다.');
    } catch (_) {
        toastr.warning('복사하지 못했습니다. 펼쳐서 직접 선택해 주세요.');
    }
}

function openHistoryModal() {
    const settings = getSettings();

    // Remove existing modal
    closeHistoryModal();

    const modal = document.createElement('div');
    modal.id = 'gw-history-modal';
    modal.className = 'gw-history-modal';

    const render = () => {
        const tab = historyTab;
        const count = tab === 'result' ? (settings.resultHistory || []).length : (settings.inputHistory || []).length;
        modal.innerHTML = `
            <div class="gw-history-content">
                <div class="gw-history-header">
                    <h3><i class="fa-solid fa-clock-rotate-left"></i> 대필 히스토리</h3>
                    <button class="gw-history-close" title="닫기"><i class="fa-solid fa-xmark"></i></button>
                </div>
                <div class="gw-history-tabs">
                    <button type="button" data-tab="input" class="${tab === 'input' ? 'gw-active' : ''}">입력 <span>${(settings.inputHistory || []).length}</span></button>
                    <button type="button" data-tab="result" class="${tab === 'result' ? 'gw-active' : ''}">결과 <span>${(settings.resultHistory || []).length}</span></button>
                </div>
                <div class="gw-history-list">${historyListHtml(tab)}</div>
                ${count > 0 ? `
                <div class="gw-history-footer">
                    <button id="gw-history-clear-all" class="gw-history-clear-btn">
                        <i class="fa-solid fa-trash-can"></i> ${tab === 'result' ? '결과' : '입력'} 전체 삭제
                    </button>
                </div>` : ''}
            </div>`;
    };
    render();
    document.body.appendChild(modal);

    modal.addEventListener('click', async (e) => {
        // Close on clicking outside content
        if (e.target === modal || e.target.closest('.gw-history-close')) {
            closeHistoryModal();
            return;
        }
        const tabBtn = e.target.closest('.gw-history-tabs button[data-tab]');
        if (tabBtn) {
            historyTab = tabBtn.dataset.tab;
            render();
            return;
        }
        if (e.target.closest('#gw-history-clear-all')) {
            const isResult = historyTab === 'result';
            const ok = await callGenericPopup(`${isResult ? '저장된 대필 결과' : '입력 히스토리'}를 모두 지울까요?`, POPUP_TYPE.CONFIRM);
            if (!ok) return;
            if (isResult) settings.resultHistory = [];
            else settings.inputHistory = [];
            saveSettings();
            render();
            return;
        }
        const btn = e.target.closest('button[data-act]');
        if (btn) {
            e.stopPropagation();
            const index = parseInt(btn.dataset.index, 10);
            const act = btn.dataset.act;
            if (act === 'load') loadFromHistory(index);
            else if (act === 'use') await useResult(index);
            else if (act === 'copy') await copyResult(index);
            else if (act === 'delete') {
                if (historyTab === 'result') {
                    settings.resultHistory.splice(index, 1);
                    saveSettings();
                } else {
                    removeFromHistory(index);
                }
                render();
            }
            return;
        }
        // 결과 본문을 누르면 펼치기/접기
        const text = e.target.closest('.gw-result-text');
        if (text) text.classList.toggle('gw-expanded');
    });
}

function closeHistoryModal() {
    const modal = document.querySelector('#gw-history-modal');
    if (modal) modal.remove();
}

// ══════════════════════════════════════════════════════
//  SETTINGS PANEL
// ══════════════════════════════════════════════════════

const collator = new Intl.Collator('ko');

function isSectionOpen(id) {
    return !!getSettings().openSections?.[id];
}

function sectionHtml(id, icon, title, body) {
    return `
        <div class="gw-sec${isSectionOpen(id) ? ' gw-open' : ''}" data-sec="${id}">
            <div class="gw-sec-head">
                <i class="fa-solid ${icon} gw-sec-icon"></i>
                <span class="gw-sec-title">${title}</span>
                <span class="gw-sec-meta" data-meta="${id}"></span>
                <i class="fa-solid fa-chevron-down gw-sec-caret"></i>
            </div>
            <div class="gw-sec-body">${body}</div>
        </div>`;
}

function createSettingsUI() {
    const s = getSettings();

    const modelBody = `
        <div class="gw-seg" id="gw_api_mode">
            <button type="button" data-mode="main"><i class="fa-solid fa-plug"></i> 메인 API</button>
            <button type="button" data-mode="profile"><i class="fa-solid fa-id-card"></i> 연결 프로필</button>
        </div>
        <div class="gw-hint" id="gw_api_hint"></div>
        <div id="gw_profile_settings">
            <div class="gw-inline">
                <select id="gw_connection_profile" class="text_pole"></select>
                <button type="button" id="gw_refresh_profiles_btn" class="menu_button gw-icon-only" title="연결 프로필 새로고침">
                    <i class="fa-solid fa-rotate"></i>
                </button>
            </div>
            <div id="gw_selected_profile_info" class="gw-hint"></div>
        </div>
        <div class="gw-field">
            <div class="gw-field-row">
                <span>빈 응답이면 다시 요청</span>
                <b id="gw_retry_val">${retryLabel(s.retryCount)}</b>
            </div>
            <input type="range" id="gw_retry" min="0" max="${MAX_RETRY}" value="${Math.min(Math.max(parseInt(s.retryCount, 10) || 0, 0), MAX_RETRY)}" />
            <div class="gw-hint">검열에 막히는 등으로 결과가 비어 오면 자동으로 다시 요청합니다.</div>
        </div>`;

    const templateBody = `
        <div class="gw-hint">
            <code>[대필]</code> 자리에 입력한 내용이 들어갑니다. 없으면 지시문 맨 끝에 붙어요.
            <code>{{user}}</code>, <code>{{char}}</code> 같은 ST 매크로도 쓸 수 있습니다.
        </div>
        <div class="gw-inline">
            <select id="gw_template_preset_select" class="text_pole"></select>
            <div class="gw-toolbar">
                <button type="button" id="gw_tpl_new" class="menu_button gw-icon-only" title="새 프리셋으로 저장"><i class="fa-solid fa-plus"></i></button>
                <button type="button" id="gw_tpl_save" class="menu_button gw-icon-only" title="선택한 프리셋에 덮어쓰기"><i class="fa-solid fa-floppy-disk"></i></button>
                <button type="button" id="gw_tpl_rename" class="menu_button gw-icon-only" title="이름 변경"><i class="fa-solid fa-pen"></i></button>
                <button type="button" id="gw_tpl_delete" class="menu_button gw-icon-only" title="프리셋 삭제"><i class="fa-solid fa-trash"></i></button>
            </div>
        </div>
        <textarea id="gw_instruction_template" class="text_pole gw-template" rows="6" spellcheck="false">${escapeHtml(s.instructionTemplate || DEFAULT_INSTRUCTION_TEMPLATE)}</textarea>
        <div id="gw_tpl_status" class="gw-tpl-status"></div>
        <div class="gw-field-row"><span>대필 언어</span></div>
        <div class="gw-inline">
            <select id="gw_output_language" class="text_pole">
                <option value="" ${!s.outputLanguage ? 'selected' : ''}>설정 안 함</option>
                ${Object.entries(OUTPUT_LANGUAGES).map(([v, l]) => `<option value="${v}" ${s.outputLanguage === v ? 'selected' : ''}>${escapeHtml(l.label)}</option>`).join('')}
                <option value="custom" ${s.outputLanguage === 'custom' ? 'selected' : ''}>직접 입력</option>
            </select>
        </div>
        <input type="text" id="gw_output_language_custom" class="text_pole" placeholder="예: Korean, with dialogue in Japanese" value="${escapeAttr(s.outputLanguageCustom || '')}" ${s.outputLanguage === 'custom' ? '' : 'hidden'} />
        <div id="gw_language_hint" class="gw-hint"></div>`;

    const prefillBody = `
        <label class="checkbox_label gw-check">
            <input type="checkbox" id="gw_prefill_enabled" ${s.prefillEnabled ? 'checked' : ''} />
            <span>대필할 때 프리필 사용</span>
        </label>
        <div class="gw-hint">
            대필 요청에만 아래 내용을 어시스턴트 메시지로 넣습니다. 일반 메시지에는 들어가지 않아요.
            Chat Completion API에서만 동작하며, <code>{{user}}</code> 같은 ST 매크로를 쓸 수 있습니다.
        </div>
        <textarea id="gw_prefill_prompt" class="text_pole gw-template" rows="5" spellcheck="false" placeholder="프리필 내용을 입력하세요">${escapeHtml(s.prefillPrompt || '')}</textarea>
        <div class="gw-field-row">
            <span title="0: 프롬프트 맨 끝 / N: 끝에서 N번째 위치">삽입 위치 (Depth)</span>
            <input type="number" id="gw_prefill_depth" class="text_pole gw-num" min="0" max="100" value="${Math.max(0, parseInt(s.prefillDepth, 10) || 0)}" />
        </div>
        <div class="gw-hint">0이면 프롬프트 맨 끝에, N이면 끝에서 N번째 메시지 앞에 들어갑니다.</div>`;

    const promptsBody = `
        <div class="gw-inline gw-inline-top">
            <div class="gw-hint">
                체크한 항목은 대필할 때만 빠지고, 일반 메시지에는 그대로 들어갑니다.
                채팅을 연 상태에서 새로고침하면 지금 쓰이는 프롬프트가 모두 보여요.
            </div>
            <button type="button" id="gw_refresh_ext_list_btn" class="menu_button gw-icon-only" title="목록 새로고침">
                <i class="fa-solid fa-rotate"></i>
            </button>
        </div>
        <div id="gw_excluded_extensions" class="gw-box gw-scroll"></div>`;

    const wiBody = `
        <label class="checkbox_label gw-check">
            <input type="checkbox" id="gw_scan_input" ${s.scanInputForWI ? 'checked' : ''} />
            <span>대필 입력 내용의 키워드로도 월드인포 발동</span>
        </label>
        <div class="gw-hint">
            지금 채팅에 들어가는 월드인포만 표시합니다. 대필에서 뺄 항목을 체크하세요.
            책 오른쪽의 <b>전체</b>를 체크하면 그 책이 통째로 빠집니다.
        </div>
        <div class="gw-wi-tools">
            <input type="search" id="gw_wi_search" class="text_pole gw-wi-search" placeholder="책·항목 검색" />
            <div class="gw-seg gw-seg-sm" id="gw_wi_filter">
                <button type="button" data-filter="all">전체</button>
                <button type="button" data-filter="excluded">제외됨</button>
            </div>
            <button type="button" id="gw_wi_reload" class="menu_button gw-icon-only" title="다시 불러오기">
                <i class="fa-solid fa-rotate"></i>
            </button>
        </div>
        <div id="gw_wi_exclusion_list" class="gw-box gw-scroll"></div>
        <div id="gw_wi_other" class="gw-wi-other"></div>`;

    const miscBody = `
        <label class="checkbox_label gw-check">
            <input type="checkbox" id="gw_play_sound" ${s.playNotificationSound ? 'checked' : ''} />
            <span>대필 완료 시 알림음 재생</span>
        </label>
        <label class="checkbox_label gw-check">
            <input type="checkbox" id="gw_close_on_send" ${s.closeOnSend ? 'checked' : ''} />
            <span>메시지를 보내면 대필 칸 닫기</span>
        </label>
        <div class="gw-field">
            <div class="gw-field-row">
                <span>히스토리 저장 개수 (입력·결과 각각)</span>
                <b id="gw_max_history_val">${s.maxHistory}</b>
            </div>
            <input type="range" id="gw_max_history" min="1" max="${MAX_HISTORY_LIMIT}" value="${s.maxHistory}" />
        </div>
        <div class="gw-inline">
            <span class="gw-hint">제외가 제대로 됐는지, 어떤 지시가 들어갔는지 확인할 때</span>
            <button type="button" id="gw_show_last_prompt" class="menu_button gw-link-btn">마지막 대필 프롬프트 보기</button>
        </div>`;

    const html = `
        <div class="gw-settings" id="gw_settings_content">
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>✍️ 대필</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <label class="checkbox_label gw-check gw-master">
                        <input type="checkbox" id="gw_enabled" ${s.enabled ? 'checked' : ''} />
                        <span>대필 활성화</span>
                    </label>
                    ${sectionHtml('model', 'fa-microchip', '생성 모델', modelBody)}
                    ${sectionHtml('template', 'fa-scroll', '지시문 템플릿', templateBody)}
                    ${sectionHtml('prefill', 'fa-quote-left', '프리필', prefillBody)}
                    ${sectionHtml('prompts', 'fa-puzzle-piece', '제외할 확장 프롬프트', promptsBody)}
                    ${sectionHtml('wi', 'fa-book-atlas', '제외할 월드인포', wiBody)}
                    ${sectionHtml('misc', 'fa-sliders', '기타', miscBody)}
                </div>
            </div>
        </div>
    `;

    const settingsContainer = document.querySelector('#extensions_settings2');
    if (!settingsContainer) return;
    const div = document.createElement('div');
    div.innerHTML = html;
    settingsContainer.appendChild(div.firstElementChild);

    bindSettingsEvents();
    updateApiModeUI();
    populateConnectionProfiles();
    renderTemplateSelect();
    updateSectionMeta();
    observeLazySections();
}

// ── Section summaries (헤더 오른쪽 한 줄 요약) ──
function setSectionMeta(id, text, warn = false) {
    const el = document.querySelector(`#gw_settings_content [data-meta="${id}"]`);
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('gw-meta-warn', !!warn);
}

function isTemplateDirty() {
    const s = getSettings();
    const active = s.activeTemplatePreset;
    return !!active && s.templatePresets?.[active] !== undefined && s.templatePresets[active] !== s.instructionTemplate;
}

/** @param {string[]} [only] 갱신할 섹션 (생략하면 전부) */
function updateSectionMeta(only) {
    const s = getSettings();
    const want = id => !only || only.includes(id);

    const retry = parseInt(s.retryCount, 10) || 0;
    const retryMeta = retry > 0 ? ` · 재요청 ${retry}회` : '';
    if (!want('model')) { /* skip */ } else if (s.useMainApi) {
        setSectionMeta('model', '메인 API' + retryMeta);
    } else {
        const profile = getConnectionProfiles().find(p => p.id === s.connectionProfile);
        setSectionMeta('model', (profile ? profile.name : '프로필 미선택') + retryMeta, !profile);
    }

    const active = s.activeTemplatePreset;
    const langLabel = getLanguageLine(s) ? ` · ${getLanguageLabel(s)}` : '';
    if (!want('template')) { /* skip */ } else if (active && s.templatePresets?.[active] !== undefined) {
        setSectionMeta('template', active + (isTemplateDirty() ? ' (수정됨)' : '') + langLabel);
    } else {
        setSectionMeta('template', '사용자 지정' + langLabel);
    }

    if (!want('prefill')) { /* skip */ } else if (s.prefillEnabled) {
        const empty = !String(s.prefillPrompt || '').trim();
        setSectionMeta('prefill', empty ? '켜짐 · 내용 없음' : `켜짐 · Depth ${Math.max(0, parseInt(s.prefillDepth, 10) || 0)}`, empty);
    } else {
        setSectionMeta('prefill', '꺼짐');
    }

    if (want('prompts')) {
        const promptCount = (s.excludedExtensions || []).length;
        setSectionMeta('prompts', promptCount ? `${promptCount}개 제외` : '');
    }

    if (!want('wi')) { /* skip */ } else if (wiState.loaded) {
        const n = countCurrentWIExcluded();
        setSectionMeta('wi', n ? `${n}개 제외` : '');
    } else {
        setSectionMeta('wi', '');
    }
}

// ── Generation model ──
function updateApiModeUI() {
    const s = getSettings();
    document.querySelectorAll('#gw_api_mode button').forEach(btn => {
        btn.classList.toggle('gw-active', (btn.dataset.mode === 'main') === !!s.useMainApi);
    });
    const profileBox = document.querySelector('#gw_profile_settings');
    if (profileBox) profileBox.hidden = !!s.useMainApi;
    const hint = document.querySelector('#gw_api_hint');
    if (hint) {
        hint.textContent = s.useMainApi
            ? '지금 연결된 API와 모델로 대필합니다.'
            : '대필하는 동안만 선택한 연결 프로필로 바꿨다가, 끝나면 원래 연결로 되돌립니다.';
    }
    updateSectionMeta();
}

function populateConnectionProfiles() {
    const select = document.querySelector('#gw_connection_profile');
    if (!select) return;

    const settings = getSettings();
    const profiles = getConnectionProfiles().filter(p => p && p.id);

    if (profiles.length === 0) {
        select.innerHTML = '<option value="">(저장된 연결 프로필 없음)</option>';
        updateProfileInfo(null);
        updateSectionMeta();
        return;
    }

    let html = '<option value="">-- 연결 프로필 선택 --</option>';
    for (const profile of profiles) {
        const selected = profile.id === settings.connectionProfile ? ' selected' : '';
        html += `<option value="${escapeAttr(profile.id)}"${selected}>${escapeHtml(profile.name || `프로필 (${profile.id})`)}</option>`;
    }
    select.innerHTML = html;

    updateProfileInfo(profiles.find(p => p.id === settings.connectionProfile) || null);
    updateSectionMeta();
}

function updateProfileInfo(profile) {
    const infoDiv = document.querySelector('#gw_selected_profile_info');
    if (!infoDiv) return;

    if (!profile) {
        infoDiv.textContent = getConnectionProfiles().length > 0
            ? '대필에 사용할 연결 프로필을 선택해주세요.'
            : 'SillyTavern 연결 관리자(Connection Manager)에서 프로필을 먼저 만들어주세요.';
        return;
    }

    const parts = [];
    if (profile.api) parts.push(`API: ${profile.api}`);
    if (profile.model) parts.push(`모델: ${profile.model}`);
    if (profile.preset) parts.push(`프리셋: ${profile.preset}`);
    infoDiv.textContent = parts.length > 0 ? parts.join(' · ') : profile.name;
}

// ── Instruction template ──
function renderTemplateSelect() {
    const sel = document.querySelector('#gw_template_preset_select');
    if (!sel) return;
    const s = getSettings();
    const presets = s.templatePresets || {};
    const active = presets[s.activeTemplatePreset] !== undefined ? s.activeTemplatePreset : '';

    let html = `<option value=""${active ? '' : ' selected'}>(사용자 지정)</option>`;
    for (const name of Object.keys(presets).sort(collator.compare)) {
        html += `<option value="${escapeAttr(name)}"${name === active ? ' selected' : ''}>${escapeHtml(name)}</option>`;
    }
    sel.innerHTML = html;
    updateTemplateStatus();
}

function updateTemplateStatus() {
    const el = document.querySelector('#gw_tpl_status');
    if (el) {
        const dirty = isTemplateDirty();
        el.hidden = !dirty;
        el.innerHTML = dirty
            ? `<i class="fa-solid fa-circle-exclamation"></i> 프리셋 "${escapeHtml(getSettings().activeTemplatePreset)}"에 저장하지 않은 변경이 있어요. 지금 내용은 대필에 바로 적용됩니다.`
            : '';
    }
    updateSectionMeta(['template']);
}

function setTemplateText(text) {
    const s = getSettings();
    s.instructionTemplate = text;
    const te = document.querySelector('#gw_instruction_template');
    if (te && te.value !== text) te.value = text;
}

async function promptNewPresetName(message, initial = '') {
    const name = await callGenericPopup(message, POPUP_TYPE.INPUT, initial);
    const clean = typeof name === 'string' ? name.trim() : '';
    if (!clean) return null;
    if (getSettings().templatePresets?.[clean] !== undefined) {
        toastr.warning('이미 있는 이름입니다.');
        return null;
    }
    return clean;
}

function retryLabel(n) {
    const v = parseInt(n, 10) || 0;
    return v > 0 ? `${v}회` : '안 함';
}

function updateLanguageHint() {
    const hint = document.querySelector('#gw_language_hint');
    if (!hint) return;
    const line = getLanguageLine();
    hint.innerHTML = line
        ? `지시문 끝에 <code>${escapeHtml(line)}</code> 한 줄을 덧붙입니다.`
        : '지시문에 언어 지시를 덧붙이지 않습니다.';
}

function bindLanguageEvents() {
    const sel = document.querySelector('#gw_output_language');
    const custom = document.querySelector('#gw_output_language_custom');
    sel?.addEventListener('change', () => {
        const s = getSettings();
        s.outputLanguage = sel.value;
        if (custom) {
            custom.hidden = sel.value !== 'custom';
            if (!custom.hidden) custom.focus();
        }
        saveSettings();
        updateLanguageHint();
        updateSectionMeta(['template']);
    });
    custom?.addEventListener('input', () => {
        getSettings().outputLanguageCustom = custom.value;
        saveSettings();
        updateLanguageHint();
        updateSectionMeta(['template']);
    });
    updateLanguageHint();

    const retry = document.querySelector('#gw_retry');
    retry?.addEventListener('input', () => {
        const s = getSettings();
        s.retryCount = Math.min(Math.max(parseInt(retry.value, 10) || 0, 0), MAX_RETRY);
        const val = document.querySelector('#gw_retry_val');
        if (val) val.textContent = retryLabel(s.retryCount);
        saveSettings();
        updateSectionMeta(['model']);
    });
}

function bindTemplateEvents() {
    bindLanguageEvents();
    const sel = document.querySelector('#gw_template_preset_select');
    const te = document.querySelector('#gw_instruction_template');

    // 편집 내용은 바로 대필에 쓰인다 (프리셋 저장은 별개)
    te?.addEventListener('input', () => {
        getSettings().instructionTemplate = te.value;
        saveSettings();
        updateTemplateStatus();
    });

    sel?.addEventListener('change', async function () {
        const s = getSettings();
        const name = this.value;
        // 다른 프리셋을 고르면 편집 내용이 덮어써지므로 확인 ('사용자 지정'은 내용을 그대로 둠)
        if (name && isTemplateDirty() && name !== s.activeTemplatePreset) {
            const ok = await callGenericPopup(
                `프리셋 "${escapeHtml(s.activeTemplatePreset)}"에 저장하지 않은 변경이 있어요. 버리고 바꿀까요?`,
                POPUP_TYPE.CONFIRM,
            );
            if (!ok) {
                renderTemplateSelect();
                return;
            }
        }
        s.activeTemplatePreset = name;
        if (name && s.templatePresets?.[name] !== undefined) setTemplateText(s.templatePresets[name]);
        saveSettings();
        updateTemplateStatus();
    });

    document.querySelector('#gw_tpl_new')?.addEventListener('click', async () => {
        const name = await promptNewPresetName('새 프리셋 이름을 입력하세요. 지금 지시문 내용으로 저장됩니다.');
        if (!name) return;
        const s = getSettings();
        s.templatePresets[name] = s.instructionTemplate;
        s.activeTemplatePreset = name;
        saveSettings();
        renderTemplateSelect();
        toastr.success(`프리셋 "${name}"을(를) 만들었습니다.`);
    });

    document.querySelector('#gw_tpl_save')?.addEventListener('click', async () => {
        const s = getSettings();
        const active = s.activeTemplatePreset;
        if (!active || s.templatePresets?.[active] === undefined) {
            // 선택된 프리셋이 없으면 새로 저장
            const name = await promptNewPresetName('저장할 프리셋 이름을 입력하세요.');
            if (!name) return;
            s.templatePresets[name] = s.instructionTemplate;
            s.activeTemplatePreset = name;
            toastr.success(`프리셋 "${name}"을(를) 만들었습니다.`);
        } else {
            s.templatePresets[active] = s.instructionTemplate;
            toastr.success(`프리셋 "${active}"에 저장했습니다.`);
        }
        saveSettings();
        renderTemplateSelect();
    });

    document.querySelector('#gw_tpl_rename')?.addEventListener('click', async () => {
        const s = getSettings();
        const oldName = s.activeTemplatePreset;
        if (!oldName || s.templatePresets?.[oldName] === undefined) {
            toastr.warning('이름을 바꿀 프리셋을 선택하세요.');
            return;
        }
        const newName = await promptNewPresetName(`"${escapeHtml(oldName)}"의 새 이름을 입력하세요.`, oldName);
        if (!newName) return;
        s.templatePresets[newName] = s.templatePresets[oldName];
        delete s.templatePresets[oldName];
        s.activeTemplatePreset = newName;
        saveSettings();
        renderTemplateSelect();
        toastr.success('프리셋 이름을 바꿨습니다.');
    });

    document.querySelector('#gw_tpl_delete')?.addEventListener('click', async () => {
        const s = getSettings();
        const name = s.activeTemplatePreset;
        if (!name || s.templatePresets?.[name] === undefined) {
            toastr.warning('삭제할 프리셋을 선택하세요.');
            return;
        }
        if (Object.keys(s.templatePresets).length <= 1) {
            toastr.warning('마지막 프리셋은 삭제할 수 없습니다.');
            return;
        }
        const ok = await callGenericPopup(`프리셋 "${escapeHtml(name)}"을(를) 삭제할까요? 지금 편집 중인 지시문은 그대로 남습니다.`, POPUP_TYPE.CONFIRM);
        if (!ok) return;
        delete s.templatePresets[name];
        s.activeTemplatePreset = '';
        saveSettings();
        renderTemplateSelect();
        toastr.success(`프리셋 "${name}"을(를) 삭제했습니다.`);
    });
}

// ── Extension prompt exclusion ──
const PROMPT_KIND_GROUPS = [
    { kind: 'builtin', title: '기본 기능' },
    { kind: 'extension', title: '확장 프로그램' },
    { kind: 'inject', title: '/inject 주입 (QR · 스크립트)' },
];

async function populateExcludedExtensionsList() {
    const container = document.querySelector('#gw_excluded_extensions');
    if (!container) return;

    let candidates = collectPromptCandidates();
    await resolveExtensionDisplayNames(candidates.filter(c => c.kind === 'extension').map(c => c.id));
    candidates = collectPromptCandidates(); // 이름 갱신 반영

    const excluded = getSettings().excludedExtensions || [];

    let html = '';
    for (const group of PROMPT_KIND_GROUPS) {
        const items = candidates.filter(c => c.kind === group.kind);
        if (group.kind !== 'builtin') items.sort((a, b) => collator.compare(a.label, b.label));
        if (!items.length) continue;
        html += `<div class="gw-group-title">${escapeHtml(group.title)}</div>`;
        for (const item of items) {
            const checked = excluded.includes(item.id);
            const showId = item.label !== item.id && item.kind !== 'builtin' && !PROMPT_OWNERS[item.id];
            const subChecked = item.subs ? item.subs.filter(sub => excluded.includes(sub.id)).length : 0;
            html += `
                <label class="gw-row${checked ? ' gw-excluded' : ''}${item.detected ? '' : ' gw-undetected'}" title="${escapeAttr(item.id)}">
                    <input type="checkbox" data-ext="${escapeAttr(item.id)}" ${checked ? 'checked' : ''}${!checked && subChecked ? ' data-partial="1"' : ''} />
                    <span class="gw-row-label">${escapeHtml(item.label)}</span>
                    ${showId ? `<span class="gw-row-sub">${escapeHtml(item.id)}</span>` : ''}
                    ${!checked && subChecked ? `<span class="gw-row-sub">${subChecked}/${item.subs.length}</span>` : ''}
                    ${item.detected ? '' : '<span class="gw-row-sub">감지 안 됨</span>'}
                </label>`;
            if (!item.subs) continue;
            html += '<div class="gw-subrows">';
            for (const sub of item.subs) {
                const own = excluded.includes(sub.id);
                // 전체를 체크하면 세부 항목은 모두 빠지므로 체크된 채로 잠근다
                html += `
                    <label class="gw-row gw-subrow${checked || own ? ' gw-excluded' : ''}${checked ? ' gw-locked' : ''}" title="${escapeAttr(sub.id)}">
                        <input type="checkbox" data-ext="${escapeAttr(sub.id)}" ${checked || own ? 'checked' : ''} ${checked ? 'disabled' : ''} />
                        <span class="gw-row-label">${escapeHtml(sub.label)}</span>
                        ${sub.label !== sub.id ? `<span class="gw-row-sub">${escapeHtml(sub.id)}</span>` : ''}
                    </label>`;
            }
            if (PROMPT_OWNERS[item.id]?.note) html += `<p class="gw-hint gw-subnote">${escapeHtml(PROMPT_OWNERS[item.id].note)}</p>`;
            html += '</div>';
        }
    }
    container.innerHTML = html || '<div class="gw-empty">감지된 확장 프롬프트가 없습니다.</div>';
    // 세부 항목 일부만 고른 확장은 반쯤 체크된 모양으로
    for (const cb of container.querySelectorAll('input[data-partial]')) cb.indeterminate = true;
    updateSectionMeta();
}

// ── World Info exclusion (현재 채팅 기준) ──
const wiState = {
    loaded: false,
    /** 생성 중이라 갱신을 미뤘는지 */
    stale: false,
    /** @type {Map<string, object[]>} 현재 채팅에 들어가는 책 → 항목 */
    books: new Map(),
    filter: 'all',
    query: '',
    /** 펼쳐 둔 책 */
    open: new Set(),
};
let wiLoadToken = 0;

function getWIEntryLabel(entry) {
    if (entry.comment) return String(entry.comment);
    if (Array.isArray(entry.key) && entry.key.length) return entry.key.join(', ');
    return `UID ${entry.uid}`;
}

/** 현재 채팅의 책 중 대필에서 빠지는 항목 수 */
function countCurrentWIExcluded() {
    let n = 0;
    for (const [book, entries] of wiState.books) {
        if (isWIBookExcluded(book)) n += entries.length;
        else n += entries.filter(e => isWIEntryExcluded(book, e.uid)).length;
    }
    return n;
}

/** 현재 채팅에 없는 책에 걸린 제외 설정 */
function getOtherChatExclusions() {
    const s = getSettings();
    const current = new Set(wiState.books.keys());
    return {
        books: (s.excludedWIBooks || []).filter(b => !current.has(b)),
        entries: (s.excludedWIEntries || []).filter(e => !current.has(e.world)),
    };
}

// ── 화면에 보일 때만 목록 갱신 ──
// 설정 패널·섹션이 닫혀 있거나 스크롤 밖에 있으면 무거운 작업(월드인포 전체 로딩 등)을 미뤄 두고,
// 실제로 보이게 되는 순간 한 번만 실행한다.
const lazySections = {
    wi: { visible: false, pending: true, run: () => loadWIEntries() },
    prompts: { visible: false, pending: true, run: () => populateExcludedExtensionsList() },
};

function requestSectionRefresh(id) {
    const sec = lazySections[id];
    if (!sec) return;
    sec.pending = true;
    if (sec.visible) {
        sec.pending = false;
        sec.run();
    }
}

function observeLazySections() {
    const bodies = Object.keys(lazySections)
        .map(id => [id, document.querySelector(`#gw_settings_content .gw-sec[data-sec="${id}"] > .gw-sec-body`)])
        .filter(([, el]) => el);

    if (typeof IntersectionObserver !== 'function') {
        // 구형 환경: 섹션이 펼쳐져 있으면 보이는 것으로 간주
        for (const [id] of bodies) lazySections[id].visible = isSectionOpen(id);
        for (const [id] of bodies) if (lazySections[id].visible) requestSectionRefresh(id);
        return;
    }

    const observer = new IntersectionObserver((records) => {
        for (const record of records) {
            const sec = lazySections[record.target.dataset.lazy];
            if (!sec) continue;
            sec.visible = record.isIntersecting;
            if (sec.visible && sec.pending) {
                sec.pending = false;
                sec.run();
            }
        }
    });
    for (const [id, el] of bodies) {
        el.dataset.lazy = id;
        observer.observe(el);
    }
}

function refreshWIListIfVisible() {
    requestSectionRefresh('wi');
}

async function loadWIEntries() {
    const container = document.querySelector('#gw_wi_exclusion_list');
    if (!container) return;

    // 대필 중에는 월드인포 필터가 걸려 있어 목록이 왜곡되므로 끝난 뒤에 불러온다
    if (isGenerating) {
        wiState.stale = true;
        return;
    }
    wiState.stale = false;
    lazySections.wi.pending = false;

    if (!wiState.loaded) {
        container.innerHTML = '<div class="gw-empty"><i class="fa-solid fa-spinner fa-spin"></i> 불러오는 중...</div>';
    }

    const token = ++wiLoadToken;
    try {
        const entries = await getSortedEntries();
        if (token !== wiLoadToken) return;

        const books = new Map();
        for (const entry of entries) {
            if (entry.disable) continue; // 비활성 항목은 어차피 들어가지 않음
            const bookName = String(entry.world || '');
            if (!bookName) continue;
            if (!books.has(bookName)) books.set(bookName, []);
            books.get(bookName).push(entry);
        }
        wiState.books = new Map([...books.entries()].sort((a, b) => collator.compare(a[0], b[0])));
        wiState.loaded = true;
    } catch (err) {
        if (token !== wiLoadToken) return;
        console.error('[ST-ghostwrite] Failed to load WI entries:', err);
        container.innerHTML = '<div class="gw-empty gw-error">월드인포를 불러오지 못했습니다.</div>';
        return;
    }

    renderWIList();
    renderWIOther();
    updateSectionMeta();
}

function updateWIBookState(bookEl) {
    const book = bookEl.dataset.book;
    const entries = wiState.books.get(book) || [];
    const bookExcluded = isWIBookExcluded(book);

    bookEl.classList.toggle('gw-excluded', bookExcluded);
    const bookCb = bookEl.querySelector('.gw-wi-book-cb');
    if (bookCb) bookCb.checked = bookExcluded;

    bookEl.querySelectorAll('.gw-wi-entry').forEach(row => {
        const cb = row.querySelector('input');
        const excluded = bookExcluded || isWIEntryExcluded(book, row.dataset.uid);
        cb.checked = excluded;
        cb.disabled = bookExcluded;
        row.classList.toggle('gw-excluded', excluded);
    });

    const count = entries.filter(e => isWIEntryExcluded(book, e.uid)).length;
    const badge = bookEl.querySelector('.gw-wi-badge');
    if (badge) {
        badge.classList.toggle('gw-badge-on', bookExcluded || count > 0);
        if (bookExcluded) badge.textContent = '전체 제외';
        else if (count) badge.textContent = `${count}/${entries.length} 제외`;
        else badge.textContent = `${entries.length}개`;
    }
}

/** 책 하나에 한 번에 그리는 항목 수 (나머지는 '더 보기'로) */
const WI_ROW_LIMIT = 100;
/** 책별로 지금 표시 대상인 항목 (검색·필터 적용 후) */
const wiVisibleRows = new Map();

function wiEntriesHtml(entries, limit = WI_ROW_LIMIT) {
    let html = '';
    const count = Math.min(entries.length, limit);
    for (let i = 0; i < count; i++) {
        const entry = entries[i];
        const label = escapeHtml(getWIEntryLabel(entry));
        html += `<label class="gw-row gw-wi-entry" data-uid="${escapeAttr(entry.uid)}"><input type="checkbox" /><span class="gw-row-label" title="${label}">${label}</span></label>`;
    }
    if (entries.length > count) {
        html += `<button type="button" class="gw-wi-more">${entries.length - count}개 더 보기</button>`;
    }
    return html;
}

function renderWIList() {
    const container = document.querySelector('#gw_wi_exclusion_list');
    if (!container) return;

    document.querySelectorAll('#gw_wi_filter button').forEach(btn => {
        btn.classList.toggle('gw-active', btn.dataset.filter === wiState.filter);
    });

    if (!wiState.books.size) {
        container.innerHTML = '<div class="gw-empty">지금 채팅에 연결된 월드인포가 없습니다.</div>';
        return;
    }

    const q = wiState.query.trim().toLowerCase();
    const onlyExcluded = wiState.filter === 'excluded';
    const scrollTop = container.scrollTop;

    wiVisibleRows.clear();
    let html = '';
    for (const [book, entries] of wiState.books) {
        const bookExcluded = isWIBookExcluded(book);
        const bookMatch = !q || book.toLowerCase().includes(q);
        const rows = entries.filter(e => {
            if (onlyExcluded && !bookExcluded && !isWIEntryExcluded(book, e.uid)) return false;
            return bookMatch || getWIEntryLabel(e).toLowerCase().includes(q);
        });
        if (!rows.length) continue;
        wiVisibleRows.set(book, rows);

        const open = wiState.open.has(book) || !!q || onlyExcluded;
        html += `
            <div class="gw-wi-book${open ? ' gw-open' : ''}" data-book="${escapeAttr(book)}">
                <div class="gw-wi-book-head">
                    <i class="fa-solid fa-caret-right gw-wi-caret"></i>
                    <span class="gw-wi-book-name" title="${escapeAttr(book)}">${escapeHtml(book)}</span>
                    <span class="gw-wi-badge"></span>
                    <label class="gw-wi-book-toggle" title="이 책의 모든 항목을 대필에서 제외">
                        <input type="checkbox" class="gw-wi-book-cb" /> 전체
                    </label>
                </div>
                <div class="gw-wi-entries"${open ? '' : ' data-lazy="1"'}>${open ? wiEntriesHtml(rows) : ''}</div>
            </div>`;
    }

    container.innerHTML = html || `<div class="gw-empty">${onlyExcluded && !q ? '이 채팅에서 제외한 월드인포가 없습니다.' : '검색 결과가 없습니다.'}</div>`;
    container.querySelectorAll('.gw-wi-book').forEach(updateWIBookState);
    container.scrollTop = scrollTop;
}

function renderWIOther() {
    const el = document.querySelector('#gw_wi_other');
    if (!el) return;
    if (!wiState.loaded) {
        el.innerHTML = '';
        return;
    }
    const { books, entries } = getOtherChatExclusions();
    const n = books.length + entries.length;
    el.innerHTML = n
        ? `<i class="fa-solid fa-circle-info"></i>
           <span>다른 채팅용 제외 설정 ${n}개는 숨겨져 있어요. 해당 책이 들어가는 채팅에서는 계속 적용됩니다.</span>
           <button type="button" class="menu_button gw-link-btn" id="gw_wi_other_manage">관리</button>`
        : '';
}

/** 현재 채팅에 없는 책의 제외 설정을 팝업에서 확인·해제 */
async function openOtherWIPopup() {
    const root = document.createElement('div');
    root.className = 'gw-settings gw-popup-wi';

    const render = async () => {
        const { books, entries } = getOtherChatExclusions();
        if (!books.length && !entries.length) {
            root.innerHTML = '<div class="gw-empty">다른 채팅용 제외 설정이 없습니다.</div>';
            return;
        }

        const byBook = new Map();
        for (const b of books) byBook.set(b, { whole: true, uids: [] });
        for (const e of entries) {
            if (!byBook.has(e.world)) byBook.set(e.world, { whole: false, uids: [] });
            byBook.get(e.world).uids.push(Number(e.uid));
        }

        const data = new Map();
        await Promise.all([...byBook.keys()].map(async (book) => {
            try {
                data.set(book, (await loadWorldInfo(book))?.entries || null);
            } catch {
                data.set(book, null);
            }
        }));

        let html = `<div class="gw-summary-head"><span>다른 채팅용 제외 설정 (${books.length + entries.length})</span>
            <button type="button" class="menu_button gw-summary-clear">모두 해제</button></div>`;
        for (const book of [...byBook.keys()].sort(collator.compare)) {
            const info = byBook.get(book);
            const bookData = data.get(book);
            html += `<div class="gw-summary-book" data-book="${escapeAttr(book)}">
                <div class="gw-summary-book-name"><i class="fa-solid fa-book"></i> ${escapeHtml(book)}${bookData ? '' : ' <span class="gw-row-sub">(찾을 수 없는 책)</span>'}</div>
                <div class="gw-chips">`;
            if (info.whole) {
                html += `<span class="gw-chip gw-chip-book">책 전체<button type="button" class="gw-chip-x" data-type="book" title="해제">×</button></span>`;
            }
            for (const uid of info.uids) {
                const entry = bookData ? Object.values(bookData).find(x => Number(x.uid) === uid) : null;
                const label = entry ? getWIEntryLabel(entry) : `UID ${uid}`;
                html += `<span class="gw-chip${info.whole ? ' gw-chip-dim' : ''}" title="${escapeAttr(label)}">${escapeHtml(label)}<button type="button" class="gw-chip-x" data-type="entry" data-uid="${uid}" title="해제">×</button></span>`;
            }
            html += '</div></div>';
        }
        root.innerHTML = html;
    };

    root.addEventListener('click', async (e) => {
        const x = e.target.closest('.gw-chip-x');
        if (x) {
            const book = x.closest('.gw-summary-book').dataset.book;
            if (x.dataset.type === 'book') setWIBookExcluded(book, false);
            else setWIEntryExcluded(book, x.dataset.uid, false);
            await render();
            return;
        }
        if (e.target.closest('.gw-summary-clear')) {
            const ok = await callGenericPopup('다른 채팅용 월드인포 제외 설정을 모두 해제할까요?', POPUP_TYPE.CONFIRM);
            if (!ok) return;
            const { books, entries } = getOtherChatExclusions();
            const s = getSettings();
            const bookSet = new Set(books);
            const entrySet = new Set(entries.map(en => normalizeWIEntryKey(en.world, en.uid)));
            s.excludedWIBooks = (s.excludedWIBooks || []).filter(b => !bookSet.has(b));
            s.excludedWIEntries = (s.excludedWIEntries || []).filter(en => !entrySet.has(normalizeWIEntryKey(en.world, en.uid)));
            invalidateWIExclusionIndex();
            saveSettings();
            await render();
        }
    });

    await render();
    await callGenericPopup(root, POPUP_TYPE.TEXT, '', { allowVerticalScrolling: true, okButton: '닫기' });
    renderWIOther();
    updateSectionMeta();
}

function bindWIEvents() {
    const container = document.querySelector('#gw_wi_exclusion_list');
    if (!container) return;

    container.addEventListener('click', (e) => {
        const more = e.target.closest('.gw-wi-more');
        if (more) {
            const bookEl = more.closest('.gw-wi-book');
            const list = more.parentElement;
            list.innerHTML = wiEntriesHtml(wiVisibleRows.get(bookEl.dataset.book) || [], Infinity);
            updateWIBookState(bookEl);
            return;
        }

        const head = e.target.closest('.gw-wi-book-head');
        if (!head || e.target.closest('.gw-wi-book-toggle')) return;
        const bookEl = head.parentElement;
        const open = bookEl.classList.toggle('gw-open');
        if (open) wiState.open.add(bookEl.dataset.book);
        else wiState.open.delete(bookEl.dataset.book);

        // 접혀 있던 책은 처음 펼칠 때 항목을 그린다 (검색·필터가 없을 때만 접힌 채로 그려짐)
        const list = bookEl.querySelector('.gw-wi-entries[data-lazy]');
        if (open && list) {
            list.innerHTML = wiEntriesHtml(wiVisibleRows.get(bookEl.dataset.book) || []);
            list.removeAttribute('data-lazy');
            updateWIBookState(bookEl);
        }
    });

    container.addEventListener('change', (e) => {
        const bookEl = e.target.closest('.gw-wi-book');
        if (!bookEl) return;
        if (e.target.classList.contains('gw-wi-book-cb')) {
            setWIBookExcluded(bookEl.dataset.book, e.target.checked);
        } else {
            const row = e.target.closest('.gw-wi-entry');
            if (!row) return;
            setWIEntryExcluded(bookEl.dataset.book, row.dataset.uid, e.target.checked);
        }
        updateWIBookState(bookEl);
        updateSectionMeta(['wi']);
    });

    // 한 글자마다 다시 그리지 않도록 잠깐 모아서 처리
    let searchTimer = null;
    document.querySelector('#gw_wi_search')?.addEventListener('input', function () {
        wiState.query = this.value;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(renderWIList, 150);
    });

    document.querySelectorAll('#gw_wi_filter button').forEach(btn => {
        btn.addEventListener('click', () => {
            wiState.filter = btn.dataset.filter;
            renderWIList();
        });
    });

    document.querySelector('#gw_wi_reload')?.addEventListener('click', () => loadWIEntries());

    document.querySelector('#gw_wi_other')?.addEventListener('click', (e) => {
        if (e.target.closest('#gw_wi_other_manage')) openOtherWIPopup();
    });
}

function bindSettingsEvents() {
    const root = document.querySelector('#gw_settings_content');
    if (!root) return;

    // ── Collapsible sections ──
    root.querySelectorAll('.gw-sec-head').forEach(head => {
        head.addEventListener('click', () => {
            const sec = head.parentElement;
            const id = sec.dataset.sec;
            const open = sec.classList.toggle('gw-open');
            const s = getSettings();
            s.openSections = { ...(s.openSections || {}), [id]: open };
            saveSettings();
            // 목록 갱신은 섹션이 실제로 보이게 될 때 observeLazySections 가 처리한다
        });
    });

    root.querySelector('#gw_enabled')?.addEventListener('change', function () {
        const s = getSettings();
        s.enabled = this.checked;
        saveSettings();
        if (s.enabled) {
            createGhostwriteUI();
        } else {
            panelVisible = false;
            document.querySelector('#gw-left-btn')?.remove();
            document.querySelector('#gw-panel')?.remove();
        }
    });

    // ── Generation model ──
    root.querySelectorAll('#gw_api_mode button').forEach(btn => {
        btn.addEventListener('click', () => {
            getSettings().useMainApi = btn.dataset.mode === 'main';
            saveSettings();
            updateApiModeUI();
        });
    });

    root.querySelector('#gw_connection_profile')?.addEventListener('change', function () {
        getSettings().connectionProfile = this.value;
        saveSettings();
        updateProfileInfo(getConnectionProfiles().find(p => p.id === this.value) || null);
        updateSectionMeta();
    });

    root.querySelector('#gw_refresh_profiles_btn')?.addEventListener('click', () => {
        populateConnectionProfiles();
        toastr.info('연결 프로필 목록을 새로고침했습니다.');
    });

    // ── Template ──
    bindTemplateEvents();

    // ── Extension prompts ──
    root.querySelector('#gw_refresh_ext_list_btn')?.addEventListener('click', () => populateExcludedExtensionsList());
    root.querySelector('#gw_excluded_extensions')?.addEventListener('change', (e) => {
        const cb = e.target;
        if (!cb.matches('input[type="checkbox"][data-ext]')) return;
        const s = getSettings();
        const id = cb.dataset.ext;
        s.excludedExtensions = (s.excludedExtensions || []).filter(x => x !== id);
        if (cb.checked) s.excludedExtensions.push(id);
        cb.closest('.gw-row')?.classList.toggle('gw-excluded', cb.checked);
        saveSettings();
        // 확장 항목·세부 항목은 서로의 표시가 바뀌므로 목록을 다시 그린다
        if (PROMPT_OWNERS[id] || promptOwnerOfKey(id)) populateExcludedExtensionsList();
        else updateSectionMeta(['prompts']);
    });

    // ── World info ──
    root.querySelector('#gw_scan_input')?.addEventListener('change', function () {
        getSettings().scanInputForWI = this.checked;
        saveSettings();
    });
    bindWIEvents();

    // ── Prefill ──
    root.querySelector('#gw_prefill_enabled')?.addEventListener('change', function () {
        getSettings().prefillEnabled = this.checked;
        saveSettings();
        updateSectionMeta();
    });
    root.querySelector('#gw_prefill_prompt')?.addEventListener('input', function () {
        getSettings().prefillPrompt = this.value;
        saveSettings();
        updateSectionMeta();
    });
    root.querySelector('#gw_prefill_depth')?.addEventListener('input', function () {
        const value = parseInt(this.value, 10);
        getSettings().prefillDepth = Number.isFinite(value) ? Math.min(Math.max(value, 0), 100) : 0;
        saveSettings();
        updateSectionMeta();
    });

    // ── Misc ──
    root.querySelector('#gw_play_sound')?.addEventListener('change', function () {
        getSettings().playNotificationSound = this.checked;
        saveSettings();
    });

    root.querySelector('#gw_show_last_prompt')?.addEventListener('click', () => showLastGhostwritePrompt());

    root.querySelector('#gw_close_on_send')?.addEventListener('change', function () {
        getSettings().closeOnSend = this.checked;
        saveSettings();
    });

    root.querySelector('#gw_max_history')?.addEventListener('input', function () {
        const s = getSettings();
        s.maxHistory = parseInt(this.value, 10) || defaultSettings.maxHistory;
        const valEl = document.querySelector('#gw_max_history_val');
        if (valEl) valEl.textContent = s.maxHistory;
        if (s.inputHistory && s.inputHistory.length > s.maxHistory) {
            s.inputHistory = s.inputHistory.slice(0, s.maxHistory);
        }
        saveSettings();
    });
}

// ══════════════════════════════════════════════════════
//  INITIALIZATION
// ══════════════════════════════════════════════════════

(function init() {
    migrateSettings();
    createSettingsUI();

    if (getSettings().enabled) {
        const tryCreate = () => {
            if (document.querySelector('#send_form')) {
                createGhostwriteUI();
            } else {
                setTimeout(tryCreate, 500);
            }
        };
        tryCreate();
    }

    let chatChangeTimer = null;
    eventSource.on(event_types.CHAT_CHANGED, () => {
        if (getSettings().enabled) {
            setTimeout(() => createGhostwriteUI(), 300);
        }
        // 채팅이 바뀌면 제외 목록도 새 채팅 기준으로 갱신
        wiState.open.clear();
        // 이전 채팅 기준 데이터는 버린다 (보이지 않으면 다음에 보일 때 불러옴)
        wiState.loaded = false;
        updateSectionMeta(['wi']);
        clearTimeout(chatChangeTimer);
        chatChangeTimer = setTimeout(() => {
            requestSectionRefresh('prompts');
            requestSectionRefresh('wi');
        }, 800);
    });

    // 메시지 전송 시 대필 칸 닫기 (옵션)
    const sentEvent = event_types.MESSAGE_SENT || event_types.USER_MESSAGE_RENDERED;
    if (sentEvent) {
        eventSource.on(sentEvent, () => {
            if (getSettings().closeOnSend && panelVisible) togglePanel();
        });
    }

    // 월드인포 편집/전역 책 변경 시 (편집 중에는 자주 발생하므로 묶어서 처리)
    let wiUpdateTimer = null;
    const onWIChanged = () => {
        if (!wiState.loaded) return;
        clearTimeout(wiUpdateTimer);
        wiUpdateTimer = setTimeout(refreshWIListIfVisible, 600);
    };
    if (event_types.WORLDINFO_UPDATED) eventSource.on(event_types.WORLDINFO_UPDATED, onWIChanged);
    if (event_types.WORLDINFO_SETTINGS_UPDATED) eventSource.on(event_types.WORLDINFO_SETTINGS_UPDATED, onWIChanged);

    // Connection Manager 프로필이 바뀌면 드롭다운 갱신
    for (const type of ['CONNECTION_PROFILE_CREATED', 'CONNECTION_PROFILE_UPDATED', 'CONNECTION_PROFILE_DELETED']) {
        if (event_types[type]) eventSource.on(event_types[type], () => populateConnectionProfiles());
    }

    console.log('[ST-ghostwrite] Extension loaded');
})();
