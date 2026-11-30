// ST-Ghostwrite Extension
// 대필 입력 및 실행 확장 프로그램
// ─────────────────────────────────────────────────────

import {
    eventSource,
    event_types,
    saveSettingsDebounced,
    getRequestHeaders,
    setExtensionPrompt,
    extension_prompt_types,
    extension_prompt_roles,
} from '../../../../script.js';

import { extension_settings, getContext } from '../../../extensions.js';
import { getSortedEntries, loadWorldInfo } from '../../../world-info.js';
import { callGenericPopup, POPUP_TYPE } from '../../../popup.js';

const MODULE_NAME = 'ST-ghostwrite';

// ── Default instruction template ──────────────────────
const DEFAULT_INSTRUCTION_TEMPLATE = `You are {{user}}. Next story development: [대필]`;

// ── Default Settings ──────────────────────────────────
const defaultSettings = {
    enabled: true,
    // Generation mode: true = 메인 API 모델(현재 연결), false = 실리태번 연결 프로필 사용
    useMainApi: true,
    // 연결 프로필 ID (useMainApi가 false일 때 사용)
    connectionProfile: '',
    // 대필 완료 시 알림음 재생 여부 (ST-Customizer 연동)
    playNotificationSound: true,
    // Instruction template
    instructionTemplate: DEFAULT_INSTRUCTION_TEMPLATE,
    // Template presets { name: templateString }
    templatePresets: { 'Default': DEFAULT_INSTRUCTION_TEMPLATE },
    // History
    inputHistory: [],
    maxHistory: 30,
    // Extensions to exclude during ghostwrite (by extension folder name)
    excludedExtensions: [],
    // World Info exclusion: entire books or specific entries
    excludedWIBooks: [],       // ['bookName1', 'bookName2']
    excludedWIEntries: [],     // [{ world: 'bookName', uid: 0 }, ...]
    // 대필 입력 내용도 월드인포 키워드 스캔에 포함
    scanInputForWI: true,
    // Persist active draft input
    draftInput: '',
};

// ── State ─────────────────────────────────────────────
let panelVisible = false;
let isGenerating = false;

// ── Settings Management ───────────────────────────────
function getSettings() {
    if (!extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = JSON.parse(JSON.stringify(defaultSettings));
    }
    const s = extension_settings[MODULE_NAME];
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
function promptIdMatchesKey(id, key) {
    if (id === key) return true;
    if (id === 'DEPTH_PROMPT') return /^DEPTH_PROMPT_\d+$/.test(key);
    return false;
}

function classifyPromptId(id) {
    const builtin = BUILTIN_PROMPTS.find(b => b.id === id);
    if (builtin) return { kind: 'builtin', label: builtin.label };
    if (OPTIONAL_BUILTINS[id]) return { kind: 'builtin', label: OPTIONAL_BUILTINS[id] };
    if (id.startsWith(SCRIPT_INJECT_PREFIX)) return { kind: 'inject', label: id.slice(SCRIPT_INJECT_PREFIX.length) };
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
                .then(m => { if (m?.display_name) extensionDisplayNames.set(norm, String(m.display_name)); })
                .catch(() => { }));
        }
        await Promise.all(jobs);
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
    const runtimeKeys = Object.keys(getContext().extensionPrompts || {});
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
        add(b.id, runtimeKeys.some(k => promptIdMatchesKey(b.id, k) && getContext().extensionPrompts[k]?.value));
    }
    for (const key of runtimeKeys) {
        if (BUILTIN_PROMPTS.some(b => promptIdMatchesKey(b.id, key))) continue;
        add(key, true);
    }
    // 이벤트로 직접 프롬프트를 끼워넣는 확장 (AutoPic 등: promptInjection 설정 보유)
    for (const [name, conf] of Object.entries(extension_settings)) {
        if (name === MODULE_NAME) continue;
        if (conf && typeof conf === 'object' && conf.promptInjection && typeof conf.promptInjection === 'object') {
            add(name, true);
        }
    }
    for (const id of s.excludedExtensions || []) add(String(id), false);

    return Array.from(items.values());
}

/** 현재 런타임 프롬프트 중 제외 대상 키 목록 (+ 아직 없지만 생성 중 만들어질 수 있는 키) */
function getExcludedPromptKeys(settings, ctx) {
    const selected = (settings.excludedExtensions || []).map(String).filter(Boolean);
    const keys = new Set();
    for (const key of Object.keys(ctx?.extensionPrompts || {})) {
        if (selected.some(id => promptIdMatchesKey(id, key))) keys.add(key);
    }
    for (const id of selected) keys.add(id);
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

function isWIBookExcluded(book) {
    return (getSettings().excludedWIBooks || []).includes(book);
}

function isWIEntryExcluded(book, uid) {
    return (getSettings().excludedWIEntries || []).some(e => e.world === book && Number(e.uid) === Number(uid));
}

function setWIBookExcluded(book, excluded) {
    const s = getSettings();
    s.excludedWIBooks = (s.excludedWIBooks || []).filter(b => b !== book);
    if (excluded) s.excludedWIBooks.push(book);
    saveSettings();
}

function setWIEntryExcluded(book, uid, excluded) {
    const s = getSettings();
    uid = Number(uid);
    s.excludedWIEntries = (s.excludedWIEntries || []).filter(e => !(e.world === book && Number(e.uid) === uid));
    if (excluded) s.excludedWIEntries.push({ world: book, uid });
    saveSettings();
}

/** 구버전 설정 자동 정리 (한 번만 실행) */
function migrateSettings() {
    const s = getSettings();
    if ((s.exclusionVersion || 0) >= 3) return;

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
    s.exclusionVersion = 3;
    saveSettings();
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
    const profiles = extension_settings?.connectionManager?.profiles || [];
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

function buildInstructionPrompt(userInput) {
    const settings = getSettings();
    const template = settings.instructionTemplate || DEFAULT_INSTRUCTION_TEMPLATE;
    // Replace [대필] macro with user input
    return template.replace(/\[대필\]/g, userInput);
}

async function runImpersonate(userInput) {
    const ctx = getContext();
    const settings = getSettings();
    const instruction = buildInstructionPrompt(userInput);

    // 지시문을 quiet prompt 로 넘긴다 (/impersonate <지시문> 과 동일한 경로).
    // 채팅 깊이 0 이 아니라 프롬프트 맨 끝(프리셋의 Chat History 아래 항목과 사칭 프롬프트 뒤)에 들어간다.
    // 슬래시 명령 문자열에 넣지 않으므로 입력에 '|' 등이 있어도 깨지지 않는다.
    if (document.body.dataset.generating) {
        throw new Error('다른 응답을 생성하는 중입니다. 끝난 뒤 다시 시도하세요.');
    }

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
    } catch (err) {
        console.error('[ST-ghostwrite] Generation error:', err);
        throw err;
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
    const settings = getSettings();
    if (!settings.playNotificationSound) return;

    try {
        const stc = extension_settings?.['ST-Customizer']?.notification;

        // 1. ST-Customizer가 존재하는 경우: 커스텀 사운드 및 볼륨 설정이 적용된 테스트 이벤트 트리거
        if (stc) {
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

async function doGhostwrite() {
    const settings = getSettings();
    const input = document.querySelector('#gw-input');
    if (!input) return;

    const userInput = input.value.trim();
    if (!userInput) {
        toastr.warning('대필할 내용을 입력하세요.');
        return;
    }

    // Save to history
    addToHistory(userInput);

    isGenerating = true;
    updateGenerateButton();

    let restoreConnection = null;
    let wiLoadFilterHandler = null;
    let wiFilterState = null;
    let restorePrompts = null;
    const savedInjectionFlags = new Map(); // extensionName → original enabled value

    try {
        const ctx = getContext();

        // ── WI exclusion: filter scan input arrays (safe, does not touch stored WI data) ──
        wiFilterState = { active: true };
        wiLoadFilterHandler = createWILoadFilterHandler(settings, wiFilterState);
        eventSource.on(event_types.WORLDINFO_ENTRIES_LOADED, wiLoadFilterHandler);

        // ── Layer 1: Hide extensionPrompts entries for the duration of generation ──
        // Handles setExtensionPrompt()-based injections, including ones that are
        // rewritten mid-generation (e.g. Author's Note). Restored in finally.
        restorePrompts = hideExtensionPrompts(getExcludedPromptKeys(settings, ctx));

        // ── Layer 2: Temporarily suppress event-based prompt injection ──
        // Some extensions (st-image-auto-generation, AutoPic, etc.) inject
        // prompts by directly modifying eventData.chat in the
        // CHAT_COMPLETION_PROMPT_READY event, bypassing the extensionPrompts
        // cache entirely. They all check promptInjection.enabled before
        // injecting, so we temporarily set it to false for excluded extensions.
        // The original value is restored in the finally block.
        for (const name of (settings.excludedExtensions || [])) {
            const extConf = extension_settings[name];
            if (!extConf?.promptInjection || extConf.promptInjection.enabled === undefined) continue;
            savedInjectionFlags.set(name, extConf.promptInjection.enabled);
            extConf.promptInjection.enabled = false;
        }

        // ── Connection profile swap ──
        // If not using main API, swap to the selected connection profile before running pipeline
        if (!settings.useMainApi) {
            if (!settings.connectionProfile) {
                toastr.warning('선택된 연결 프로필이 없습니다. 설정에서 연결 프로필을 선택하거나 메인 API 사용을 켜주세요.');
                isGenerating = false;
                updateGenerateButton();
                return;
            }
            restoreConnection = await swapConnectionProfile(settings.connectionProfile);
        }

        const result = await runImpersonate(userInput);

        if (result) {
            toastr.success('대필 완료!');
            playGhostwriteNotification();
        } else {
            toastr.warning('대필 결과가 비어 있습니다.');
        }
    } catch (err) {
        console.error('[ST-ghostwrite] Generation error:', err);
        toastr.error('대필 실패: ' + (err.message || err));
    } finally {
        // ── Restore hidden extension prompts ──
        if (restorePrompts) restorePrompts();

        // ── Restore event-based injection flags ──
        for (const [name, originalEnabled] of savedInjectionFlags) {
            try {
                if (extension_settings[name]?.promptInjection) {
                    extension_settings[name].promptInjection.enabled = originalEnabled;
                }
            } catch (e) {
                console.warn(`[ST-ghostwrite] Injection flag restore failed for ${name}`, e);
            }
        }

        if (wiFilterState) wiFilterState.active = false;

        // Remove WI filter hook if still registered
        if (wiLoadFilterHandler) {
            eventSource.removeListener(event_types.WORLDINFO_ENTRIES_LOADED, wiLoadFilterHandler);
        }

        // ── Restore original connection profile/state ──
        try {
            if (restoreConnection) {
                await restoreConnection();
            }
        } catch (e) {
            console.warn('[ST-ghostwrite] Connection restore failed', e);
        }

        isGenerating = false;
        updateGenerateButton();
    }
}

function cancelGhostwrite() {
    if (isGenerating) {
        try {
            const ctx = getContext();
            ctx.stopGeneration();
        } catch (_) { /* ignore */ }
    }
    isGenerating = false;
    updateGenerateButton();
}

// ── History Management ────────────────────────────────
function addToHistory(text) {
    const settings = getSettings();
    if (!settings.inputHistory) settings.inputHistory = [];

    // Remove duplicates
    const idx = settings.inputHistory.indexOf(text);
    if (idx !== -1) settings.inputHistory.splice(idx, 1);

    // Add to front
    settings.inputHistory.unshift(text);

    // Trim to max
    if (settings.inputHistory.length > (settings.maxHistory || 30)) {
        settings.inputHistory = settings.inputHistory.slice(0, settings.maxHistory || 30);
    }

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
                            <span style="font-size: 14px !important;">대필</span>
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
                textarea.style.height = 'auto';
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

/**
 * 텍스트 내용에 맞춰 인풋창 높이 조절
 */
function updateInputHeight() {
    // No-op - height managed by CSS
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

    if (isGenerating) {
        btn.innerHTML = '<i class="fa-solid fa-stop"></i><span style="font-size: 14px !important;">중지</span>';
        btn.classList.add('gw-generating');
    } else {
        btn.innerHTML = '<i class="fa-solid fa-feather-pointed"></i><span style="font-size: 14px !important;">대필</span>';
        btn.classList.remove('gw-generating');
    }
}

// ── History Modal ─────────────────────────────────────
function openHistoryModal() {
    const settings = getSettings();
    const history = settings.inputHistory || [];

    // Remove existing modal
    closeHistoryModal();

    const modal = document.createElement('div');
    modal.id = 'gw-history-modal';
    modal.className = 'gw-history-modal';
    modal.innerHTML = `
        <div class="gw-history-content">
            <div class="gw-history-header">
                <h3><i class="fa-solid fa-clock-rotate-left"></i> 대필 히스토리</h3>
                <button class="gw-history-close" title="닫기"><i class="fa-solid fa-xmark"></i></button>
            </div>
            <div class="gw-history-list">
                ${history.length === 0
            ? '<div class="gw-history-empty">히스토리가 비어 있습니다.</div>'
            : history.map((item, idx) => `
                        <div class="gw-history-item" data-index="${idx}">
                            <div class="gw-history-text">${escapeHtml(item)}</div>
                            <div class="gw-history-item-actions">
                                <button class="gw-history-load" data-index="${idx}" title="불러오기">
                                    <i class="fa-solid fa-arrow-rotate-left"></i>
                                </button>
                                <button class="gw-history-delete" data-index="${idx}" title="삭제">
                                    <i class="fa-solid fa-trash"></i>
                                </button>
                            </div>
                        </div>
                    `).join('')
        }
            </div>
            ${history.length > 0 ? `
            <div class="gw-history-footer">
                <button id="gw-history-clear-all" class="gw-history-clear-btn">
                    <i class="fa-solid fa-trash-can"></i> 전체 삭제
                </button>
            </div>
            ` : ''}
        </div>
    `;

    document.body.appendChild(modal);

    // Close on clicking outside content
    modal.addEventListener('click', (e) => {
        if (e.target === modal) closeHistoryModal();
    });
    modal.querySelector('.gw-history-close')?.addEventListener('click', closeHistoryModal);

    modal.querySelectorAll('.gw-history-load').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            loadFromHistory(parseInt(btn.dataset.index));
        });
    });

    modal.querySelectorAll('.gw-history-delete').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            removeFromHistory(parseInt(btn.dataset.index));
            openHistoryModal();
        });
    });

    modal.querySelector('#gw-history-clear-all')?.addEventListener('click', () => {
        const settings = getSettings();
        settings.inputHistory = [];
        saveSettings();
        openHistoryModal();
    });
}

function closeHistoryModal() {
    const modal = document.querySelector('#gw-history-modal');
    if (modal) modal.remove();
}

// ══════════════════════════════════════════════════════
//  SETTINGS PANEL
// ══════════════════════════════════════════════════════

function createSettingsUI() {
    const settings = getSettings();

    const html = `
        <div class="gw-settings" id="gw_settings_content">
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>✍️ 대필</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <label class="checkbox_label" style="margin: 5px 0 10px;">
                        <input type="checkbox" id="gw_enabled" ${settings.enabled ? 'checked' : ''} />
                        <span>대필 활성화</span>
                    </label>
                    <hr>

                    <label class="checkbox_label" style="margin: 5px 0 10px;">
                        <input type="checkbox" id="gw_use_main_api" ${settings.useMainApi ? 'checked' : ''} />
                        <span>메인 API 모델 사용</span>
                    </label>
                    <div style="font-size: 11px!important; opacity: 0.7; margin-bottom: 8px;">
                        체크 해제 시 SillyTavern에 저장된 연결 프로필(Connection Profile)을 선택하여 대필에 사용합니다.
                    </div>

                    <div id="gw_profile_settings" style="${settings.useMainApi ? 'display:none;' : ''}">
                        <div style="margin-bottom:10px;">
                            <label>대필용 연결 프로필</label>
                            <div style="display:flex; gap:6px; margin-top:4px; align-items:center;">
                                <select id="gw_connection_profile" class="text_pole" style="flex:1;">
                                    <option value="">-- 연결 프로필 선택 --</option>
                                </select>
                                <button id="gw_refresh_profiles_btn" class="menu_button" style="font-size:11px!important; gap:4px; min-width:0; padding:6px 10px;" title="연결 프로필 새로고침">
                                    <i class="fa-solid fa-rotate"></i>
                                </button>
                            </div>
                            <div id="gw_selected_profile_info" style="font-size: 11px!important; opacity: 0.8; margin-top: 5px; line-height: 1.4;"></div>
                        </div>
                    </div>
                    <hr>

                    <label class="checkbox_label" style="margin: 5px 0 10px;">
                        <input type="checkbox" id="gw_play_sound" ${settings.playNotificationSound ? 'checked' : ''} />
                        <span>대필 완료 시 알림음 재생</span>
                    </label>
                    <div style="font-size: 11px!important; opacity: 0.7; margin-bottom: 8px;">
                        대필 생성이 완료되었을 때 알림음을 재생합니다 (ST-Customizer 커스텀 사운드 연동).
                    </div>
                    <hr>

                    <div style="margin-bottom:10px;">
                        <label>히스토리 최대 저장 수: <span id="gw_max_history_val">${settings.maxHistory || 10}</span></label>
                        <input type="range" id="gw_max_history" class="text_pole" min="1" max="30" value="${settings.maxHistory || 10}" style="width:100%;" />
                    </div>
                    <hr>

                    <div style="margin-bottom:10px;">
                        <div class="gw-section-head">
                            <label>대필 시 제외할 확장 프롬프트</label>
                            <button id="gw_refresh_ext_list_btn" class="menu_button gw-mini-btn" title="목록 새로고침">
                                <i class="fa-solid fa-rotate"></i>
                            </button>
                        </div>
                        <div class="gw-hint">
                            체크한 항목은 대필할 때만 빠지고, 일반 메시지에는 그대로 들어갑니다.
                            채팅을 연 상태에서 새로고침하면 지금 쓰이는 프롬프트가 모두 표시됩니다.
                        </div>
                        <div id="gw_excluded_extensions" class="gw-box" style="max-height:220px;"></div>
                    </div>
                    <hr>

                    <div style="margin-bottom:10px;">
                        <label>대필 시 월드인포</label>
                        <div class="gw-hint">
                            기본은 <b>모든 월드인포 포함</b>입니다. 대필에서 빼고 싶은 항목만 체크하세요.
                            <b>책 전체</b>를 체크하면 그 책의 모든 항목이 빠집니다.
                        </div>
                        <label class="checkbox_label" style="margin: 4px 0 8px;">
                            <input type="checkbox" id="gw_scan_input" ${settings.scanInputForWI ? 'checked' : ''} />
                            <span>대필 입력 내용의 키워드로도 월드인포 발동</span>
                        </label>
                        <button id="gw_load_wi" class="menu_button" style="margin-bottom:6px; width:100%; gap: 5px; font-size: 12px !important;padding: 6px 0;">
                            <i class="fa-solid fa-book-open"></i> 현재 채팅의 월드인포 불러오기
                        </button>
                        <div id="gw_wi_exclusion_list" class="gw-box" style="max-height:260px;"></div>
                        <div id="gw_wi_excluded_summary" class="gw-box gw-summary" style="margin-top:6px; max-height:200px;"></div>
                    </div>
                    <hr>

                    <div style="margin-bottom:10px;">
                        <label>대필 지시문 템플릿</label>
                        <div style="font-size: 11px!important; opacity: 0.7; margin-bottom: 4px;">
                            <code>[대필]</code>이 유저 입력으로 대체됩니다. <code>{{user}}</code> 등 ST 매크로 사용 가능.
                        </div>
                        <div style="display:flex; gap:6px; margin-bottom:6px; align-items:center;">
                            <select id="gw_template_preset_select" class="text_pole" style="flex:1; height:auto; font-size:12px !important;box-sizing: border-box;">
                                <option value="">-- 템플릿 선택 --</option>
                            </select>
                        </div>
                        <div style="display:flex; gap:4px; margin-bottom:6px; flex-wrap:wrap;">
                            <button id="gw_tpl_new" class="menu_button" style="flex:1; font-size:11px!important; gap:4px; min-width:0;padding: 6px 0;" title="새 템플릿">
                                <i class="fa-solid fa-plus"></i> 새로
                            </button>
                            <button id="gw_tpl_save" class="menu_button" style="flex:1; font-size:11px!important; gap:4px; min-width:0;padding: 6px 0;" title="현재 내용 저장">
                                <i class="fa-solid fa-floppy-disk"></i> 저장
                            </button>
                            <button id="gw_tpl_rename" class="menu_button" style="flex:1; font-size:11px!important; gap:4px; min-width:0;padding: 6px 0;" title="이름 변경">
                                <i class="fa-solid fa-pen"></i> 이름
                            </button>
                            <button id="gw_tpl_delete" class="menu_button" style="flex:1; font-size:11px!important; gap:4px; min-width:0;padding: 6px 0;" title="삭제">
                                <i class="fa-solid fa-trash"></i> 삭제
                            </button>
                        </div>
                        <textarea id="gw_instruction_template" class="text_pole" rows="8" style="font-size: 12px!important; font-family: monospace;">${escapeHtml(settings.instructionTemplate || DEFAULT_INSTRUCTION_TEMPLATE)}</textarea>
                    </div>
                </div>
            </div>
        </div>
    `;

    // Append to Extensions settings area
    const settingsContainer = document.querySelector('#extensions_settings2');
    if (settingsContainer) {
        const div = document.createElement('div');
        div.innerHTML = html;
        settingsContainer.appendChild(div.firstElementChild);
    }

    // Bind settings events
    bindSettingsEvents();
    populateConnectionProfiles();
    populateExcludedExtensionsList();
    renderWIExcludedSummary();
}

function populateConnectionProfiles() {
    const select = document.querySelector('#gw_connection_profile');
    if (!select) return;

    const settings = getSettings();
    const profiles = extension_settings?.connectionManager?.profiles || [];

    select.innerHTML = '<option value="">-- 연결 프로필 선택 --</option>';

    if (!Array.isArray(profiles) || profiles.length === 0) {
        select.innerHTML = '<option value="">(저장된 연결 프로필 없음)</option>';
        updateProfileInfo(null);
        return;
    }

    let foundSelected = false;
    for (const profile of profiles) {
        if (!profile || !profile.id) continue;
        const opt = document.createElement('option');
        opt.value = profile.id;
        opt.textContent = profile.name || `프로필 (${profile.id})`;
        if (profile.id === settings.connectionProfile) {
            opt.selected = true;
            foundSelected = true;
        }
        select.appendChild(opt);
    }

    const currentProfile = profiles.find(p => p.id === settings.connectionProfile);
    updateProfileInfo(currentProfile || null);
}

function updateProfileInfo(profile) {
    const infoDiv = document.querySelector('#gw_selected_profile_info');
    if (!infoDiv) return;

    if (!profile) {
        const hasProfiles = Array.isArray(extension_settings?.connectionManager?.profiles) && extension_settings.connectionManager.profiles.length > 0;
        infoDiv.textContent = hasProfiles
            ? '대필에 사용할 연결 프로필을 선택해주세요.'
            : 'SillyTavern 연결 관리자(Connection Manager)에서 프로필을 먼저 생성해주세요.';
        infoDiv.style.opacity = '0.6';
        return;
    }

    const parts = [];
    if (profile.api) parts.push(`API: ${profile.api}`);
    if (profile.model) parts.push(`모델: ${profile.model}`);
    if (profile.preset) parts.push(`프리셋: ${profile.preset}`);

    infoDiv.textContent = parts.length > 0 ? `선택됨: ${parts.join(' | ')}` : `선택됨: ${profile.name}`;
    infoDiv.style.opacity = '0.85';
}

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
    const collator = new Intl.Collator('ko');

    let html = '';
    for (const group of PROMPT_KIND_GROUPS) {
        const items = candidates.filter(c => c.kind === group.kind);
        if (group.kind !== 'builtin') items.sort((a, b) => collator.compare(a.label, b.label));
        if (!items.length) continue;
        html += `<div class="gw-group-title">${escapeHtml(group.title)}</div>`;
        for (const item of items) {
            const checked = excluded.includes(item.id);
            const showId = item.label !== item.id;
            html += `
                <label class="gw-row${checked ? ' gw-excluded' : ''}${item.detected ? '' : ' gw-undetected'}" title="${escapeAttr(item.id)}">
                    <input type="checkbox" data-ext="${escapeAttr(item.id)}" ${checked ? 'checked' : ''} />
                    <span class="gw-row-label">${escapeHtml(item.label)}</span>
                    ${showId && item.kind !== 'builtin' ? `<span class="gw-row-sub">${escapeHtml(item.id)}</span>` : ''}
                    ${item.detected ? '' : '<span class="gw-row-sub">감지 안 됨</span>'}
                </label>`;
        }
    }
    container.innerHTML = html || '<div class="gw-empty">감지된 확장 프롬프트가 없습니다.</div>';

    container.querySelectorAll('input[type="checkbox"]').forEach(cb => {
        cb.addEventListener('change', function () {
            const s = getSettings();
            const id = this.dataset.ext;
            s.excludedExtensions = (s.excludedExtensions || []).filter(e => e !== id);
            if (this.checked) s.excludedExtensions.push(id);
            this.closest('.gw-row')?.classList.toggle('gw-excluded', this.checked);
            saveSettings();
        });
    });
}

// ── World Info exclusion UI ──
let wiListLoaded = false;

function getWIEntryLabel(entry) {
    if (entry.comment) return String(entry.comment);
    if (Array.isArray(entry.key) && entry.key.length) return entry.key.join(', ');
    return `UID ${entry.uid}`;
}

function updateWIBookState(bookEl) {
    const book = bookEl.dataset.book;
    const bookExcluded = isWIBookExcluded(book);
    bookEl.classList.toggle('gw-excluded', bookExcluded);
    const bookCb = bookEl.querySelector('.gw-wi-book-cb');
    if (bookCb) bookCb.checked = bookExcluded;

    let count = 0;
    const rows = bookEl.querySelectorAll('.gw-wi-entry');
    rows.forEach(row => {
        const cb = row.querySelector('input');
        const entryExcluded = isWIEntryExcluded(book, row.dataset.uid);
        if (entryExcluded) count++;
        cb.checked = bookExcluded || entryExcluded;
        cb.disabled = bookExcluded;
        row.classList.toggle('gw-excluded', bookExcluded || entryExcluded);
    });

    const badge = bookEl.querySelector('.gw-wi-badge');
    if (badge) {
        if (bookExcluded) badge.textContent = '전체 제외';
        else if (count) badge.textContent = `${count}/${rows.length} 제외`;
        else badge.textContent = `${rows.length}개 · 모두 포함`;
    }
}

async function populateWIExclusionList() {
    const container = document.querySelector('#gw_wi_exclusion_list');
    if (!container) return;

    container.innerHTML = '<div class="gw-empty"><i class="fa-solid fa-spinner fa-spin"></i> 로딩 중...</div>';

    try {
        const entries = await getSortedEntries();
        wiListLoaded = true;

        const books = new Map();
        for (const entry of entries) {
            if (entry.disable) continue; // 비활성 항목은 어차피 들어가지 않음
            const bookName = entry.world || '(unknown)';
            if (!books.has(bookName)) books.set(bookName, []);
            books.get(bookName).push(entry);
        }

        if (books.size === 0) {
            container.innerHTML = '<div class="gw-empty">현재 채팅에 연결된 월드인포가 없습니다.</div>';
            return;
        }

        let html = '<input type="search" class="text_pole gw-wi-search" placeholder="항목 이름으로 검색" />';
        for (const [bookName, bookEntries] of books) {
            html += `
                <div class="gw-wi-book" data-book="${escapeAttr(bookName)}">
                    <div class="gw-wi-book-head">
                        <i class="fa-solid fa-caret-right gw-wi-caret"></i>
                        <span class="gw-wi-book-name">${escapeHtml(bookName)}</span>
                        <span class="gw-wi-badge"></span>
                        <label class="gw-wi-book-toggle" title="이 책의 모든 항목을 대필에서 제외">
                            <input type="checkbox" class="gw-wi-book-cb" /> 책 전체
                        </label>
                    </div>
                    <div class="gw-wi-entries">
                        ${bookEntries.map(entry => `
                            <label class="gw-row gw-wi-entry" data-uid="${escapeAttr(entry.uid)}" data-search="${escapeAttr(getWIEntryLabel(entry).toLowerCase())}">
                                <input type="checkbox" />
                                <span class="gw-row-label">${escapeHtml(getWIEntryLabel(entry))}</span>
                            </label>`).join('')}
                    </div>
                </div>`;
        }
        container.innerHTML = html;
        container.querySelectorAll('.gw-wi-book').forEach(updateWIBookState);

        container.querySelectorAll('.gw-wi-book-head').forEach(head => {
            head.addEventListener('click', (e) => {
                if (e.target.closest('.gw-wi-book-toggle')) return;
                head.parentElement.classList.toggle('gw-open');
            });
        });

        container.querySelectorAll('.gw-wi-book-cb').forEach(cb => {
            cb.addEventListener('change', function () {
                const bookEl = this.closest('.gw-wi-book');
                setWIBookExcluded(bookEl.dataset.book, this.checked);
                updateWIBookState(bookEl);
                renderWIExcludedSummary();
            });
        });

        container.querySelectorAll('.gw-wi-entry input').forEach(cb => {
            cb.addEventListener('change', function () {
                const bookEl = this.closest('.gw-wi-book');
                const row = this.closest('.gw-wi-entry');
                setWIEntryExcluded(bookEl.dataset.book, row.dataset.uid, this.checked);
                updateWIBookState(bookEl);
                renderWIExcludedSummary();
            });
        });

        container.querySelector('.gw-wi-search')?.addEventListener('input', function () {
            const q = this.value.trim().toLowerCase();
            container.querySelectorAll('.gw-wi-book').forEach(bookEl => {
                let visible = 0;
                const bookMatch = !q || bookEl.dataset.book.toLowerCase().includes(q);
                bookEl.querySelectorAll('.gw-wi-entry').forEach(row => {
                    const show = bookMatch || row.dataset.search.includes(q);
                    row.style.display = show ? '' : 'none';
                    if (show) visible++;
                });
                bookEl.style.display = visible ? '' : 'none';
                bookEl.classList.toggle('gw-open', !!q && visible > 0);
            });
        });
    } catch (err) {
        console.error('[ST-ghostwrite] Failed to load WI entries:', err);
        container.innerHTML = '<div class="gw-empty" style="color:var(--warning, #e66);">월드인포 로딩 실패</div>';
    }
}

/** 현재 제외 중인 월드인포 전체 요약 (현재 채팅에 없는 책도 포함) */
async function renderWIExcludedSummary() {
    const box = document.querySelector('#gw_wi_excluded_summary');
    if (!box) return;

    const s = getSettings();
    const books = s.excludedWIBooks || [];
    const entries = s.excludedWIEntries || [];
    const total = books.length + entries.length;

    if (!total) {
        box.innerHTML = '<div class="gw-empty">제외 중인 월드인포가 없습니다. 모든 월드인포가 대필에 포함됩니다.</div>';
        return;
    }

    // 책별로 묶기
    const byBook = new Map();
    for (const b of books) byBook.set(b, { whole: true, uids: [] });
    for (const e of entries) {
        if (!byBook.has(e.world)) byBook.set(e.world, { whole: false, uids: [] });
        byBook.get(e.world).uids.push(Number(e.uid));
    }

    // 항목 이름 조회
    const names = new Map();
    await Promise.all(Array.from(byBook.keys()).map(async (book) => {
        try {
            const data = await loadWorldInfo(book);
            names.set(book, data?.entries || null);
        } catch {
            names.set(book, null);
        }
    }));

    let html = `<div class="gw-summary-head"><span>현재 제외 중 (${total})</span>
        <button type="button" class="menu_button gw-summary-clear" title="모든 월드인포 제외 해제">전체 해제</button></div>`;

    for (const [book, info] of byBook) {
        const data = names.get(book);
        const missing = !data;
        html += `<div class="gw-summary-book" data-book="${escapeAttr(book)}">
            <div class="gw-summary-book-name"><i class="fa-solid fa-book"></i> ${escapeHtml(book)}${missing ? ' <span class="gw-row-sub">(찾을 수 없는 책)</span>' : ''}</div>
            <div class="gw-chips">`;
        if (info.whole) {
            html += `<span class="gw-chip gw-chip-book">책 전체<button type="button" class="gw-chip-x" data-type="book" title="책 전체 제외 해제">×</button></span>`;
        }
        for (const uid of info.uids) {
            const entry = data ? Object.values(data).find(x => Number(x.uid) === uid) : null;
            const label = entry ? getWIEntryLabel(entry) : `UID ${uid}`;
            html += `<span class="gw-chip${info.whole ? ' gw-chip-dim' : ''}">${escapeHtml(label)}<button type="button" class="gw-chip-x" data-type="entry" data-uid="${uid}" title="제외 해제">×</button></span>`;
        }
        html += '</div></div>';
    }
    box.innerHTML = html;

    box.querySelectorAll('.gw-chip-x').forEach(btn => {
        btn.addEventListener('click', () => {
            const book = btn.closest('.gw-summary-book').dataset.book;
            if (btn.dataset.type === 'book') setWIBookExcluded(book, false);
            else setWIEntryExcluded(book, btn.dataset.uid, false);
            refreshWIViews();
        });
    });

    box.querySelector('.gw-summary-clear')?.addEventListener('click', async () => {
        const ok = await callGenericPopup('대필에서 제외 중인 월드인포를 모두 해제할까요?', POPUP_TYPE.CONFIRM);
        if (!ok) return;
        const st = getSettings();
        st.excludedWIBooks = [];
        st.excludedWIEntries = [];
        saveSettings();
        refreshWIViews();
    });
}

function refreshWIViews() {
    document.querySelectorAll('#gw_wi_exclusion_list .gw-wi-book').forEach(updateWIBookState);
    renderWIExcludedSummary();
}

// disableExcludedWI removed: WI exclusion is now handled entirely via
// WORLDINFO_ENTRIES_LOADED event filter, which only modifies the temporary
// scan input arrays — never the stored WI data objects.

function bindSettingsEvents() {
    const settings = getSettings();

    document.querySelector('#gw_enabled')?.addEventListener('change', function () {
        settings.enabled = this.checked;
        saveSettings();
        if (settings.enabled) {
            createGhostwriteUI();
        } else {
            document.querySelector('#gw-left-btn')?.remove();
            document.querySelector('#gw-panel')?.remove();
        }
    });

    document.querySelector('#gw_use_main_api')?.addEventListener('change', function () {
        settings.useMainApi = this.checked;
        saveSettings();
        const profileSettings = document.querySelector('#gw_profile_settings');
        if (profileSettings) {
            profileSettings.style.display = this.checked ? 'none' : '';
        }
    });

    document.querySelector('#gw_connection_profile')?.addEventListener('change', function () {
        const s = getSettings();
        s.connectionProfile = this.value;
        saveSettings();
        const profiles = extension_settings?.connectionManager?.profiles || [];
        const selected = profiles.find(p => p.id === this.value);
        updateProfileInfo(selected);
    });

    document.querySelector('#gw_refresh_profiles_btn')?.addEventListener('click', () => {
        populateConnectionProfiles();
        toastr.info('연결 프로필 목록을 새로고침했습니다.');
    });

    document.querySelector('#gw_play_sound')?.addEventListener('change', function () {
        settings.playNotificationSound = this.checked;
        saveSettings();
    });

    document.querySelector('#gw_max_history')?.addEventListener('input', function () {
        settings.maxHistory = parseInt(this.value) || 10;
        const valEl = document.querySelector('#gw_max_history_val');
        if (valEl) valEl.textContent = settings.maxHistory;
        // Trim history if needed
        if (settings.inputHistory && settings.inputHistory.length > settings.maxHistory) {
            settings.inputHistory = settings.inputHistory.slice(0, settings.maxHistory);
        }
        saveSettings();
    });

    document.querySelector('#gw_load_wi')?.addEventListener('click', () => populateWIExclusionList());
    document.querySelector('#gw_scan_input')?.addEventListener('change', function () {
        settings.scanInputForWI = this.checked;
        saveSettings();
    });
    document.querySelector('#gw_refresh_ext_list_btn')?.addEventListener('click', () => {
        populateExcludedExtensionsList();
    });

    // ── Template Preset System ──
    function updateTplSelect(forceSelect) {
        const s = getSettings();
        const sel = document.querySelector('#gw_template_preset_select');
        if (!sel) return;
        const presets = s.templatePresets || {};
        const cur = s.instructionTemplate;
        let html = '<option value="">-- 템플릿 선택 --</option>';
        for (const k of Object.keys(presets).sort()) {
            const selected = forceSelect ? (k === forceSelect) : (presets[k] === cur);
            html += '<option value="' + escapeHtml(k) + '"' + (selected ? ' selected' : '') + '>' + escapeHtml(k) + '</option>';
        }
        sel.innerHTML = html;
    }
    updateTplSelect(); // populate on init

    document.querySelector('#gw_template_preset_select')?.addEventListener('change', function () {
        const s = getSettings();
        const name = this.value;
        if (!name || !s.templatePresets?.[name]) return;
        s.instructionTemplate = s.templatePresets[name];
        const te = document.querySelector('#gw_instruction_template');
        if (te) te.value = s.instructionTemplate;
        saveSettings();
    });

    document.querySelector('#gw_tpl_new')?.addEventListener('click', async () => {
        const name = await callGenericPopup('새 템플릿 이름을 입력하세요:', POPUP_TYPE.INPUT, '');
        if (!name || !name.trim()) return;
        const clean = name.trim();
        const s = getSettings();
        if (!s.templatePresets) s.templatePresets = {};
        if (s.templatePresets[clean]) {
            toastr.warning('이미 존재하는 이름입니다.');
            return;
        }
        const te = document.querySelector('#gw_instruction_template');
        const content = te ? te.value : DEFAULT_INSTRUCTION_TEMPLATE;
        s.templatePresets[clean] = content;
        s.instructionTemplate = content;
        saveSettings();
        updateTplSelect(clean);
        toastr.success('템플릿 "' + clean + '"이(가) 생성되었습니다.');
    });

    document.querySelector('#gw_tpl_save')?.addEventListener('click', () => {
        const s = getSettings();
        const sel = document.querySelector('#gw_template_preset_select');
        const te = document.querySelector('#gw_instruction_template');
        if (!sel || !te) return;
        const selectedName = sel.value;
        const content = te.value;
        s.instructionTemplate = content;
        if (selectedName && s.templatePresets) {
            s.templatePresets[selectedName] = content;
            toastr.success('템플릿 "' + selectedName + '"이(가) 저장되었습니다.');
        } else {
            toastr.success('지시문 템플릿이 저장되었습니다.');
        }
        saveSettings();
    });

    document.querySelector('#gw_tpl_rename')?.addEventListener('click', async () => {
        const s = getSettings();
        const sel = document.querySelector('#gw_template_preset_select');
        if (!sel) return;
        const oldName = sel.value;
        if (!oldName) {
            toastr.warning('이름을 변경할 템플릿을 선택하세요.');
            return;
        }
        const newName = await callGenericPopup('"' + oldName + '"의 새 이름을 입력하세요:', POPUP_TYPE.INPUT, oldName);
        if (!newName || !newName.trim() || newName.trim() === oldName) return;
        const cleanNew = newName.trim();
        if (s.templatePresets[cleanNew]) {
            toastr.warning('이미 존재하는 이름입니다.');
            return;
        }
        s.templatePresets[cleanNew] = s.templatePresets[oldName];
        delete s.templatePresets[oldName];
        saveSettings();
        updateTplSelect(cleanNew);
        toastr.success('템플릿 이름이 변경되었습니다.');
    });

    document.querySelector('#gw_tpl_delete')?.addEventListener('click', async () => {
        const s = getSettings();
        const sel = document.querySelector('#gw_template_preset_select');
        if (!sel) return;
        const name = sel.value;
        if (!name) {
            toastr.warning('삭제할 템플릿을 선택하세요.');
            return;
        }
        const confirmed = await callGenericPopup('"' + name + '" 템플릿을 삭제하시겠습니까?', POPUP_TYPE.CONFIRM);
        if (!confirmed) return;
        delete s.templatePresets[name];
        s.instructionTemplate = DEFAULT_INSTRUCTION_TEMPLATE;
        const te = document.querySelector('#gw_instruction_template');
        if (te) te.value = DEFAULT_INSTRUCTION_TEMPLATE;
        saveSettings();
        updateTplSelect();
        toastr.success('템플릿 "' + name + '"이(가) 삭제되었습니다.');
    });
}

// ══════════════════════════════════════════════════════
//  INITIALIZATION
// ══════════════════════════════════════════════════════

(function init() {
    const settings = getSettings();
    migrateSettings();

    // Create settings panel
    createSettingsUI();

    // Create ghostwrite UI if enabled
    if (settings.enabled) {
        // Wait for DOM to be ready
        const tryCreate = () => {
            if (document.querySelector('#send_form')) {
                createGhostwriteUI();
            } else {
                setTimeout(tryCreate, 500);
            }
        };
        tryCreate();
    }

    // Re-create UI on chat change
    eventSource.on(event_types.CHAT_CHANGED, () => {
        if (getSettings().enabled) {
            setTimeout(() => createGhostwriteUI(), 300);
        }
        // 채팅이 바뀌면 제외 목록도 새 채팅 기준으로 갱신
        setTimeout(() => {
            populateExcludedExtensionsList();
            if (wiListLoaded) populateWIExclusionList();
        }, 800);
    });

    if (event_types.WORLDINFO_UPDATED) {
        eventSource.on(event_types.WORLDINFO_UPDATED, () => {
            if (wiListLoaded) populateWIExclusionList();
            renderWIExcludedSummary();
        });
    }

    // Automatically update profiles dropdown when Connection Manager profiles change
    if (event_types.CONNECTION_PROFILE_CREATED) {
        eventSource.on(event_types.CONNECTION_PROFILE_CREATED, () => populateConnectionProfiles());
    }
    if (event_types.CONNECTION_PROFILE_UPDATED) {
        eventSource.on(event_types.CONNECTION_PROFILE_UPDATED, () => populateConnectionProfiles());
    }
    if (event_types.CONNECTION_PROFILE_DELETED) {
        eventSource.on(event_types.CONNECTION_PROFILE_DELETED, () => populateConnectionProfiles());
    }

    console.log('[ST-ghostwrite] Extension loaded');
})();
