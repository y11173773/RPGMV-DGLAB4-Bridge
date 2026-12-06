//=============================================================================
// DGLabBridge.js
//=============================================================================
/*:
 * @plugindesc DG-LAB 4 硬件联动桥接插件（独立网页控制台 + 实时游戏事件推送）
 * @author Antigravity
 *
 * @param Port
 * @text 本地控制台起始端口
 * @type number
 * @default 28460
 *
 * @param AutoOpenBrowser
 * @text 启动游戏时自动打开网页控制台
 * @type boolean
 * @default true
 *
 * @help
 * 在游戏本地启动 HTTP + SSE 服务，托管独立网页控制台（www/dglab-ui/），
 * 实时将角色受伤（含不死身锁血期）、回血、精神消耗、快感/EP变化、
 * 战斗胜利/败北、H事件音效与背景循环、高潮/射精、异常状态与关键开关
 * 推送给网页控制台，由网页控制台通过官方 dglab-kit (V4 WebSocket) 驱动
 * 郊狼、负鼠等 DG-LAB 生态硬件。
 *
 * 游戏内按 F7 键可随时打开/唤醒网页控制台。
 */

(function () {
    'use strict';

    var parameters = PluginManager.parameters('DGLabBridge');
    var START_PORT = Number(parameters['Port'] || 28460);
    var DEFAULT_AUTO_OPEN = String(parameters['AutoOpenBrowser'] || 'true') !== 'false';

    var isNwjs = typeof require === 'function' && typeof process === 'object';
    if (!isNwjs) {
        console.warn('[DGLabBridge] Not running in NW.js environment.');
        return;
    }

    var http = require('http');
    var fs = require('fs');
    var path = require('path');
    var urlMod = require('url');
    var childProcess = require('child_process');

    // 解析 www 目录与游戏根目录
    function resolveDirectories() {
        var wwwDir = '';
        try {
            if (typeof window !== 'undefined' && window.location && window.location.pathname) {
                var p = decodeURIComponent(window.location.pathname);
                if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(p)) {
                    p = p.slice(1);
                }
                var candidate = path.dirname(p);
                if (fs.existsSync(path.join(candidate, 'dglab-ui', 'index.html'))) {
                    wwwDir = candidate;
                }
            }
        } catch (e) {}

        if (!wwwDir) {
            var cwdWww = path.join(process.cwd(), 'www');
            if (fs.existsSync(path.join(cwdWww, 'dglab-ui', 'index.html'))) {
                wwwDir = cwdWww;
            } else {
                wwwDir = path.join(path.dirname(process.execPath), 'www');
            }
        }
        return {
            wwwDir: wwwDir,
            rootDir: path.dirname(wwwDir),
            uiDir: path.join(wwwDir, 'dglab-ui'),
            configPath: path.join(wwwDir, 'dglab-ui', 'config.json')
        };
    }

    var DIRS = resolveDirectories();
    var activePort = START_PORT;
    var activeUrl = 'http://127.0.0.1:' + activePort;
    var sseClients = [];
    var suppressUntil = 0;

    // 关键开关和变量映射（针对《不谙世事的猫娘艾露莎》）
    var WATCHED_SWITCHES = {
        12: '战斗中',
        14: '衣服破损',
        16: '被束缚中',
        17: '插入时',
        18: '活塞运动中',
        19: '再次插入',
        20: '战斗败北',
        22: 'MP为零战斗败北',
        73: '催眠中'
    };

    var WATCHED_VARIABLES = {
        4: 'EP增加值',
        12: '高潮次数',
        121: '色情度',
        122: '性骚扰次数',
        123: '被人类侵犯次数',
        124: '被非人生物侵犯次数'
    };

    // H 音效识别规则（用于战斗 H 与战败后剧情 H 事件实时反馈）
    var ORGASM_SE_PATTERNS = [
        '射精音',
        '中出し',
        'ぶりゅ'
    ];

    var H_ACTION_SE_PATTERNS = [
        '入れる',
        '出し入れ',
        'ぬっきさっし',
        'ＳＥＸＳＥ',
        'SEXSE',
        'びちゃびちゃ',
        '水っぽいねちねち',
        'グリグリ',
        '触手がぬちょぬちょ',
        'スライムが蠢く',
        'squashy-sticky',
        'フェラ',
        '裏筋を舐める',
        '打ち付け',
        '布破る',
        '縛る音',
        '鼓動'
    ];

    var H_BGS_PATTERNS = [
        'ＳＥＸＳＥ',
        'SEXSE',
        'フェラ',
        'squashy-sticky'
    ];

    function matchAnyPattern(name, list) {
        if (!name) return false;
        var s = String(name);
        for (var i = 0; i < list.length; i++) {
            if (s.indexOf(list[i]) !== -1) return true;
        }
        return false;
    }

    // 默认配置
    var DEFAULT_CONFIG = {
        autoOpenBrowser: DEFAULT_AUTO_OPEN,
        wsUrl: 'wss://trex.dungeon-lab.cn/v4',
        masterEnabled: true,
        devices: {},
        rules: {
            hpDamage: {
                enabled: true,
                mode: 'percent',      // 'percent' | 'fixed'
                durationMs: 2000,
                useTempIntensity: true,
                coyote: {
                    enabled: true,
                    intensity: 12,
                    percentScale: 1.5,
                    minDelta: 5,
                    maxDelta: 25,
                    waveform: 'PULSE'
                },
                ovc: {
                    enabled: false,
                    intensity: 30,
                    percentScale: 2.0,
                    minDelta: 10,
                    maxDelta: 60,
                    waveform: 'STEADY_HIT'
                }
            },
            hpHeal: {
                enabled: true,
                mode: 'fixed',        // 'fixed' | 'percent'
                durationMs: 2000,
                useTempIntensity: true,
                coyote: {
                    enabled: false,
                    intensity: 6,
                    percentScale: 1.0,
                    minDelta: 3,
                    maxDelta: 20,
                    waveform: 'BREATHING'
                },
                ovc: {
                    enabled: true,
                    intensity: 30,
                    percentScale: 2.0,
                    minDelta: 10,
                    maxDelta: 60,
                    waveform: 'SOOTHE'
                }
            },
            hAction: {
                enabled: true,
                durationMs: 1800,
                useTempIntensity: true,
                coyote: {
                    enabled: true,
                    intensity: 10,
                    waveform: 'RHYTHM'
                },
                ovc: {
                    enabled: true,
                    intensity: 30,
                    waveform: 'BEAT'
                }
            },
            battleVictory: {
                enabled: true,
                durationMs: 2500,
                useTempIntensity: true,
                coyote: {
                    enabled: false,
                    intensity: 6,
                    waveform: 'BREATHING'
                },
                ovc: {
                    enabled: true,
                    intensity: 20,
                    waveform: 'JOY_CLIMB'
                }
            },
            battleDefeat: {
                enabled: true,
                durationMs: 5000,
                useTempIntensity: true,
                coyote: {
                    enabled: true,
                    intensity: 22,
                    waveform: 'PULSATING'
                },
                ovc: {
                    enabled: true,
                    intensity: 50,
                    waveform: 'ALARM'
                }
            },
            mpDamage: {
                enabled: true,
                durationMs: 1500,
                useTempIntensity: true,
                coyote: {
                    enabled: true,
                    intensity: 8,
                    waveform: 'TEASE_1'
                },
                ovc: {
                    enabled: true,
                    intensity: 20,
                    waveform: 'PINPOINT'
                }
            },
            epGain: {
                enabled: true,
                durationMs: 1400,
                useTempIntensity: true,
                coyote: {
                    enabled: true,
                    intensity: 8,
                    waveform: 'TIDE'
                },
                ovc: {
                    enabled: true,
                    intensity: 20,
                    waveform: 'UNDERTOW'
                }
            },
            orgasm: {
                enabled: true,
                durationMs: 4500,
                useTempIntensity: true,
                coyote: {
                    enabled: true,
                    intensity: 20,
                    waveform: 'HEARTBEAT'
                },
                ovc: {
                    enabled: true,
                    intensity: 50,
                    waveform: 'AFTERSHOCK'
                }
            },
            loopStates: {
                enabled: true,
                intervalMs: 2000,
                coyote: {
                    enabled: true,
                    intensity: 8,
                    waveform: 'BUBBLE'
                },
                ovc: {
                    enabled: true,
                    intensity: 20,
                    waveform: 'SURF_WAVE'
                },
                watchedStateIds: [14, 17, 20, 24, 26, 27, 46],
                watchedSwitchIds: [16, 17, 18, 19],
                watchHBgs: true
            }
        }
    };

    function migrateLegacyRule(rule, defRule) {
        if (!rule || typeof rule !== 'object') return defRule;
        if (!rule.coyote) {
            rule.coyote = JSON.parse(JSON.stringify(defRule.coyote));
            if (typeof rule.coyoteWaveform === 'string') rule.coyote.waveform = rule.coyoteWaveform;
            if (typeof rule.intensity === 'number') rule.coyote.intensity = rule.intensity;
            if (typeof rule.percentScale === 'number') rule.coyote.percentScale = rule.percentScale;
            if (typeof rule.minDelta === 'number') rule.coyote.minDelta = rule.minDelta;
            if (typeof rule.maxDelta === 'number') rule.coyote.maxDelta = rule.maxDelta;
        }
        if (!rule.ovc) {
            rule.ovc = JSON.parse(JSON.stringify(defRule.ovc));
            if (typeof rule.ovcWaveform === 'string') rule.ovc.waveform = rule.ovcWaveform;
        }
        return rule;
    }

    function loadConfig() {
        try {
            if (fs.existsSync(DIRS.configPath)) {
                var raw = fs.readFileSync(DIRS.configPath, 'utf8');
                var parsed = JSON.parse(raw);
                if (parsed && parsed.rules) {
                    var rKeys = Object.keys(DEFAULT_CONFIG.rules);
                    for (var i = 0; i < rKeys.length; i++) {
                        var rk = rKeys[i];
                        if (parsed.rules[rk]) {
                            parsed.rules[rk] = migrateLegacyRule(parsed.rules[rk], DEFAULT_CONFIG.rules[rk]);
                        }
                    }
                }
                return deepMerge(JSON.parse(JSON.stringify(DEFAULT_CONFIG)), parsed);
            }
        } catch (e) {
            console.error('[DGLabBridge] Failed to read config.json:', e);
        }
        return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    }

    function saveConfig(cfg) {
        try {
            if (!fs.existsSync(DIRS.uiDir)) {
                fs.mkdirSync(DIRS.uiDir);
            }
            fs.writeFileSync(DIRS.configPath, JSON.stringify(cfg, null, 2), 'utf8');
            return true;
        } catch (e) {
            console.error('[DGLabBridge] Failed to save config.json:', e);
            return false;
        }
    }

    function deepMerge(target, source) {
        if (!source || typeof source !== 'object') return target;
        var keys = Object.keys(source);
        for (var i = 0; i < keys.length; i++) {
            var k = keys[i];
            var sv = source[k];
            if (sv && typeof sv === 'object' && !Array.isArray(sv) && target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) {
                target[k] = deepMerge(target[k], sv);
            } else {
                target[k] = sv;
            }
        }
        return target;
    }

    var currentConfig = loadConfig();
    var activeHBgsName = '';

    // 获取核心主角（艾露莎 Actor 1 或当前领队）
    function getTrackedActor() {
        if (typeof $gameActors !== 'undefined' && $gameActors) {
            var a1 = $gameActors.actor(1);
            if (a1) return a1;
        }
        if (typeof $gameParty !== 'undefined' && $gameParty && $gameParty.leader) {
            return $gameParty.leader();
        }
        return null;
    }

    function isTrackedActor(battler) {
        if (!battler || !battler.isActor || !battler.isActor()) return false;
        if (battler.actorId && battler.actorId() === 1) return true;
        var tracked = getTrackedActor();
        return Boolean(tracked && battler === tracked);
    }

    function getSceneName() {
        if (typeof SceneManager === 'undefined' || !SceneManager._scene) return 'unknown';
        var ctor = SceneManager._scene.constructor;
        return ctor && ctor.name ? ctor.name : 'unknown';
    }

    function buildSnapshot() {
        var actor = getTrackedActor();
        var states = [];
        if (actor && actor.states) {
            var stList = actor.states();
            for (var i = 0; i < stList.length; i++) {
                if (stList[i]) {
                    states.push({ id: stList[i].id, name: stList[i].name });
                }
            }
        }

        var switches = {};
        if (typeof $gameSwitches !== 'undefined' && $gameSwitches) {
            var swKeys = Object.keys(WATCHED_SWITCHES);
            for (var j = 0; j < swKeys.length; j++) {
                var sid = Number(swKeys[j]);
                switches[sid] = {
                    name: WATCHED_SWITCHES[sid],
                    value: Boolean($gameSwitches.value(sid))
                };
            }
        }

        var variables = {};
        if (typeof $gameVariables !== 'undefined' && $gameVariables) {
            var vKeys = Object.keys(WATCHED_VARIABLES);
            for (var k = 0; k < vKeys.length; k++) {
                var vid = Number(vKeys[k]);
                variables[vid] = {
                    name: WATCHED_VARIABLES[vid],
                    value: Number($gameVariables.value(vid) || 0)
                };
            }
        }

        return {
            ts: Date.now(),
            scene: getSceneName(),
            inBattle: Boolean(typeof $gameParty !== 'undefined' && $gameParty && $gameParty.inBattle()),
            activeHBgs: activeHBgsName,
            actor: actor ? {
                id: actor.actorId(),
                name: actor.name(),
                hp: actor.hp,
                mhp: actor.mhp,
                mp: actor.mp,
                mmp: actor.mmp,
                tp: actor.tp,
                mtp: actor.maxTp ? actor.maxTp() : 100,
                states: states
            } : null,
            switches: switches,
            variables: variables
        };
    }

    function broadcastEvent(eventName, payload) {
        if (Date.now() < suppressUntil && eventName !== 'snapshot') {
            return;
        }
        var dataStr = JSON.stringify({
            event: eventName,
            ts: Date.now(),
            payload: payload
        });
        var msg = 'event: ' + eventName + '\ndata: ' + dataStr + '\n\n';
        for (var i = sseClients.length - 1; i >= 0; i--) {
            try {
                sseClients[i].write(msg);
            } catch (e) {
                sseClients.splice(i, 1);
            }
        }
    }

    // 打开默认浏览器
    function openConsoleInBrowser() {
        try {
            if (typeof nw !== 'undefined' && nw.Shell && nw.Shell.openExternal) {
                nw.Shell.openExternal(activeUrl);
                return;
            }
        } catch (e) {}
        try {
            if (process.platform === 'win32') {
                childProcess.exec('cmd /c start "" "' + activeUrl + '"');
            }
        } catch (e2) {
            console.error('[DGLabBridge] Cannot open browser:', e2);
        }
    }

    function writeShortcutFile() {
        try {
            var shortcutPath = path.join(DIRS.rootDir, '打开DG-LAB控制台.url');
            var content = '[InternetShortcut]\r\nURL=' + activeUrl + '\r\n';
            fs.writeFileSync(shortcutPath, content, 'utf8');
        } catch (e) {}
    }

    function getMimeType(filePath) {
        var ext = path.extname(filePath).toLowerCase();
        if (ext === '.html') return 'text/html; charset=utf-8';
        if (ext === '.css') return 'text/css; charset=utf-8';
        if (ext === '.js' || ext === '.mjs') return 'application/javascript; charset=utf-8';
        if (ext === '.json') return 'application/json; charset=utf-8';
        if (ext === '.svg') return 'image/svg+xml';
        if (ext === '.png') return 'image/png';
        return 'application/octet-stream';
    }

    function sendJson(res, statusCode, obj) {
        var body = JSON.stringify(obj);
        res.writeHead(statusCode, {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type'
        });
        res.end(body);
    }

    function handleHttpRequest(req, res) {
        if (req.method === 'OPTIONS') {
            res.writeHead(204, {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type'
            });
            res.end();
            return;
        }

        var parsedUrl = urlMod.parse(req.url, true);
        var pathname = parsedUrl.pathname || '/';

        if (pathname === '/api/state' && req.method === 'GET') {
            sendJson(res, 200, { ok: true, url: activeUrl, snapshot: buildSnapshot() });
            return;
        }

        if (pathname === '/api/config' && req.method === 'GET') {
            sendJson(res, 200, { ok: true, config: currentConfig });
            return;
        }

        if (pathname === '/api/config' && req.method === 'POST') {
            var chunks = [];
            req.on('data', function (chunk) { chunks.push(chunk); });
            req.on('end', function () {
                try {
                    var bodyStr = Buffer.concat(chunks).toString('utf8');
                    var incoming = JSON.parse(bodyStr);
                    currentConfig = deepMerge(JSON.parse(JSON.stringify(DEFAULT_CONFIG)), incoming);
                    saveConfig(currentConfig);
                    sendJson(res, 200, { ok: true, config: currentConfig });
                } catch (e) {
                    sendJson(res, 400, { ok: false, error: String(e) });
                }
            });
            return;
        }

        if (pathname === '/api/events' && req.method === 'GET') {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
                'Access-Control-Allow-Origin': '*'
            });
            res.write('retry: 2000\n\n');
            sseClients.push(res);

            var initData = JSON.stringify({ event: 'snapshot', ts: Date.now(), payload: buildSnapshot() });
            res.write('event: snapshot\ndata: ' + initData + '\n\n');

            req.on('close', function () {
                var idx = sseClients.indexOf(res);
                if (idx >= 0) sseClients.splice(idx, 1);
            });
            return;
        }

        var relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        var safePath = path.normalize(relPath).replace(/^(\.\.[\/\\])+/, '');
        var targetFile = path.join(DIRS.uiDir, safePath);
        if (targetFile.indexOf(DIRS.uiDir) !== 0) {
            res.writeHead(403);
            res.end('Forbidden');
            return;
        }

        fs.readFile(targetFile, function (err, data) {
            if (err) {
                res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('Not Found: ' + safePath);
                return;
            }
            res.writeHead(200, {
                'Content-Type': getMimeType(targetFile),
                'Cache-Control': 'no-store'
            });
            res.end(data);
        });
    }

    function startServer(port, attemptsLeft) {
        var server = http.createServer(handleHttpRequest);
        server.on('error', function (err) {
            if (err && err.code === 'EADDRINUSE' && attemptsLeft > 0) {
                startServer(port + 1, attemptsLeft - 1);
            } else {
                console.error('[DGLabBridge] HTTP server error:', err);
            }
        });
        server.listen(port, '127.0.0.1', function () {
            activePort = port;
            activeUrl = 'http://127.0.0.1:' + activePort;
            console.log('[DGLabBridge] Console running at ' + activeUrl);
            writeShortcutFile();
            updateBadgeText();
            if (currentConfig.autoOpenBrowser) {
                setTimeout(openConsoleInBrowser, 900);
            }
        });
    }

    // 在标题画面显示小巧入口标签
    var badgeEl = null;
    function createBadge() {
        if (badgeEl || typeof document === 'undefined' || !document.body) return;
        badgeEl = document.createElement('div');
        badgeEl.id = 'dglab-bridge-badge';
        badgeEl.style.cssText = [
            'position:fixed',
            'top:10px',
            'right:10px',
            'z-index:99999',
            'background:rgba(18,22,33,0.82)',
            'color:#e2e8f0',
            'border:1px solid rgba(56,189,248,0.55)',
            'border-radius:8px',
            'padding:6px 12px',
            'font-family:sans-serif',
            'font-size:12px',
            'cursor:pointer',
            'user-select:none',
            'backdrop-filter:blur(4px)',
            'box-shadow:0 2px 10px rgba(0,0,0,0.4)'
        ].join(';');
        badgeEl.title = '点击打开 DG-LAB 独立网页控制台 (快捷键 F7)';
        badgeEl.addEventListener('click', function () {
            openConsoleInBrowser();
        });
        document.body.appendChild(badgeEl);
        updateBadgeText();
    }

    function updateBadgeText() {
        if (!badgeEl) return;
        badgeEl.textContent = '⚡ DG-LAB 控制台 (F7)';
    }

    function setBadgeVisible(visible) {
        if (!badgeEl) return;
        badgeEl.style.display = visible ? 'block' : 'none';
    }

    if (typeof document !== 'undefined') {
        document.addEventListener('keydown', function (ev) {
            if (ev.keyCode === 118) { // F7
                ev.preventDefault();
                openConsoleInBrowser();
            }
        });
    }

    // 防止读档/新游戏瞬间误触发事件
    var _DataManager_setupNewGame = DataManager.setupNewGame;
    DataManager.setupNewGame = function () {
        suppressUntil = Date.now() + 1500;
        activeHBgsName = '';
        _DataManager_setupNewGame.apply(this, arguments);
        resetPollingBaseline();
    };

    var _DataManager_loadGameWithoutRescue = DataManager.loadGameWithoutRescue;
    DataManager.loadGameWithoutRescue = function (savefileId) {
        suppressUntil = Date.now() + 1500;
        activeHBgsName = '';
        var res = _DataManager_loadGameWithoutRescue.apply(this, arguments);
        resetPollingBaseline();
        return res;
    };

    var _Scene_Title_start = Scene_Title.prototype.start;
    Scene_Title.prototype.start = function () {
        _Scene_Title_start.apply(this, arguments);
        activeHBgsName = '';
        createBadge();
        setBadgeVisible(true);
    };

    var _Scene_Title_terminate = Scene_Title.prototype.terminate;
    Scene_Title.prototype.terminate = function () {
        _Scene_Title_terminate.apply(this, arguments);
        setBadgeVisible(false);
    };

    // ==================== 战斗胜利 / 败北 Hook ====================
    var lastDefeatTs = 0;
    var lastVictoryTs = 0;

    function emitBattleDefeat(source) {
        var now = Date.now();
        if (now - lastDefeatTs < 3000) return;
        lastDefeatTs = now;
        broadcastEvent('battle_defeat', { source: source });
    }

    var _BattleManager_processVictory = BattleManager.processVictory;
    BattleManager.processVictory = function () {
        var now = Date.now();
        if (now - lastVictoryTs > 2000) {
            lastVictoryTs = now;
            broadcastEvent('battle_victory', { source: 'processVictory' });
        }
        return _BattleManager_processVictory.apply(this, arguments);
    };

    var _BattleManager_processDefeat = BattleManager.processDefeat;
    BattleManager.processDefeat = function () {
        emitBattleDefeat('processDefeat');
        return _BattleManager_processDefeat.apply(this, arguments);
    };

    // ==================== H 音效与背景循环 BGS Hook ====================
    var lastHActionSeTs = 0;
    var lastOrgasmSeTs = 0;

    var _AudioManager_playSe = AudioManager.playSe;
    AudioManager.playSe = function (se) {
        if (se && se.name) {
            var now = Date.now();
            if (matchAnyPattern(se.name, ORGASM_SE_PATTERNS)) {
                if (now - lastOrgasmSeTs > 1200) {
                    lastOrgasmSeTs = now;
                    broadcastEvent('orgasm', { source: 'se', name: se.name });
                }
            } else if (matchAnyPattern(se.name, H_ACTION_SE_PATTERNS)) {
                if (now - lastHActionSeTs > 500) {
                    lastHActionSeTs = now;
                    broadcastEvent('h_action', { source: 'se', name: se.name });
                }
            }
        }
        return _AudioManager_playSe.apply(this, arguments);
    };

    var _AudioManager_playBgs = AudioManager.playBgs;
    AudioManager.playBgs = function (bgs, pos) {
        if (bgs && bgs.name && matchAnyPattern(bgs.name, H_BGS_PATTERNS)) {
            if (activeHBgsName !== bgs.name) {
                activeHBgsName = bgs.name;
                broadcastEvent('h_action', { source: 'bgs_start', name: bgs.name });
            }
        } else {
            activeHBgsName = '';
        }
        return _AudioManager_playBgs.apply(this, arguments);
    };

    var _AudioManager_stopBgs = AudioManager.stopBgs;
    AudioManager.stopBgs = function () {
        activeHBgsName = '';
        return _AudioManager_stopBgs.apply(this, arguments);
    };

    var _AudioManager_fadeOutBgs = AudioManager.fadeOutBgs;
    AudioManager.fadeOutBgs = function (duration) {
        activeHBgsName = '';
        return _AudioManager_fadeOutBgs.apply(this, arguments);
    };

    // ==================== 角色数值与状态 Hook ====================
    var lastHpEventTs = 0;
    var lastHpHealTs = 0;
    var lastMpEventTs = 0;

    var _Game_Battler_gainHp = Game_Battler.prototype.gainHp;
    Game_Battler.prototype.gainHp = function (value) {
        var beforeHp = this.hp;
        _Game_Battler_gainHp.call(this, value);
        var delta = this.hp - beforeHp;
        if (isTrackedActor(this)) {
            if (value < 0 || delta < 0) {
                // 即使处于 [3] 不死之身 锁血(hp=1)，只要收到负值伤害仍触发电击！
                var dmg = delta < 0 ? -delta : -value;
                if (dmg > 0) {
                    lastHpEventTs = Date.now();
                    broadcastEvent('hp_damage', {
                        actorName: this.name(),
                        damage: dmg,
                        ratio: dmg / Math.max(1, this.mhp),
                        hp: this.hp,
                        mhp: this.mhp,
                        immortal: delta === 0
                    });
                }
            } else if (delta > 0) {
                lastHpHealTs = Date.now();
                broadcastEvent('hp_heal', {
                    actorName: this.name(),
                    heal: delta,
                    ratio: delta / Math.max(1, this.mhp),
                    hp: this.hp,
                    mhp: this.mhp
                });
            }
        }
    };

    var _Game_Battler_gainMp = Game_Battler.prototype.gainMp;
    Game_Battler.prototype.gainMp = function (value) {
        var beforeMp = this.mp;
        _Game_Battler_gainMp.call(this, value);
        var delta = this.mp - beforeMp;
        if (isTrackedActor(this) && (value < 0 || delta < 0)) {
            var loss = delta < 0 ? -delta : -value;
            if (loss > 0) {
                lastMpEventTs = Date.now();
                broadcastEvent('mp_damage', {
                    actorName: this.name(),
                    damage: loss,
                    ratio: loss / Math.max(1, this.mmp),
                    mp: this.mp,
                    mmp: this.mmp
                });
            }
        }
    };

    var _Game_Battler_gainTp = Game_Battler.prototype.gainTp;
    Game_Battler.prototype.gainTp = function (value) {
        var beforeTp = this.tp;
        _Game_Battler_gainTp.call(this, value);
        var delta = this.tp - beforeTp;
        if ((delta > 0 || value > 0) && isTrackedActor(this)) {
            broadcastEvent('ep_gain', {
                source: 'tp',
                gain: delta > 0 ? delta : value,
                tp: this.tp
            });
        }
    };

    var _Game_Battler_gainSilentTp = Game_Battler.prototype.gainSilentTp;
    Game_Battler.prototype.gainSilentTp = function (value) {
        var beforeTp = this.tp;
        _Game_Battler_gainSilentTp.call(this, value);
        var delta = this.tp - beforeTp;
        if ((delta > 0 || value > 0) && isTrackedActor(this)) {
            broadcastEvent('ep_gain', {
                source: 'tp_silent',
                gain: delta > 0 ? delta : value,
                tp: this.tp
            });
        }
    };

    var _Game_Battler_addState = Game_Battler.prototype.addState;
    Game_Battler.prototype.addState = function (stateId) {
        var hadState = this.isStateAffected(stateId);
        _Game_Battler_addState.call(this, stateId);
        if (!hadState && this.isStateAffected(stateId) && isTrackedActor(this)) {
            var st = $dataStates && $dataStates[stateId];
            var name = st ? st.name : ('State #' + stateId);
            broadcastEvent('state_add', {
                stateId: stateId,
                name: name
            });
            if (stateId === 19) { // 绝顶
                broadcastEvent('orgasm', {
                    source: 'state_19',
                    name: name
                });
            }
        }
    };

    var _Game_Battler_removeState = Game_Battler.prototype.removeState;
    Game_Battler.prototype.removeState = function (stateId) {
        var hadState = this.isStateAffected(stateId);
        _Game_Battler_removeState.call(this, stateId);
        if (hadState && !this.isStateAffected(stateId) && isTrackedActor(this)) {
            var st = $dataStates && $dataStates[stateId];
            broadcastEvent('state_remove', {
                stateId: stateId,
                name: st ? st.name : ('State #' + stateId)
            });
        }
    };

    // ==================== 轮询兜底监控 ====================
    var prevState = {
        hp: null,
        mp: null,
        vars: {},
        switches: {},
        snapshotJson: '',
        lastHeartbeatTs: 0
    };

    function resetPollingBaseline() {
        prevState.hp = null;
        prevState.mp = null;
        prevState.vars = {};
        prevState.switches = {};
        prevState.snapshotJson = '';
    }

    function pollGameState() {
        try {
            var snap = buildSnapshot();
            var now = Date.now();

            if (snap.actor) {
                if (prevState.hp !== null && snap.actor.hp < prevState.hp && (now - lastHpEventTs > 250)) {
                    var dmg = prevState.hp - snap.actor.hp;
                    broadcastEvent('hp_damage', {
                        actorName: snap.actor.name,
                        damage: dmg,
                        ratio: dmg / Math.max(1, snap.actor.mhp),
                        hp: snap.actor.hp,
                        mhp: snap.actor.mhp
                    });
                } else if (prevState.hp !== null && snap.actor.hp > prevState.hp && (now - lastHpHealTs > 250)) {
                    var healVal = snap.actor.hp - prevState.hp;
                    broadcastEvent('hp_heal', {
                        actorName: snap.actor.name,
                        heal: healVal,
                        ratio: healVal / Math.max(1, snap.actor.mhp),
                        hp: snap.actor.hp,
                        mhp: snap.actor.mhp
                    });
                }
                if (prevState.mp !== null && snap.actor.mp < prevState.mp && (now - lastMpEventTs > 250)) {
                    var mpLoss = prevState.mp - snap.actor.mp;
                    broadcastEvent('mp_damage', {
                        actorName: snap.actor.name,
                        damage: mpLoss,
                        ratio: mpLoss / Math.max(1, snap.actor.mmp),
                        mp: snap.actor.mp,
                        mmp: snap.actor.mmp
                    });
                }
                prevState.hp = snap.actor.hp;
                prevState.mp = snap.actor.mp;
            } else {
                prevState.hp = null;
                prevState.mp = null;
            }

            // 监控高潮次数 (12) 以及 色情度/侵犯次数 (121/122/123/124)
            var varIds = [12, 121, 122, 123, 124];
            for (var vi = 0; vi < varIds.length; vi++) {
                var vid = varIds[vi];
                var vVal = snap.variables[vid] ? snap.variables[vid].value : 0;
                if (vid in prevState.vars && vVal > prevState.vars[vid]) {
                    if (vid === 12) {
                        broadcastEvent('orgasm', {
                            source: 'var_12',
                            name: '高潮次数 +' + (vVal - prevState.vars[vid]),
                            count: vVal,
                            delta: vVal - prevState.vars[vid]
                        });
                    } else {
                        broadcastEvent('h_action', {
                            source: 'var_' + vid,
                            name: snap.variables[vid].name + ' +' + (vVal - prevState.vars[vid])
                        });
                    }
                }
                prevState.vars[vid] = vVal;
            }

            // 监控关键开关变化（含战斗败北开关 20 / 22）
            var swIds = Object.keys(snap.switches);
            for (var i = 0; i < swIds.length; i++) {
                var sid = Number(swIds[i]);
                var curVal = snap.switches[sid].value;
                if (sid in prevState.switches && prevState.switches[sid] !== curVal) {
                    broadcastEvent('switch_change', {
                        switchId: sid,
                        name: snap.switches[sid].name,
                        value: curVal
                    });
                    if (curVal === true && (sid === 20 || sid === 22)) {
                        emitBattleDefeat('switch_' + sid);
                    }
                    if (curVal === true && (sid === 17 || sid === 18 || sid === 19)) {
                        broadcastEvent('h_action', {
                            source: 'switch_' + sid,
                            name: snap.switches[sid].name
                        });
                    }
                }
                prevState.switches[sid] = curVal;
            }

            var snapCopy = JSON.stringify({
                scene: snap.scene,
                inBattle: snap.inBattle,
                activeHBgs: snap.activeHBgs,
                actor: snap.actor,
                switches: snap.switches,
                variables: snap.variables
            });
            if (snapCopy !== prevState.snapshotJson || (now - prevState.lastHeartbeatTs > 4000)) {
                prevState.snapshotJson = snapCopy;
                prevState.lastHeartbeatTs = now;
                broadcastEvent('snapshot', snap);
            }
        } catch (e) {}
    }

    startServer(START_PORT, 15);
    setInterval(pollGameState, 150);
})();
