import {
  DglabSocket,
  V4Channel,
  V4ActionType,
  DGLAB_SOCKET_STATE,
  DglabSocketDeviceType,
  COYOTE_WAVEFORM,
  COYOTE_WAVEFORMS,
  OVC_WAVEFORM,
  OVC_WAVEFORMS
} from './vendor/dglab-kit.esm.js';

// ===================== 默认配置与全局状态 =====================
const DEFAULT_FALLBACK_CONFIG = {
  autoOpenBrowser: true,
  wsUrl: 'wss://trex.dungeon-lab.cn/v4',
  masterEnabled: true,
  devices: {},
  rules: {
    hpDamage: {
      enabled: true, mode: 'percent', durationMs: 2000, useTempIntensity: true,
      coyote: { enabled: true, intensity: 12, percentScale: 1.5, minDelta: 5, maxDelta: 25, waveform: 'PULSE' },
      ovc: { enabled: false, intensity: 30, percentScale: 2.0, minDelta: 10, maxDelta: 60, waveform: 'STEADY_HIT' }
    },
    hpHeal: {
      enabled: true, mode: 'fixed', durationMs: 2000, useTempIntensity: true,
      coyote: { enabled: false, intensity: 6, percentScale: 1.0, minDelta: 3, maxDelta: 20, waveform: 'BREATHING' },
      ovc: { enabled: true, intensity: 30, percentScale: 2.0, minDelta: 10, maxDelta: 60, waveform: 'SOOTHE' }
    },
    hAction: {
      enabled: true, durationMs: 1800, useTempIntensity: true,
      coyote: { enabled: true, intensity: 10, waveform: 'RHYTHM' },
      ovc: { enabled: true, intensity: 30, waveform: 'BEAT' }
    },
    battleVictory: {
      enabled: true, durationMs: 2500, useTempIntensity: true,
      coyote: { enabled: false, intensity: 6, waveform: 'BREATHING' },
      ovc: { enabled: true, intensity: 20, waveform: 'JOY_CLIMB' }
    },
    battleDefeat: {
      enabled: true, durationMs: 5000, useTempIntensity: true,
      coyote: { enabled: true, intensity: 22, waveform: 'PULSATING' },
      ovc: { enabled: true, intensity: 50, waveform: 'ALARM' }
    },
    mpDamage: {
      enabled: true, durationMs: 1500, useTempIntensity: true,
      coyote: { enabled: true, intensity: 8, waveform: 'TEASE_1' },
      ovc: { enabled: true, intensity: 20, waveform: 'PINPOINT' }
    },
    epGain: {
      enabled: true, durationMs: 1400, useTempIntensity: true,
      coyote: { enabled: true, intensity: 8, waveform: 'TIDE' },
      ovc: { enabled: true, intensity: 20, waveform: 'UNDERTOW' }
    },
    orgasm: {
      enabled: true, durationMs: 4500, useTempIntensity: true,
      coyote: { enabled: true, intensity: 20, waveform: 'HEARTBEAT' },
      ovc: { enabled: true, intensity: 50, waveform: 'AFTERSHOCK' }
    },
    loopStates: {
      enabled: true, intervalMs: 2000,
      coyote: { enabled: true, intensity: 8, waveform: 'BUBBLE' },
      ovc: { enabled: true, intensity: 20, waveform: 'SURF_WAVE' },
      watchedStateIds: [14, 17, 20, 24, 26, 27, 46],
      watchedSwitchIds: [16, 17, 18, 19],
      watchHBgs: true
    }
  }
};

let config = structuredClone(DEFAULT_FALLBACK_CONFIG);
let saveTimer = null;
let socket = null;
let eventSource = null;
let latestSnapshot = null;
let loopTimer = null;
let lastLoopFireTs = 0;
let lastLoopSkipLogTs = 0;
let currentWaveEndAt = 0;
let lastDeviceSummaryStr = '';

const clientsDevices = new Map();       // clientId -> Map<slotId, device>
const localChannelStrength = new Map(); // `${clientId}::${slotId}::${ch}` -> number
const logEntries = [];                  // 完整日志缓存（用于复制与导出 .txt）

const LOOP_TRIGGER_OPTIONS = [
  { kind: 'hbgs', id: 'hbgs', label: '🔊 H背景循环音效 (战败/剧情H)' },
  { kind: 'state', id: 14, label: '状态: 发情' },
  { kind: 'state', id: 17, label: '状态: 催眠' },
  { kind: 'state', id: 20, label: '状态: 被拘束' },
  { kind: 'state', id: 24, label: '状态: 被触手拘束' },
  { kind: 'state', id: 26, label: '状态: 被插入' },
  { kind: 'state', id: 27, label: '状态: 被肛交插入' },
  { kind: 'state', id: 46, label: '状态: 被口部侵犯' },
  { kind: 'switch', id: 16, label: '开关: 被束缚中' },
  { kind: 'switch', id: 17, label: '开关: 插入时' },
  { kind: 'switch', id: 18, label: '开关: 活塞运动中' },
  { kind: 'switch', id: 19, label: '开关: 再次插入' }
];

const SIMPLE_RULE_SPECS = [
  { key: 'hAction', prefix: 'haction', defaultDur: 1800, defaultCoyoteWave: COYOTE_WAVEFORM.RHYTHM, defaultOvcWave: OVC_WAVEFORM.BEAT },
  { key: 'battleVictory', prefix: 'victory', defaultDur: 2500, defaultCoyoteWave: COYOTE_WAVEFORM.BREATHING, defaultOvcWave: OVC_WAVEFORM.JOY_CLIMB },
  { key: 'battleDefeat', prefix: 'defeat', defaultDur: 5000, defaultCoyoteWave: COYOTE_WAVEFORM.PULSATING, defaultOvcWave: OVC_WAVEFORM.ALARM },
  { key: 'mpDamage', prefix: 'mp', defaultDur: 1500, defaultCoyoteWave: COYOTE_WAVEFORM.TEASE_1, defaultOvcWave: OVC_WAVEFORM.PINPOINT },
  { key: 'epGain', prefix: 'ep', defaultDur: 1400, defaultCoyoteWave: COYOTE_WAVEFORM.TIDE, defaultOvcWave: OVC_WAVEFORM.UNDERTOW },
  { key: 'orgasm', prefix: 'orgasm', defaultDur: 4500, defaultCoyoteWave: COYOTE_WAVEFORM.HEARTBEAT, defaultOvcWave: OVC_WAVEFORM.AFTERSHOCK }
];

// ===================== 基础工具 =====================
const $ = (id) => document.getElementById(id);

function nowStr() {
  const d = new Date();
  return d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0');
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function addLog(text, level = 'info') {
  const ts = nowStr();
  const plainLine = `[${ts}] ${text}`;
  logEntries.unshift(plainLine);
  if (logEntries.length > 500) logEntries.length = 500;

  const list = $('log-list');
  const item = document.createElement('div');
  item.className = 'log-item ' + (level === 'ok' ? 'log-ok' : level === 'warn' ? 'log-warn' : level === 'err' ? 'log-err' : '');
  item.innerHTML = `<span class="log-time">[${ts}]</span>${escapeHtml(text)}`;
  list.prepend(item);
  while (list.children.length > 200) {
    list.removeChild(list.lastChild);
  }
}

function buildExportLogText() {
  const devSnapshot = getAllActiveDevices().map(({ clientId, dev }) => ({
    clientId,
    slotId: dev.slotId,
    name: dev.name,
    type: dev.type,
    props: dev.props,
    slotState: dev.slotState,
    uiConfig: config?.devices?.[dev.slotId] || null
  }));
  const header = [
    '=== DG-LAB 4 游戏联动控制台诊断日志 ===',
    `导出时间: ${new Date().toLocaleString()}`,
    `游戏连接: ${$('game-status-pill')?.textContent || ''}`,
    `DG-LAB 状态: ${$('dglab-status-pill')?.textContent || ''} (socket.state=${socket?.state || 'none'})`,
    `联动总开关: ${config.masterEnabled ? '开启' : '暂停'}`,
    '--- 当前设备状态 ---',
    JSON.stringify(devSnapshot, null, 2),
    '--- 日志明细（从新到旧） ---'
  ].join('\n');
  return header + '\n' + logEntries.join('\n') + '\n';
}

function exportLogFile() {
  const content = buildExportLogText();
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
  const a = document.createElement('a');
  a.href = url;
  a.download = `dglab-console-log-${stamp}.txt`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  addLog(`已导出日志文件 dglab-console-log-${stamp}.txt`, 'ok');
}

async function copyLogToClipboard() {
  const content = buildExportLogText();
  try {
    await navigator.clipboard.writeText(content);
    addLog('已复制完整诊断日志到剪贴板', 'ok');
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = content;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    addLog('已复制完整诊断日志到剪贴板', 'ok');
  }
}

function isOvcDevice(dev) {
  const t = String(dev?.type || '').toUpperCase();
  const n = String(dev?.name || '').toLowerCase();
  return t === DglabSocketDeviceType.OVC_1 || t.includes('OVC') || n.includes('负鼠') || n.includes('opossum');
}

function getDeviceTypeLabel(dev) {
  const t = String(dev?.type || '');
  if (t === DglabSocketDeviceType.COYOTE_020) return '郊狼 2.0 (COYOTE_020)';
  if (t === DglabSocketDeviceType.COYOTE_030) return '郊狼 3.0 (COYOTE_030)';
  if (t === DglabSocketDeviceType.OVC_1) return '负鼠控制器 (OVC_1)';
  if (t === DglabSocketDeviceType.BMTR_1) return 'BMTR 外设 (BMTR_1)';
  return t || 'DG-LAB 设备';
}

function getWaveEntry(isOvc, key) {
  const map = isOvc ? OVC_WAVEFORMS : COYOTE_WAVEFORMS;
  return map[key] || Object.values(map)[0];
}

function extractChannelTelemetry(dev, ch) {
  const ss = dev?.slotState || {};
  const props = dev?.props || {};
  const chObj = ch === V4Channel.A
    ? (ss.channelA || ss.chA || ss.a)
    : (ss.channelB || ss.chB || ss.b);

  let intensity = null;
  if (ch === V4Channel.A && typeof props.intensityA === 'number') intensity = props.intensityA;
  else if (ch === V4Channel.B && typeof props.intensityB === 'number') intensity = props.intensityB;
  else if (chObj && typeof chObj.intensity === 'number') intensity = chObj.intensity;
  else if (Array.isArray(ss.strengths) && typeof ss.strengths[ch] === 'number') intensity = ss.strengths[ch];
  else if (ch === V4Channel.A && typeof ss.intensity === 'number') intensity = ss.intensity;

  let deviceMax = null;
  let comfortMax = null;
  if (chObj) {
    if (typeof chObj.intensityMax === 'number') deviceMax = chObj.intensityMax;
    if (chObj.comfortLimit) {
      if (typeof chObj.comfortLimit.comfortMax === 'number') comfortMax = chObj.comfortLimit.comfortMax;
      else if (typeof chObj.comfortLimit.max === 'number') comfortMax = chObj.comfortLimit.max;
    }
  }

  const isMuted = Boolean(chObj && chObj.isMuted === true);
  const warmUpScale = (chObj && typeof chObj.warmUpScale === 'number') ? chObj.warmUpScale : null;
  const hasDevice = ss.hasDevice !== false;
  return { intensity, deviceMax, comfortMax, isMuted, warmUpScale, hasDevice };
}

function normalizeIntensityForDevice(dev, val, limit) {
  const maxAllowed = Math.max(0, Math.min(200, Number(limit) || 0));
  const clamped = Math.max(0, Math.min(maxAllowed, Math.round(val)));
  if (isOvcDevice(dev)) {
    if (clamped <= 0) return 0;
    const rounded = Math.round(clamped / 10) * 10;
    const minStep = maxAllowed >= 10 ? 10 : 0;
    return Math.min(Math.floor(maxAllowed / 10) * 10, Math.max(minStep, rounded));
  }
  return clamped;
}

function getDeviceChannels(dev) {
  const ss = dev?.slotState || {};
  const props = dev?.props || {};
  if (typeof props.channels === 'number' && props.channels === 1) return [V4Channel.A];
  if (ss.channelA && !ss.channelB && isOvcDevice(dev)) return [V4Channel.A];
  return [V4Channel.A, V4Channel.B];
}

function getDeviceConfig(dev) {
  if (!config.devices) config.devices = {};
  const key = dev.slotId;
  if (!config.devices[key]) {
    const defaultMax = isOvcDevice(dev) ? 50 : 30;
    config.devices[key] = {
      name: dev.name,
      channels: {
        [V4Channel.A]: { enabled: true, maxLimit: defaultMax },
        [V4Channel.B]: { enabled: true, maxLimit: defaultMax }
      }
    };
  }
  const dcfg = config.devices[key];
  for (const ch of [V4Channel.A, V4Channel.B]) {
    if (!dcfg.channels[ch]) {
      dcfg.channels[ch] = { enabled: true, maxLimit: isOvcDevice(dev) ? 50 : 30 };
    }
  }
  return dcfg;
}

function getTrackedStrength(clientId, dev, ch) {
  const tel = extractChannelTelemetry(dev, ch);
  if (tel.intensity !== null) return tel.intensity;
  return localChannelStrength.get(`${clientId}::${dev.slotId}::${ch}`) || 0;
}

function setTrackedStrength(clientId, slotId, ch, val) {
  localChannelStrength.set(`${clientId}::${slotId}::${ch}`, Math.max(0, Math.round(val)));
}

// ===================== 配置读写与 UI 绑定 =====================
function ensureRuleStructure(cfg) {
  if (!cfg.rules) cfg.rules = {};
  for (const [key, defRule] of Object.entries(DEFAULT_FALLBACK_CONFIG.rules)) {
    const r = cfg.rules[key] || structuredClone(defRule);
    if (!r.coyote) {
      r.coyote = structuredClone(defRule.coyote);
      if (typeof r.coyoteWaveform === 'string') r.coyote.waveform = r.coyoteWaveform;
      if (typeof r.intensity === 'number') r.coyote.intensity = r.intensity;
      if (typeof r.percentScale === 'number') r.coyote.percentScale = r.percentScale;
      if (typeof r.minDelta === 'number') r.coyote.minDelta = r.minDelta;
      if (typeof r.maxDelta === 'number') r.coyote.maxDelta = r.maxDelta;
    } else {
      r.coyote = { ...defRule.coyote, ...r.coyote };
    }
    if (!r.ovc) {
      r.ovc = structuredClone(defRule.ovc);
      if (typeof r.ovcWaveform === 'string') r.ovc.waveform = r.ovcWaveform;
    } else {
      r.ovc = { ...defRule.ovc, ...r.ovc };
    }
    cfg.rules[key] = { ...defRule, ...r };
  }
  return cfg;
}

async function loadConfigFromServer() {
  const resp = await fetch('/api/config');
  const json = await resp.json();
  if (!json.ok) throw new Error(json.error || '加载配置失败');
  config = ensureRuleStructure(json.config);
  populateWaveformSelects();
  applyConfigToUI();
}

function scheduleSaveConfig() {
  $('save-status-text').textContent = '正在保存...';
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      const resp = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(config)
      });
      const json = await resp.json();
      if (json.ok) {
        $('save-status-text').textContent = '已自动保存 (' + nowStr().slice(0, 8) + ')';
      } else {
        $('save-status-text').textContent = '保存失败: ' + json.error;
      }
    } catch (e) {
      $('save-status-text').textContent = '保存异常（游戏未连接）';
    }
  }, 300);
}

function populateWaveformSelects() {
  const coyoteOpts = Object.entries(COYOTE_WAVEFORMS)
    .map(([k, v]) => `<option value="${k}">${escapeHtml(v.label?.cn || k)} (${k})</option>`)
    .join('');
  const ovcOpts = Object.entries(OVC_WAVEFORMS)
    .map(([k, v]) => `<option value="${k}">${escapeHtml(v.label?.cn || k)} (${k})</option>`)
    .join('');
  document.querySelectorAll('.coyote-wave-select').forEach((sel) => { sel.innerHTML = coyoteOpts; });
  document.querySelectorAll('.ovc-wave-select').forEach((sel) => { sel.innerHTML = ovcOpts; });
}

function updateSubpanelDisabledState(panelId, enabled) {
  const panel = $(panelId);
  if (panel) panel.classList.toggle('subpanel-disabled', !enabled);
}

function applyScaledRuleToUI(ruleObj, prefix, defCoyoteWave, defOvcWave) {
  $(`rule-${prefix}-enabled`).checked = !!ruleObj.enabled;
  $(`rule-${prefix}-mode`).value = ruleObj.mode || 'percent';
  $(`rule-${prefix}-duration`).value = ruleObj.durationMs ?? 2000;
  $(`rule-${prefix}-temp`).value = String(ruleObj.useTempIntensity !== false);

  $(`rule-${prefix}-coyote-enabled`).checked = !!ruleObj.coyote.enabled;
  $(`rule-${prefix}-coyote-intensity`).value = ruleObj.coyote.intensity ?? 10;
  $(`rule-${prefix}-coyote-scale`).value = ruleObj.coyote.percentScale ?? 1.5;
  $(`rule-${prefix}-coyote-min`).value = ruleObj.coyote.minDelta ?? 3;
  $(`rule-${prefix}-coyote-max`).value = ruleObj.coyote.maxDelta ?? 25;
  $(`rule-${prefix}-coyote-wave`).value = ruleObj.coyote.waveform || defCoyoteWave;
  updateSubpanelDisabledState(`panel-${prefix}-coyote`, ruleObj.coyote.enabled);

  $(`rule-${prefix}-ovc-enabled`).checked = !!ruleObj.ovc.enabled;
  $(`rule-${prefix}-ovc-intensity`).value = ruleObj.ovc.intensity ?? 30;
  $(`rule-${prefix}-ovc-scale`).value = ruleObj.ovc.percentScale ?? 2.0;
  $(`rule-${prefix}-ovc-min`).value = ruleObj.ovc.minDelta ?? 10;
  $(`rule-${prefix}-ovc-max`).value = ruleObj.ovc.maxDelta ?? 60;
  $(`rule-${prefix}-ovc-wave`).value = ruleObj.ovc.waveform || defOvcWave;
  updateSubpanelDisabledState(`panel-${prefix}-ovc`, ruleObj.ovc.enabled);
}

function applyConfigToUI() {
  ensureRuleStructure(config);
  $('ws-url-input').value = config.wsUrl || 'wss://trex.dungeon-lab.cn/v4';
  $('auto-open-check').checked = config.autoOpenBrowser !== false;
  updateMasterButtonUI();

  const r = config.rules;
  applyScaledRuleToUI(r.hpDamage, 'hp', COYOTE_WAVEFORM.PULSE, OVC_WAVEFORM.STEADY_HIT);
  applyScaledRuleToUI(r.hpHeal, 'heal', COYOTE_WAVEFORM.BREATHING, OVC_WAVEFORM.SOOTHE);

  for (const spec of SIMPLE_RULE_SPECS) {
    const ruleObj = r[spec.key];
    $(`rule-${spec.prefix}-enabled`).checked = !!ruleObj.enabled;
    $(`rule-${spec.prefix}-duration`).value = ruleObj.durationMs ?? spec.defaultDur;
    $(`rule-${spec.prefix}-coyote-enabled`).checked = !!ruleObj.coyote.enabled;
    $(`rule-${spec.prefix}-coyote-intensity`).value = ruleObj.coyote.intensity ?? 8;
    $(`rule-${spec.prefix}-coyote-wave`).value = ruleObj.coyote.waveform || spec.defaultCoyoteWave;
    updateSubpanelDisabledState(`panel-${spec.prefix}-coyote`, ruleObj.coyote.enabled);

    $(`rule-${spec.prefix}-ovc-enabled`).checked = !!ruleObj.ovc.enabled;
    $(`rule-${spec.prefix}-ovc-intensity`).value = ruleObj.ovc.intensity ?? 20;
    $(`rule-${spec.prefix}-ovc-wave`).value = ruleObj.ovc.waveform || spec.defaultOvcWave;
    updateSubpanelDisabledState(`panel-${spec.prefix}-ovc`, ruleObj.ovc.enabled);
  }

  $('rule-loop-enabled').checked = !!r.loopStates.enabled;
  $('rule-loop-interval').value = r.loopStates.intervalMs ?? 2000;
  $('rule-loop-coyote-enabled').checked = !!r.loopStates.coyote.enabled;
  $('rule-loop-coyote-intensity').value = r.loopStates.coyote.intensity ?? 8;
  $('rule-loop-coyote-wave').value = r.loopStates.coyote.waveform || COYOTE_WAVEFORM.BUBBLE;
  updateSubpanelDisabledState('panel-loop-coyote', r.loopStates.coyote.enabled);
  $('rule-loop-ovc-enabled').checked = !!r.loopStates.ovc.enabled;
  $('rule-loop-ovc-intensity').value = r.loopStates.ovc.intensity ?? 20;
  $('rule-loop-ovc-wave').value = r.loopStates.ovc.waveform || OVC_WAVEFORM.SURF_WAVE;
  updateSubpanelDisabledState('panel-loop-ovc', r.loopStates.ovc.enabled);

  renderLoopTriggerCheckboxes();
}

function renderLoopTriggerCheckboxes() {
  const container = $('loop-triggers-container');
  const statesSet = new Set(config.rules.loopStates.watchedStateIds || []);
  const switchSet = new Set(config.rules.loopStates.watchedSwitchIds || []);
  container.innerHTML = '';

  for (const opt of LOOP_TRIGGER_OPTIONS) {
    const checked = opt.kind === 'hbgs'
      ? config.rules.loopStates.watchHBgs !== false
      : (opt.kind === 'state' ? statesSet.has(opt.id) : switchSet.has(opt.id));
    const label = document.createElement('label');
    label.className = 'checkbox-chip';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = checked;
    cb.addEventListener('change', () => {
      if (opt.kind === 'hbgs') {
        config.rules.loopStates.watchHBgs = cb.checked;
      } else {
        const arrKey = opt.kind === 'state' ? 'watchedStateIds' : 'watchedSwitchIds';
        const set = new Set(config.rules.loopStates[arrKey] || []);
        if (cb.checked) set.add(opt.id);
        else set.delete(opt.id);
        config.rules.loopStates[arrKey] = [...set];
      }
      scheduleSaveConfig();
    });
    label.appendChild(cb);
    label.appendChild(document.createTextNode(opt.label));
    container.appendChild(label);
  }
}

function bindRuleInputs() {
  const bind = (id, setter) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('change', () => {
      setter(el);
      scheduleSaveConfig();
    });
  };

  bind('ws-url-input', (el) => { config.wsUrl = el.value.trim(); });
  bind('auto-open-check', (el) => { config.autoOpenBrowser = el.checked; });

  const bindScaled = (ruleKey, prefix) => {
    bind(`rule-${prefix}-enabled`, (el) => { config.rules[ruleKey].enabled = el.checked; });
    bind(`rule-${prefix}-mode`, (el) => { config.rules[ruleKey].mode = el.value; });
    bind(`rule-${prefix}-duration`, (el) => { config.rules[ruleKey].durationMs = Math.max(300, Number(el.value) || 2000); });
    bind(`rule-${prefix}-temp`, (el) => { config.rules[ruleKey].useTempIntensity = el.value === 'true'; });

    bind(`rule-${prefix}-coyote-enabled`, (el) => { config.rules[ruleKey].coyote.enabled = el.checked; updateSubpanelDisabledState(`panel-${prefix}-coyote`, el.checked); });
    bind(`rule-${prefix}-coyote-intensity`, (el) => { config.rules[ruleKey].coyote.intensity = Math.max(1, Number(el.value) || 1); });
    bind(`rule-${prefix}-coyote-scale`, (el) => { config.rules[ruleKey].coyote.percentScale = Math.max(0.1, Number(el.value) || 1); });
    bind(`rule-${prefix}-coyote-min`, (el) => { config.rules[ruleKey].coyote.minDelta = Math.max(1, Number(el.value) || 1); });
    bind(`rule-${prefix}-coyote-max`, (el) => { config.rules[ruleKey].coyote.maxDelta = Math.max(1, Number(el.value) || 1); });
    bind(`rule-${prefix}-coyote-wave`, (el) => { config.rules[ruleKey].coyote.waveform = el.value; previewWaveform(false, el.value); });

    bind(`rule-${prefix}-ovc-enabled`, (el) => { config.rules[ruleKey].ovc.enabled = el.checked; updateSubpanelDisabledState(`panel-${prefix}-ovc`, el.checked); });
    bind(`rule-${prefix}-ovc-intensity`, (el) => { config.rules[ruleKey].ovc.intensity = Math.max(10, Number(el.value) || 10); });
    bind(`rule-${prefix}-ovc-scale`, (el) => { config.rules[ruleKey].ovc.percentScale = Math.max(0.5, Number(el.value) || 1); });
    bind(`rule-${prefix}-ovc-min`, (el) => { config.rules[ruleKey].ovc.minDelta = Math.max(10, Number(el.value) || 10); });
    bind(`rule-${prefix}-ovc-max`, (el) => { config.rules[ruleKey].ovc.maxDelta = Math.max(10, Number(el.value) || 10); });
    bind(`rule-${prefix}-ovc-wave`, (el) => { config.rules[ruleKey].ovc.waveform = el.value; previewWaveform(true, el.value); });
  };

  bindScaled('hpDamage', 'hp');
  bindScaled('hpHeal', 'heal');

  for (const spec of SIMPLE_RULE_SPECS) {
    bind(`rule-${spec.prefix}-enabled`, (el) => { config.rules[spec.key].enabled = el.checked; });
    bind(`rule-${spec.prefix}-duration`, (el) => { config.rules[spec.key].durationMs = Math.max(300, Number(el.value) || spec.defaultDur); });
    bind(`rule-${spec.prefix}-coyote-enabled`, (el) => { config.rules[spec.key].coyote.enabled = el.checked; updateSubpanelDisabledState(`panel-${spec.prefix}-coyote`, el.checked); });
    bind(`rule-${spec.prefix}-coyote-intensity`, (el) => { config.rules[spec.key].coyote.intensity = Math.max(1, Number(el.value) || 1); });
    bind(`rule-${spec.prefix}-coyote-wave`, (el) => { config.rules[spec.key].coyote.waveform = el.value; previewWaveform(false, el.value); });
    bind(`rule-${spec.prefix}-ovc-enabled`, (el) => { config.rules[spec.key].ovc.enabled = el.checked; updateSubpanelDisabledState(`panel-${spec.prefix}-ovc`, el.checked); });
    bind(`rule-${spec.prefix}-ovc-intensity`, (el) => { config.rules[spec.key].ovc.intensity = Math.max(10, Number(el.value) || 10); });
    bind(`rule-${spec.prefix}-ovc-wave`, (el) => { config.rules[spec.key].ovc.waveform = el.value; previewWaveform(true, el.value); });
  }

  bind('rule-loop-enabled', (el) => { config.rules.loopStates.enabled = el.checked; restartLoopTimer(); });
  bind('rule-loop-interval', (el) => { config.rules.loopStates.intervalMs = Math.max(800, Number(el.value) || 2000); restartLoopTimer(); });
  bind('rule-loop-coyote-enabled', (el) => { config.rules.loopStates.coyote.enabled = el.checked; updateSubpanelDisabledState('panel-loop-coyote', el.checked); });
  bind('rule-loop-coyote-intensity', (el) => { config.rules.loopStates.coyote.intensity = Math.max(1, Number(el.value) || 1); });
  bind('rule-loop-coyote-wave', (el) => { config.rules.loopStates.coyote.waveform = el.value; previewWaveform(false, el.value); });
  bind('rule-loop-ovc-enabled', (el) => { config.rules.loopStates.ovc.enabled = el.checked; updateSubpanelDisabledState('panel-loop-ovc', el.checked); });
  bind('rule-loop-ovc-intensity', (el) => { config.rules.loopStates.ovc.intensity = Math.max(10, Number(el.value) || 10); });
  bind('rule-loop-ovc-wave', (el) => { config.rules.loopStates.ovc.waveform = el.value; previewWaveform(true, el.value); });
}

function updateMasterButtonUI() {
  const btn = $('toggle-master-btn');
  if (config.masterEnabled) {
    btn.textContent = '联动已开启';
    btn.className = 'btn btn-primary';
  } else {
    btn.textContent = '联动已暂停';
    btn.className = 'btn btn-paused';
  }
}

// ===================== 波形预览 =====================
function previewWaveform(isOvc, waveKey, labelSuffix = '') {
  const entry = getWaveEntry(isOvc, waveKey);
  if (!entry) return;
  const cn = entry.label?.cn || waveKey;
  $('current-wave-label').textContent = `${isOvc ? '负鼠' : '郊狼'} · ${cn}${labelSuffix ? ' ' + labelSuffix : ''}`;

  const barsEl = $('wave-bars');
  barsEl.innerHTML = '';
  const frames = entry.raw || [];
  const sampleStep = Math.max(1, Math.floor(frames.length / 48));
  for (let i = 0; i < frames.length; i += sampleStep) {
    const hex = String(frames[i] || '0A0A0A0A00000000');
    const sHex = hex.slice(8, 10);
    const val = Math.min(100, parseInt(sHex, 16) || 0);
    const bar = document.createElement('div');
    bar.className = 'wave-bar';
    bar.style.height = Math.max(4, Math.round((val / 100) * 42)) + 'px';
    barsEl.appendChild(bar);
  }
}

// ===================== DG-LAB 4 Socket 管理 =====================
function setDglabPill(text, cls) {
  const el = $('dglab-status-pill');
  el.textContent = text;
  el.className = 'pill ' + cls;
}

function renderQrCode(targetId, wsUrl) {
  const cleanBase = wsUrl.replace(/\/+$/, '');
  const sep = cleanBase.includes('?') ? '&' : '?';
  const appSocketUrl = `${cleanBase}${sep}tid=${encodeURIComponent(targetId)}`;
  const qrPayload = `https://dungeon-lab.cn/s/?v=1&action=socket&url=${encodeURIComponent(appSocketUrl)}`;

  const qr = window.qrcode(0, 'M');
  qr.addData(qrPayload);
  qr.make();
  $('qr-container').innerHTML = qr.createImgTag(4, 8);
  $('qr-hint').textContent = `已就绪 (${appSocketUrl})，请用 DG-LAB 4 App 扫码`;
}

// 统一使用 dglab-kit 内部深度合并好的 client.devices，避免浅合并覆盖 slotState 子字段
function syncClientDevices(clientId, fallbackDevices, logIfChanged = false) {
  const sdkDevices = socket?.getClient?.(clientId)?.devices;
  const list = Array.isArray(sdkDevices) ? sdkDevices : (Array.isArray(fallbackDevices) ? fallbackDevices : []);
  const map = new Map();
  for (const d of list) {
    if (d && d.slotId) map.set(d.slotId, d);
  }
  clientsDevices.set(clientId, map);

  if (logIfChanged) {
    const summary = list.map((d) => {
      const tA = extractChannelTelemetry(d, V4Channel.A);
      const tB = extractChannelTelemetry(d, V4Channel.B);
      const hwText = tA.hasDevice ? '硬件在线' : '未连蓝牙';
      const muteText = (tA.isMuted || tB.isMuted) ? `, 静音(A:${tA.isMuted ? '是' : '否'}/B:${tB.isMuted ? '是' : '否'})` : '';
      return `${d.name}[${d.type}](${hwText}${muteText})`;
    }).join(', ');
    if (summary !== lastDeviceSummaryStr) {
      lastDeviceSummaryStr = summary;
      addLog(`同步设备状态 (${list.length} 台): ${summary || '无设备'}`, 'ok');
    }
  }
  renderDevices();
}

async function connectDglab() {
  if (socket) {
    try { socket.destroy(); } catch (e) {}
    socket = null;
  }
  clientsDevices.clear();
  lastDeviceSummaryStr = '';
  renderDevices();

  const wsUrl = $('ws-url-input').value.trim() || 'wss://trex.dungeon-lab.cn/v4';
  config.wsUrl = wsUrl;
  scheduleSaveConfig();

  $('ws-connect-btn').textContent = '断开';
  setDglabPill('DG-LAB 连接中...', 'pill-warn');
  addLog(`正在连接 DG-LAB V4 服务器: ${wsUrl}`);

  socket = new DglabSocket({ url: wsUrl });

  socket.on('state', (st) => {
    if (st === DGLAB_SOCKET_STATE.WaitingForPeer) {
      setDglabPill('等待 App 扫码', 'pill-warn');
    } else if (st === DGLAB_SOCKET_STATE.Paired) {
      setDglabPill('DG-LAB App 已配对', 'pill-ok');
    } else if (st === DGLAB_SOCKET_STATE.Disconnected) {
      setDglabPill('DG-LAB 已断开', 'pill-err');
      $('ws-connect-btn').textContent = '连接';
    }
  });

  socket.on('client-attached', async (clientId) => {
    addLog(`DG-LAB 4 App 已扫码接入: ${clientId}`, 'ok');
    $('client-count-badge').textContent = `${socket.clientIds.length} 个客户端`;
    try {
      await socket.requestDevices(clientId);
      syncClientDevices(clientId, null, true);
    } catch (e) {
      addLog(`获取设备列表失败: ${e.message}`, 'err');
    }
  });

  socket.on('client-disconnected', (clientId) => {
    clientsDevices.delete(clientId);
    lastDeviceSummaryStr = '';
    $('client-count-badge').textContent = `${socket?.clientIds?.length || 0} 个客户端`;
    addLog(`DG-LAB 4 App 已断开: ${clientId}`, 'warn');
    renderDevices();
  });

  socket.on('devices', (devices, clientId) => {
    syncClientDevices(clientId, devices, true);
  });

  socket.on('error', (err) => {
    addLog(`Socket 错误: ${err?.message || err}`, 'err');
  });

  try {
    const { targetId } = await socket.connect();
    renderQrCode(targetId, wsUrl);
    addLog(`已获取配对 ID (targetId): ${targetId}`, 'ok');
  } catch (e) {
    setDglabPill('连接失败', 'pill-err');
    $('ws-connect-btn').textContent = '连接';
    $('qr-container').textContent = '连接失败，请检查网络或地址';
    addLog(`连接 DG-LAB 服务器失败: ${e.message}`, 'err');
  }
}

function disconnectDglab() {
  if (socket) {
    try { socket.destroy(); } catch (e) {}
    socket = null;
  }
  clientsDevices.clear();
  lastDeviceSummaryStr = '';
  $('client-count-badge').textContent = '0 个客户端';
  $('ws-connect-btn').textContent = '连接';
  $('qr-container').textContent = '已断开，点击「连接」重新生成二维码';
  setDglabPill('DG-LAB 未连接', 'pill-idle');
  renderDevices();
  addLog('已主动断开 DG-LAB 连接', 'warn');
}

// ===================== 硬件指令下发与安全上限 =====================
function getAllActiveDevices() {
  const list = [];
  for (const [clientId, devMap] of clientsDevices.entries()) {
    for (const dev of devMap.values()) {
      list.push({ clientId, dev });
    }
  }
  return list;
}

async function sendAbsoluteIntensity(clientId, slotId, channel, value) {
  if (!socket) return;
  const safeVal = Math.max(0, Math.min(200, Math.round(value)));
  setTrackedStrength(clientId, slotId, channel, safeVal);
  return socket.send(clientId, {
    t: 'req',
    m: 'device.op',
    data: { s: slotId, c: channel, t: V4ActionType.SetIntensity, v: safeVal, p: 1, im: true }
  });
}

function expandFramesForDuration(rawFrames, durationMs) {
  if (!Array.isArray(rawFrames) || rawFrames.length === 0) return [];
  const needed = Math.min(80, Math.max(rawFrames.length, Math.ceil(durationMs / 100)));
  if (rawFrames.length >= needed) return rawFrames.slice(0, needed);
  const out = [];
  for (let i = 0; i < needed; i++) out.push(rawFrames[i % rawFrames.length]);
  return out;
}

function fireChannelStimulus(clientId, dev, ch, { target, cur, durationMs, waveEntry, useTemp }) {
  const chLabel = `${dev.name || dev.slotId} 通道${ch === 0 ? 'A' : 'B'}`;
  const tasks = [];

  if (useTemp) {
    tasks.push(
      socket.setTempIntensity(clientId, dev.slotId, ch, target, durationMs, { priority: 1, immediate: true })
        .catch((e) => addLog(`强度下发失败 [${chLabel}]: ${e?.message || e}`, 'err'))
    );
  } else {
    const safeAdd = Math.max(0, target - cur);
    if (safeAdd > 0) {
      setTrackedStrength(clientId, dev.slotId, ch, cur + safeAdd);
      tasks.push(
        socket.addIntensity(clientId, dev.slotId, ch, safeAdd, { priority: 1, immediate: true })
          .catch((e) => addLog(`增加强度失败 [${chLabel}]: ${e?.message || e}`, 'err'))
      );
    }
  }

  if (waveEntry && Array.isArray(waveEntry.raw) && waveEntry.raw.length > 0) {
    const frames = expandFramesForDuration(waveEntry.raw, durationMs);
    tasks.push(
      socket.sendPulse(clientId, dev.slotId, ch, durationMs, frames, { priority: 1, immediate: true })
        .catch((e) => addLog(`波形下发失败 [${chLabel}]: ${e?.message || e}`, 'err'))
    );
  }
  return tasks;
}

function dispatchStimulus({ reason, durationMs, useTemp = true, isManual = false, isLoop = false, coyote, ovc }) {
  const logSkip = (msg) => {
    if (isLoop) {
      const now = Date.now();
      if (now - lastLoopSkipLogTs < 8000) return;
      lastLoopSkipLogTs = now;
    }
    addLog(`${reason} 未触发设备：${msg}`, 'warn');
  };

  if (!isManual && !config.masterEnabled) {
    logSkip('顶部「联动总开关」处于暂停状态');
    return;
  }
  if (!socket || socket.state !== DGLAB_SOCKET_STATE.Paired) {
    logSkip('尚未配对 DG-LAB 4 App（请扫码连接）');
    return;
  }

  const coyoteOn = Boolean(coyote && coyote.enabled && Number(coyote.delta) > 0);
  const ovcOn = Boolean(ovc && ovc.enabled && Number(ovc.delta) > 0);
  if (!coyoteOn && !ovcOn) {
    logSkip('本事件的「电击」和「震动」开关均未勾选');
    return;
  }

  const entries = getAllActiveDevices();
  if (entries.length === 0) {
    logSkip('App 尚未同步任何设备，请点「刷新设备」');
    return;
  }

  let anySent = false;
  const dispatchedSummaries = [];
  const skipReasons = [];

  for (const { clientId, dev } of entries) {
    const isOvc = isOvcDevice(dev);
    if (isOvc && !ovcOn) continue;
    if (!isOvc && !coyoteOn) continue;

    if (dev?.slotState && dev.slotState.hasDevice === false) {
      skipReasons.push(`${dev.name}未连蓝牙(hasDevice=false)`);
      continue;
    }

    const devRule = isOvc ? ovc : coyote;
    const delta = Number(devRule.delta) || 0;
    const waveKey = devRule.waveKey;
    const waveEntry = getWaveEntry(isOvc, waveKey);
    const dcfg = getDeviceConfig(dev);
    const channels = getDeviceChannels(dev);

    for (const ch of channels) {
      const chCfg = dcfg.channels[ch];
      if (!chCfg || !chCfg.enabled) {
        skipReasons.push(`${dev.name}/${ch === 0 ? 'A' : 'B'}通道未勾选`);
        continue;
      }

      const limit = Math.max(0, Math.min(200, Number(chCfg.maxLimit) || 0));
      if (limit <= 0) {
        skipReasons.push(`${dev.name}/${ch === 0 ? 'A' : 'B'}安全上限为0`);
        continue;
      }

      const cur = getTrackedStrength(clientId, dev, ch);
      const rawTarget = cur + Math.max(1, Math.round(delta));
      const target = normalizeIntensityForDevice(dev, rawTarget, limit);
      if (target <= 0) continue;

      anySent = true;
      fireChannelStimulus(clientId, dev, ch, { target, cur, durationMs, waveEntry, useTemp });
      const tel = extractChannelTelemetry(dev, ch);
      const muteMark = tel.isMuted ? '[App静音!]' : '';
      dispatchedSummaries.push(`${isOvc ? '📳' : '⚡'}${dev.name || dev.slotId}/${ch === 0 ? 'A' : 'B'}=${target}${muteMark}`);
      previewWaveform(isOvc, waveKey, `(目标强度 ${target}/${limit})`);
      currentWaveEndAt = Date.now() + durationMs;
    }
  }

  if (anySent) {
    addLog(`${reason} → 并发下发 [${dispatchedSummaries.join(', ')}]，持续 ${durationMs}ms`, 'ok');
    renderDevices();
  } else {
    const needLabel = [coyoteOn ? '⚡电击(郊狼)' : '', ovcOn ? '📳震动(负鼠)' : ''].filter(Boolean).join(' / ');
    const detail = skipReasons.length > 0 ? skipReasons.join('；') : `未找到匹配 ${needLabel} 的已连接设备`;
    logSkip(detail);
  }
}

async function emergencyStopAll() {
  config.masterEnabled = false;
  updateMasterButtonUI();
  scheduleSaveConfig();

  if (!socket) {
    addLog('🛑 已执行急停（联动已暂停）', 'warn');
    return;
  }

  for (const { clientId, dev } of getAllActiveDevices()) {
    try { await socket.clearOperate(clientId, { slotId: dev.slotId }); } catch (e) {}
    for (const ch of getDeviceChannels(dev)) {
      try {
        await socket.resetIntensity(clientId, dev.slotId, ch, { priority: 2, immediate: true });
        setTrackedStrength(clientId, dev.slotId, ch, 0);
      } catch (e) {}
    }
  }
  currentWaveEndAt = 0;
  $('current-wave-label').textContent = '已急停归零';
  renderDevices();
  addLog('🛑 一键急停：所有设备强度已归零、队列已清空，联动已暂停！', 'warn');
}

// ===================== 设备卡片渲染 =====================
function renderDevices() {
  const container = $('devices-list');
  const entries = getAllActiveDevices();
  if (entries.length === 0) {
    container.innerHTML = `<div class="empty-state">尚未检测到硬件。<br />请先用 DG-LAB 4 App 连接郊狼 / 负鼠后，再扫描左侧二维码。</div>`;
    return;
  }

  container.innerHTML = '';
  for (const { clientId, dev } of entries) {
    const dcfg = getDeviceConfig(dev);
    const isOvc = isOvcDevice(dev);
    const hasHw = !(dev?.slotState && dev.slotState.hasDevice === false);
    const card = document.createElement('div');
    card.className = 'device-card';

    const top = document.createElement('div');
    top.className = 'device-top';
    top.innerHTML = `
      <span class="device-title">${escapeHtml(dev.name || dev.slotId)} ${hasHw ? '<span style="color:#34d399;font-size:11px;">● 在线</span>' : '<span style="color:#fbbf24;font-size:11px;">● 蓝牙未连</span>'}</span>
      <span class="device-type">${escapeHtml(getDeviceTypeLabel(dev))}</span>
    `;
    card.appendChild(top);

    if (!hasHw) {
      const warn = document.createElement('div');
      warn.className = 'mute-alert';
      warn.textContent = '⚠️ App 报告该设备未连接蓝牙 (hasDevice=false)。请在手机 DG-LAB 4 App 连接该硬件后点击「刷新设备」。';
      card.appendChild(warn);
    }

    const stepVal = isOvc ? 10 : 2;
    const rangeStep = isOvc ? 10 : 1;

    for (const ch of getDeviceChannels(dev)) {
      const chCfg = dcfg.channels[ch];
      const chName = ch === V4Channel.A ? '通道 A' : '通道 B';
      const tel = extractChannelTelemetry(dev, ch);
      const curVal = getTrackedStrength(clientId, dev, ch);
      const devMaxText = tel.comfortMax !== null
        ? ` / 舒适上限 ${tel.comfortMax}`
        : (tel.deviceMax !== null ? ` / App上限 ${tel.deviceMax}` : '');
      const warmText = tel.warmUpScale !== null ? ` · 预热 ${Math.round(tel.warmUpScale * 100)}%` : '';
      const muteAlertHtml = tel.isMuted
        ? `<div class="mute-alert">⚠️ 此通道在 DG-LAB 4 App 中处于静音状态，硬件不会放电！请到手机 App 解除静音。</div>`
        : '';

      const row = document.createElement('div');
      row.className = 'channel-row';
      row.innerHTML = `
        <div class="channel-head">
          <label class="switch-label" style="font-size:12px;">
            <input type="checkbox" class="ch-enable-cb" ${chCfg.enabled ? 'checked' : ''} />
            <strong>${chName}</strong>
          </label>
          <span>当前强度: <span class="strength-num">${curVal}</span>${devMaxText}${warmText}</span>
        </div>
        ${muteAlertHtml}
        <div class="limit-row">
          <span>安全上限:</span>
          <input type="range" class="ch-limit-range" min="0" max="200" step="${rangeStep}" value="${chCfg.maxLimit}" />
          <input type="number" class="ch-limit-num" min="0" max="200" step="${rangeStep}" value="${chCfg.maxLimit}" />
        </div>
        <div class="channel-controls">
          <button class="btn btn-xs ch-minus">-${stepVal}</button>
          <button class="btn btn-xs ch-plus">+${stepVal}</button>
          <button class="btn btn-xs btn-accent ch-test">测试脉冲</button>
          <button class="btn btn-xs btn-danger ch-zero">归零</button>
        </div>
      `;

      const cb = row.querySelector('.ch-enable-cb');
      const range = row.querySelector('.ch-limit-range');
      const num = row.querySelector('.ch-limit-num');

      cb.addEventListener('change', () => {
        chCfg.enabled = cb.checked;
        scheduleSaveConfig();
      });

      const updateLimit = (v) => {
        const clamped = Math.max(0, Math.min(200, Number(v) || 0));
        chCfg.maxLimit = clamped;
        range.value = clamped;
        num.value = clamped;
        scheduleSaveConfig();
      };
      range.addEventListener('input', () => updateLimit(range.value));
      num.addEventListener('change', () => updateLimit(num.value));

      row.querySelector('.ch-minus').addEventListener('click', () => {
        const next = normalizeIntensityForDevice(dev, curVal - stepVal, chCfg.maxLimit);
        sendAbsoluteIntensity(clientId, dev.slotId, ch, next).catch((e) => addLog(`降低强度失败: ${e?.message || e}`, 'err'));
        renderDevices();
      });

      row.querySelector('.ch-plus').addEventListener('click', () => {
        const next = normalizeIntensityForDevice(dev, curVal + stepVal, chCfg.maxLimit);
        sendAbsoluteIntensity(clientId, dev.slotId, ch, next).catch((e) => addLog(`增加强度失败: ${e?.message || e}`, 'err'));
        renderDevices();
      });

      row.querySelector('.ch-zero').addEventListener('click', () => {
        socket.clearPulse(clientId, dev.slotId, ch).catch(() => {});
        socket.resetIntensity(clientId, dev.slotId, ch, { priority: 2, immediate: true }).catch(() => {});
        setTrackedStrength(clientId, dev.slotId, ch, 0);
        renderDevices();
        addLog(`已归零 ${dev.name} ${chName}`, 'warn');
      });

      row.querySelector('.ch-test').addEventListener('click', () => {
        const waveKey = isOvc ? config.rules.hpHeal.ovc.waveform : config.rules.hpDamage.coyote.waveform;
        const waveEntry = getWaveEntry(isOvc, waveKey);
        const testTarget = normalizeIntensityForDevice(dev, Math.max(isOvc ? 20 : 12, curVal + stepVal * 2), chCfg.maxLimit);
        fireChannelStimulus(clientId, dev, ch, { target: testTarget, cur: curVal, durationMs: 2000, waveEntry, useTemp: true });
        previewWaveform(isOvc, waveKey, `(手动测试 ${testTarget})`);
        currentWaveEndAt = Date.now() + 2000;
        addLog(`手动测试 ${dev.name} ${chName} → 并发下发强度 ${testTarget} + 波形 ${waveEntry?.label?.cn || waveKey} (2.0s)`, 'ok');
      });

      card.appendChild(row);
    }
    container.appendChild(card);
  }
}

// ===================== 游戏事件处理与 SSE =====================
function updateGameUI(snap) {
  latestSnapshot = snap;
  $('scene-badge').textContent = snap.scene || 'unknown';
  $('battle-tag').textContent = snap.inBattle ? '⚔️ 战斗中' : '🌿 探索 / 剧情';

  if (snap.actor) {
    const a = snap.actor;
    $('actor-name').textContent = a.name || '艾露莎';
    $('hp-text').textContent = `${a.hp} / ${a.mhp}`;
    $('hp-bar').style.width = `${Math.min(100, Math.round((a.hp / Math.max(1, a.mhp)) * 100))}%`;
    $('mp-text').textContent = `${a.mp} / ${a.mmp}`;
    $('mp-bar').style.width = `${Math.min(100, Math.round((a.mp / Math.max(1, a.mmp)) * 100))}%`;
    $('tp-text').textContent = `${a.tp} / ${a.mtp}`;
    $('tp-bar').style.width = `${Math.min(100, Math.round((a.tp / Math.max(1, a.mtp)) * 100))}%`;
  }

  $('var-orgasm').textContent = snap.variables?.[12]?.value ?? 0;
  $('var-lewd').textContent = snap.variables?.[121]?.value ?? 0;

  const chips = [];
  if (snap.activeHBgs) chips.push(`🔊 H音效: ${snap.activeHBgs}`);
  if (snap.actor?.states) {
    for (const st of snap.actor.states) chips.push(`状态: ${st.name}`);
  }
  if (snap.switches) {
    for (const info of Object.values(snap.switches)) {
      if (info.value) chips.push(`开关: ${info.name}`);
    }
  }
  const tagsEl = $('active-tags');
  tagsEl.innerHTML = chips.length > 0
    ? chips.map((c) => `<span class="state-chip">${escapeHtml(c)}</span>`).join('')
    : '<span class="muted-text">暂无激活状态</span>';

  // 借助游戏 SSE 推送同步检查持续刺激，防止浏览器后台降频定时器导致停振
  runLoopTick();
}

function computeScaledDelta(subRule, mode, ratio) {
  if (!subRule) return 0;
  if (mode === 'fixed') return Math.max(1, Number(subRule.intensity || subRule.minDelta || 5));
  const scaled = Math.round((ratio || 0.1) * 100 * Number(subRule.percentScale || 1.5));
  return Math.max(Number(subRule.minDelta || 1), Math.min(Number(subRule.maxDelta || 60), scaled));
}

function triggerSimpleRule(ruleKey, reason, isManual = false) {
  const rule = config.rules[ruleKey];
  if (!rule || (!isManual && !rule.enabled)) return;
  dispatchStimulus({
    reason,
    durationMs: Number(rule.durationMs || 1800),
    useTemp: rule.useTempIntensity !== false,
    isManual,
    coyote: { enabled: Boolean(rule.coyote?.enabled), delta: Number(rule.coyote?.intensity || 8), waveKey: rule.coyote?.waveform },
    ovc: { enabled: Boolean(rule.ovc?.enabled), delta: Number(rule.ovc?.intensity || 20), waveKey: rule.ovc?.waveform }
  });
}

function handleHpDamage(payload, isManual = false) {
  const rule = config.rules.hpDamage;
  if (!isManual && !rule.enabled) return;
  const mode = rule.mode || 'percent';
  const tag = payload.immortal ? '[不死身锁血]' : '';
  dispatchStimulus({
    reason: `🩸 主角受伤${tag} -${payload.damage} (${Math.round((payload.ratio || 0) * 100)}%)`,
    durationMs: Number(rule.durationMs || 2000),
    useTemp: rule.useTempIntensity !== false,
    isManual,
    coyote: { enabled: Boolean(rule.coyote?.enabled), delta: computeScaledDelta(rule.coyote, mode, payload.ratio), waveKey: rule.coyote?.waveform },
    ovc: { enabled: Boolean(rule.ovc?.enabled), delta: computeScaledDelta(rule.ovc, mode, payload.ratio), waveKey: rule.ovc?.waveform }
  });
}

function handleHpHeal(payload, isManual = false) {
  const rule = config.rules.hpHeal;
  if (!isManual && !rule.enabled) return;
  const mode = rule.mode || 'fixed';
  dispatchStimulus({
    reason: `💚 主角回血 +${payload.heal} (${Math.round((payload.ratio || 0) * 100)}%)`,
    durationMs: Number(rule.durationMs || 2000),
    useTemp: rule.useTempIntensity !== false,
    isManual,
    coyote: { enabled: Boolean(rule.coyote?.enabled), delta: computeScaledDelta(rule.coyote, mode, payload.ratio), waveKey: rule.coyote?.waveform },
    ovc: { enabled: Boolean(rule.ovc?.enabled), delta: computeScaledDelta(rule.ovc, mode, payload.ratio), waveKey: rule.ovc?.waveform }
  });
}

function checkLoopActiveReasons() {
  if (!latestSnapshot || !config?.rules?.loopStates) return [];
  const rule = config.rules.loopStates;
  const reasons = [];
  if (rule.watchHBgs !== false && latestSnapshot.activeHBgs) {
    reasons.push(`H音效:${latestSnapshot.activeHBgs}`);
  }
  const stateSet = new Set(rule.watchedStateIds || []);
  const swSet = new Set(rule.watchedSwitchIds || []);
  if (latestSnapshot.actor?.states) {
    for (const st of latestSnapshot.actor.states) {
      if (stateSet.has(st.id)) reasons.push(st.name);
    }
  }
  if (latestSnapshot.switches) {
    for (const [sid, info] of Object.entries(latestSnapshot.switches)) {
      if (info.value && swSet.has(Number(sid))) reasons.push(info.name);
    }
  }
  return reasons;
}

function runLoopTick() {
  const rule = config?.rules?.loopStates;
  const ind = $('loop-active-indicator');
  if (!rule?.enabled || !config?.masterEnabled) {
    if (ind) ind.textContent = '未开启';
    return;
  }
  const reasons = checkLoopActiveReasons();
  if (reasons.length === 0) {
    if (ind) ind.textContent = '待命中';
    return;
  }
  if (ind) ind.textContent = '触发中: ' + reasons.join('/');

  const intervalMs = Math.max(800, Number(rule.intervalMs || 2000));
  const now = Date.now();
  if (now - lastLoopFireTs < intervalMs - 100) return;
  lastLoopFireTs = now;

  dispatchStimulus({
    reason: `🔁 持续刺激 [${reasons.join('+')}]`,
    durationMs: intervalMs,
    useTemp: true,
    isLoop: true,
    coyote: { enabled: Boolean(rule.coyote?.enabled), delta: Number(rule.coyote?.intensity || 8), waveKey: rule.coyote?.waveform },
    ovc: { enabled: Boolean(rule.ovc?.enabled), delta: Number(rule.ovc?.intensity || 20), waveKey: rule.ovc?.waveform }
  });
}

function restartLoopTimer() {
  if (loopTimer) clearInterval(loopTimer);
  const intervalMs = Math.max(800, Number(config?.rules?.loopStates?.intervalMs || 2000));
  loopTimer = setInterval(runLoopTick, Math.min(1000, intervalMs));
}

function connectGameSSE() {
  if (eventSource) eventSource.close();
  eventSource = new EventSource('/api/events');

  eventSource.onopen = () => {
    const pill = $('game-status-pill');
    pill.textContent = '游戏已连接';
    pill.className = 'pill pill-ok';
  };

  eventSource.onerror = () => {
    const pill = $('game-status-pill');
    pill.textContent = '游戏未连接 (等待重连)';
    pill.className = 'pill pill-err';
  };

  eventSource.addEventListener('snapshot', (ev) => updateGameUI(JSON.parse(ev.data).payload));
  eventSource.addEventListener('hp_damage', (ev) => handleHpDamage(JSON.parse(ev.data).payload));
  eventSource.addEventListener('hp_heal', (ev) => handleHpHeal(JSON.parse(ev.data).payload));
  eventSource.addEventListener('h_action', (ev) => {
    const p = JSON.parse(ev.data).payload;
    triggerSimpleRule('hAction', `🔞 H事件动作 [${p.name || p.source || '触发'}]`);
  });
  eventSource.addEventListener('battle_victory', () => triggerSimpleRule('battleVictory', '🏆 战斗胜利反馈'));
  eventSource.addEventListener('battle_defeat', (ev) => {
    const p = JSON.parse(ev.data).payload;
    triggerSimpleRule('battleDefeat', `💀 战斗败北惩罚 (${p.source || '败北'})`);
  });
  eventSource.addEventListener('mp_damage', (ev) => {
    const p = JSON.parse(ev.data).payload;
    triggerSimpleRule('mpDamage', `💫 精神消耗 -${p.damage}`);
  });
  eventSource.addEventListener('ep_gain', (ev) => {
    const p = JSON.parse(ev.data).payload;
    triggerSimpleRule('epGain', `💓 快感上升 +${p.gain}`);
  });
  eventSource.addEventListener('orgasm', (ev) => {
    const p = JSON.parse(ev.data).payload;
    triggerSimpleRule('orgasm', `💥 绝顶/射精爆发 (${p.name || p.source || '触发'})`);
  });
  eventSource.addEventListener('state_add', (ev) => {
    const p = JSON.parse(ev.data).payload;
    addLog(`游戏状态附加: [${p.stateId}] ${p.name}`);
  });
  eventSource.addEventListener('switch_change', (ev) => {
    const p = JSON.parse(ev.data).payload;
    addLog(`游戏开关变化: ${p.name} -> ${p.value ? 'ON' : 'OFF'}`);
  });
}

// ===================== 初始化 =====================
async function init() {
  try {
    await loadConfigFromServer();
    bindRuleInputs();
    restartLoopTimer();
  } catch (e) {
    populateWaveformSelects();
    applyConfigToUI();
    bindRuleInputs();
    restartLoopTimer();
    addLog(`初始化配置失败，使用默认配置: ${e.message}`, 'err');
  }

  connectGameSSE();

  $('ws-connect-btn').addEventListener('click', () => {
    if (socket && socket.state !== DGLAB_SOCKET_STATE.Disconnected && socket.state !== DGLAB_SOCKET_STATE.Idle) {
      disconnectDglab();
    } else {
      connectDglab();
    }
  });

  $('toggle-master-btn').addEventListener('click', () => {
    config.masterEnabled = !config.masterEnabled;
    updateMasterButtonUI();
    scheduleSaveConfig();
    addLog(config.masterEnabled ? '已开启游戏联动' : '已暂停游戏联动', 'warn');
  });

  $('emergency-stop-btn').addEventListener('click', emergencyStopAll);

  $('refresh-devices-btn').addEventListener('click', async () => {
    if (!socket) {
      addLog('尚未连接 DG-LAB 服务器', 'warn');
      return;
    }
    lastDeviceSummaryStr = '';
    for (const cid of socket.clientIds) {
      try {
        await socket.requestDevices(cid);
        syncClientDevices(cid, null, true);
      } catch (e) {
        addLog(`刷新设备失败: ${e.message}`, 'err');
      }
    }
  });

  $('copy-log-btn').addEventListener('click', copyLogToClipboard);
  $('export-log-btn').addEventListener('click', exportLogFile);
  $('clear-log-btn').addEventListener('click', () => {
    logEntries.length = 0;
    $('log-list').innerHTML = '';
  });

  document.querySelectorAll('.test-rule-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rule = btn.getAttribute('data-rule');
      if (rule === 'hpDamage') handleHpDamage({ damage: 25, ratio: 0.15 }, true);
      else if (rule === 'hpHeal') handleHpHeal({ heal: 60, ratio: 0.2 }, true);
      else if (rule === 'hAction') triggerSimpleRule('hAction', '🔞 H事件动作 [手动测试]', true);
      else if (rule === 'battleVictory') triggerSimpleRule('battleVictory', '🏆 战斗胜利反馈 [手动测试]', true);
      else if (rule === 'battleDefeat') triggerSimpleRule('battleDefeat', '💀 战斗败北惩罚 [手动测试]', true);
      else if (rule === 'mpDamage') triggerSimpleRule('mpDamage', '💫 精神消耗 [手动测试]', true);
      else if (rule === 'epGain') triggerSimpleRule('epGain', '💓 快感上升 [手动测试]', true);
      else if (rule === 'orgasm') triggerSimpleRule('orgasm', '💥 绝顶/射精爆发 [手动测试]', true);
    });
  });

  setInterval(() => {
    if (currentWaveEndAt > 0 && Date.now() > currentWaveEndAt) {
      currentWaveEndAt = 0;
      $('current-wave-label').textContent = '待机中';
    }
  }, 500);
}

init();
