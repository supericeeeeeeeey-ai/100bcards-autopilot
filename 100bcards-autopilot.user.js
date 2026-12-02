// ==UserScript==
// @name         100bcards Configurable AutoPilot
// @namespace    https://100bcards.com/
// @version      1.2.1
// @description  State-machine auto loop for 100bcards with live/dry-run control, storage probing, retry/backoff and JSON backup.
// @author       local
// @match        https://100bcards.com/*
// @match        https://www.100bcards.com/*
// @run-at       document-start
// @grant        none
// @noframes
// ==/UserScript==

/*
 * SAFETY NOTES
 * - This machine-installed copy starts in LIVE mode. Use the panel's DRY/LIVE button or
 *   __BC_AUTOPILOT__.pause() to stop real clicking at any time.
 * - This script never bypasses CAPTCHA, login, rate limits or other access controls.
 * - It reads game storage but does not silently rewrite game state. Game actions go through
 *   public page code, exposed globals (when configured), or normal DOM clicks.
 * - Storage keys/selectors below were observed on 2026-12-02. Treat them as starting points,
 *   not permanent API guarantees. Search for "TODO" and "待确认" before enabling live mode.
 */

(function () {
  'use strict';

  const SCRIPT_NAME = '[100bcards AutoPilot]';
  const SCRIPT_VERSION = '1.2.1';
  const SCRIPT_STATE_KEY = '__tm_100bcards_autopilot_state_v1__';
  const SCRIPT_LEASE_KEY = '__tm_100bcards_autopilot_lease_v1__';
  const BACKUP_FORMAT = '100bcards-autopilot-backup';

  // ---------------------------------------------------------------------------
  // CONFIG: edit this object first.
  // ---------------------------------------------------------------------------
  const CONFIG = {
    // This build is configured for automatic operation. Set to true, or use the
    // panel's DRY/LIVE button, whenever you want a log-only safety pass.
    dryRun: false,
    autoStart: true,

    poll: {
      minMs: 1000,
      maxMs: 3000,
      actionMinMs: 200,
      actionMaxMs: 800,
      domReadyTimeoutMs: 12000,
      actionAckTimeoutMs: 15000,
      idbProbeIntervalMs: 60000,
    },

    safety: {
      maxConsecutiveFailures: 5,
      backoffBaseMs: 4000,
      backoffMaxMs: 120000,
      maxActionsPerMinute: 24,
      singleTabLease: true,
      leaseTtlMs: 20000,
      alertOnPause: false,
      // 0 disables the guard. Set positive values if the site exposes a hard cap.
      maxPacksBeforePause: 0,
      maxChestsBeforePause: 0,
    },

    packs: {
      // The site currently has two packs that require typing a name before opening.
      // These packs stay untouched in the save and are never opened by the automation.
      skipTextInputKinds: ['past', 'namesake'],
    },

    storage: {
      // 待确认: observed on 2026-12-02 in DevTools > Application > Local Storage.
      // If this changes, leave the old value and autoDiscover will try other JSON keys.
      localStorageKeys: ['human-archive-pixel-2'],
      sessionStorageKeys: [],
      autoDiscover: true,
      autoDiscoverMinScore: 8,
      maxJsonBytes: 6000000,

      // Fallback only when no timestamp can be read from storage.
      fallbackClaimCooldownMs: 5 * 60 * 1000,
      fallbackExpMax: 10,

      // TODO/待确认: paths are relative to the detected save object. Use dot notation.
      fields: {
        packs: ['packs'],
        currentPack: ['currentPack'],
        pending: ['pending'],
        chests: ['chests'],
        level: ['level.lv'],
        exp: ['level.charge'],
        expMax: ['level.chargeMax', 'level.max'],
        lastClaimAt: ['market.baseAt', 'lastClaimAt', 'claim.lastClaimAt'],
        nextClaimAt: ['nextClaimAt', 'claim.nextClaimAt'],
        market: ['market'],
      },

      // 待确认: 15-minute market shelf and the 5-minute base gift observed on the site.
      market: {
        offersPath: ['market.offers'],
        claimedPath: ['market.claimed'],
        slotPath: ['market.slot'],
        shelfIntervalMs: 15 * 60 * 1000,
      },

      indexedDB: {
        // Read-only fallback. If the site moves data here, set databaseNames/storeNames
        // explicitly if indexedDB.databases() is unavailable in your browser.
        enabled: true,
        autoDiscover: true,
        databaseNames: [], // e.g. ['my-game-db']
        storeNames: [],    // empty = all stores in a discovered database
        maxDatabaseCount: 20,
        maxStoresPerDatabase: 20,
        maxRecordsPerStore: 1000,
        maxDepth: 8,
      },
    },

    // TODO/待确认: observed selectors. Arrays are priority-ordered.
    selectors: {
      homeNav: ['#homeButton', '[data-nav="home"]', 'a[href="#home"]'],
      marketNav: ['#marketButton', '[data-nav="market"]', 'a[href="#market"]'],
      homeView: ['#homeView', '[data-view="home"]', 'main.home'],
      marketView: ['#marketView', '[data-view="market"]', 'main.market'],
      resultView: ['#resultView', '[data-view="result"]', 'main.result'],

      claimBase: ['#baseOffer [data-base]', '[data-claim="base"]', '[data-action="claim-base"]'],
      claimFree: ['#marketFree [data-free]', '[data-claim="free"]', '[data-action="claim-free"]'],
      claimOffer: ['#marketGrid [data-claim]', '[data-offer] .claim', '[data-action="claim-offer"]'],
      claimAnyExtra: ['main button.claim', '[data-action="claim-pack"]'],

      openPack: ['#pouch', '[data-action="open-pack"]', 'button.open-pack'],
      packTray: ['#tray [data-pack]', '.pack-tray [data-pack]', '[data-pack]'],
      namePackInput: ['#pastInput'],
      levelReward: [
        '#levelChest.has',
        '[data-action="claim-level-reward"]',
        '[data-action="open-level-chest"]',
        '[data-action="level-up"]',
        'button.upgrade-button',
      ],
      continueResult: ['#resultView #againButton', '#againButton', '[data-action="next-card"]', '[data-action="continue"]'],
      levelDialogOk: ['#levelDialogOk', '#levelDialog .lu-ok', '[data-action="confirm-level"]'],

      blockingDialog: [
        '#levelDialog:not([hidden])',
        'dialog[open]',
        '[role="dialog"]:not([hidden])',
        '.modal.show',
        '.modal.open',
      ],
      manualInput: [
        '#pastInput',
        'dialog[open] input:not([type="hidden"])',
        '[role="dialog"] input:not([type="hidden"])',
        '[role="dialog"] textarea',
      ],
      closeDialog: [
        '[data-close]',
        '.dialog-close',
        '.modal-close',
        'button[aria-label="Close"]',
        'button[aria-label="关闭"]',
      ],
      message: ['[role="alert"]', '.toast', '.message', '.error', '.notice'],
      login: ['form[action*="login" i]', 'input[type="password"]', '[data-login-required]'],
      captcha: ['iframe[src*="captcha" i]', '[class*="captcha" i]', '#challenge-form'],

      // Optional DOM fallback metrics.
      domPacksCurrent: ['#pileCount'],
      domPacksTray: ['.tray-count'],
      domChests: ['#chestBadge', '[data-role="chest-count"]', '.chest-badge'],
      domLevel: ['#levelNum', '[data-role="level"]'],
      domExp: ['#levelBar .on', '.level-bar .on'],
      domClaimTimer: ['#baseTimer', '[data-role="claim-timer"]'],
      domMarketBadge: ['#marketButton .entry-badge', '.entry-badge:not([hidden])'],
    },

    // TODO/待确认: the current site does not expose these functions to window because the
    // game code is inside an IIFE. If a future/public build exposes them, put names here,
    // for example claimPack: 'claimPack'. Leave empty to use DOM clicks.
    globals: {
      claimPack: '',
      openPack: '',
      claimLevelReward: '',
      continueResult: '',
    },

    // Optional route fallback for a truly multi-page implementation. The observed site is SPA.
    // Example: { home: '/', market: '/market' }.
    routeUrls: {
      home: '',
      market: '',
    },

    text: {
      manualRequirementPatterns: [/输入.*名字/, /你的名字/, /name/i],
      loginPatterns: [/登录已失效/, /请重新登录/, /session expired/i, /sign in/i],
      captchaPatterns: [/captcha/i, /验证码/, /人机验证/, /cloudflare challenge/i],
      storageFullPatterns: [/背包.*(满|上限)/, /卡包.*(满|上限)/, /inventory.*full/i, /pack.*limit/i, /storage.*full/i],
    },

    panel: {
      enabled: true,
      startCollapsed: false,
      maxLogRows: 7,
    },

    backup: {
      includeAllLocalStorage: true,
      includeSessionStorage: true,
      includeIndexedDB: false,
    },
  };

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
  const randomInt = (min, max) => Math.floor(Math.random() * (Math.max(min, max) - min + 1)) + min;
  const pollDelay = () => randomInt(CONFIG.poll.minMs, CONFIG.poll.maxMs);
  const actionDelay = () => randomInt(CONFIG.poll.actionMinMs, CONFIG.poll.actionMaxMs);
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

  function safeString(value, max = 240) {
    try {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
    } catch {
      return String(value).slice(0, max);
    }
  }

  function formatDuration(ms) {
    if (!Number.isFinite(ms)) return '--';
    const total = Math.max(0, Math.ceil(ms / 1000));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    return [hours, minutes, seconds].map((n) => String(n).padStart(2, '0')).join(':');
  }

  function formatTime(timestamp) {
    if (!Number.isFinite(timestamp) || timestamp <= 0) return '从未';
    try {
      return new Date(timestamp).toLocaleString();
    } catch {
      return String(timestamp);
    }
  }

  function hashText(text) {
    let hash = 2166136261;
    const value = String(text);
    for (let i = 0; i < value.length; i += 1) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16);
  }

  function getPath(root, path) {
    if (root == null || path == null) return undefined;
    const parts = Array.isArray(path) ? path : String(path).split('.');
    let current = root;
    for (const part of parts) {
      if (current == null) return undefined;
      current = current[part];
    }
    return current;
  }

  function firstConfiguredValue(root, paths) {
    for (const path of paths || []) {
      const value = getPath(root, path);
      if (value !== undefined && value !== null) return { found: true, value, path };
    }
    return { found: false, value: undefined, path: null };
  }

  function flattenPaths(value, prefix = '', depth = 0, out = []) {
    if (depth > 3 || out.length > 500 || value == null) return out;
    if (isObject(value) || Array.isArray(value)) {
      const entries = Array.isArray(value) ? value.slice(0, 30).entries() : Object.entries(value);
      for (const [key, child] of entries) {
        const path = prefix ? `${prefix}.${key}` : String(key);
        out.push(path);
        flattenPaths(child, path, depth + 1, out);
        if (out.length > 500) break;
      }
    }
    return out;
  }

  function parseMaybeJSON(raw) {
    if (typeof raw !== 'string') return { ok: false, value: undefined, error: 'not a string' };
    if (raw.length > CONFIG.storage.maxJsonBytes) {
      return { ok: false, value: undefined, error: `JSON exceeds ${CONFIG.storage.maxJsonBytes} bytes` };
    }
    let value = raw;
    for (let pass = 0; pass < 2; pass += 1) {
      try {
        const parsed = JSON.parse(value);
        if (typeof parsed === 'string' && /^[\[{]/.test(parsed.trim())) {
          value = parsed;
          continue;
        }
        return { ok: true, value: parsed, error: null };
      } catch (error) {
        return { ok: false, value: undefined, error: error instanceof Error ? error.message : String(error) };
      }
    }
    return { ok: true, value, error: null };
  }

  function readAllStorage(storage) {
    const map = {};
    try {
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key == null) continue;
        map[key] = storage.getItem(key);
      }
      return { ok: true, map, error: null };
    } catch (error) {
      return { ok: false, map, error: error instanceof Error ? error.message : String(error) };
    }
  }

  function isVisible(element) {
    try {
      if (!element || !element.isConnected) return false;
      if (element.closest('[hidden]')) return false;
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      if (Number(style.opacity) === 0 || style.pointerEvents === 'none') return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    } catch {
      return false;
    }
  }

  function isEnabled(element) {
    try {
      return Boolean(element) && !element.disabled && element.getAttribute('aria-disabled') !== 'true';
    } catch {
      return false;
    }
  }

  // Tray slots can be inherited-hidden for an entrance/chest animation while still
  // mounted and sized. A programmatic click is safe there; requiring isVisible()
  // would make the slot impossible to select during that short window.
  function isProgrammaticallyClickable(element) {
    try {
      if (!element?.isConnected || !isEnabled(element)) return false;
      if (element.closest('[hidden]')) return false;
      const style = getComputedStyle(element);
      if (style.display === 'none') return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    } catch {
      return false;
    }
  }

  function isPackInteractionBusy() {
    try {
      const pouch = document.querySelector('#pouch');
      const stage = pouch?.closest('.stage');
      return Boolean(
        document.body?.classList.contains('chest-collecting')
        || stage?.classList.contains('swapping')
        || pouch?.getAttribute('aria-busy') === 'true'
      );
    } catch {
      return false;
    }
  }

  function queryVisible(selector, requireEnabled = false) {
    try {
      const nodes = document.querySelectorAll(selector);
      for (const node of nodes) {
        if (isVisible(node) && (!requireEnabled || isEnabled(node))) return node;
      }
    } catch (error) {
      log('warn', `选择器失败: ${selector}`, error);
    }
    return null;
  }

  function firstVisibleFromList(selectors, requireEnabled = false) {
    for (const selector of selectors || []) {
      const found = queryVisible(selector, requireEnabled);
      if (found) return { element: found, selector };
    }
    return { element: null, selector: null };
  }

  function anyVisibleFromList(selectors) {
    return Boolean(firstVisibleFromList(selectors, false).element);
  }

  function clickElement(element) {
    if (!element) throw new Error('clickElement: element is missing');
    if (!isEnabled(element)) throw new Error('clickElement: element is disabled');
    element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    element.click();
    return true;
  }

  function safeParseInt(text) {
    const match = String(text ?? '').replace(/,/g, '').match(/-?\d+/);
    return match ? Number(match[0]) : null;
  }

  function parseClock(text) {
    const match = String(text ?? '').match(/(\d{1,3}):(\d{2}):(\d{2})/);
    if (!match) return null;
    return (Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])) * 1000;
  }

  function getBodyTextSample() {
    try {
      return String(document.body?.innerText || '').slice(0, 4000);
    } catch {
      return '';
    }
  }

  function getBodyTextSampleCached() {
    const now = Date.now();
    if (now - bodyTextCache.at < 15000) return bodyTextCache.text;
    bodyTextCache = { at: now, text: getBodyTextSample() };
    return bodyTextCache.text;
  }

  function matchesAny(text, patterns) {
    const value = String(text ?? '');
    return (patterns || []).some((pattern) => {
      try {
        return pattern instanceof RegExp ? pattern.test(value) : value.includes(String(pattern));
      } catch {
        return false;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Runtime, logging, and the small floating panel
  // ---------------------------------------------------------------------------
  const runtime = {
    started: false,
    paused: !CONFIG.autoStart,
    pauseReason: '',
    dryRun: CONFIG.dryRun,
    tickBusy: false,
    tickAgain: false,
    timer: 0,
    failures: 0,
    healthyTicks: 0,
    nextAllowedAt: 0,
    actionTimes: [],
    lastState: null,
    lastAction: '尚未执行动作',
    lastError: '',
    lastLog: null,
    logs: [],
    warnTimes: new Map(),
    dryRunSignature: '',
    dryRunLoggedAt: 0,
    tabId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
    leaseHeld: false,
    ledger: null,
    initialized: false,
  };

  const panel = {
    host: null,
    shadow: null,
    fields: {},
    lastRenderAt: 0,
    collapsed: CONFIG.panel.startCollapsed,
  };

  function makeLogEntry(level, message, details) {
    let detailText = '';
    if (details instanceof Error) detailText = details.message;
    else if (details !== undefined) {
      try {
        detailText = typeof details === 'string' ? details : safeString(JSON.stringify(details), 300);
      } catch {
        detailText = safeString(details, 300);
      }
    }
    const finalMessage = detailText ? `${message} | ${detailText}` : message;
    const entry = { at: Date.now(), level, message: finalMessage };
    runtime.logs.push(entry);
    if (runtime.logs.length > 120) runtime.logs.splice(0, runtime.logs.length - 120);
    runtime.lastLog = entry;
    if (level === 'error') runtime.lastError = finalMessage;
    try {
      const method = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log';
      console[method](SCRIPT_NAME, message, details ?? '');
    } catch {
      // Console can be unavailable in unusual browser environments.
    }
    renderPanelLogs();
    return entry;
  }

  function log(level, message, details) {
    return makeLogEntry(level, message, details);
  }

  function warnOnce(key, message, details, cooldownMs = 60000) {
    const now = Date.now();
    const previous = runtime.warnTimes.get(key) || 0;
    if (now - previous < cooldownMs) return;
    runtime.warnTimes.set(key, now);
    log('warn', message, details);
  }

  function installPanel() {
    if (!CONFIG.panel.enabled || panel.host) return;
    try {
      const host = document.createElement('div');
      host.id = '__tm_100bcards_autopilot_host__';
      host.style.position = 'fixed';
      host.style.right = '10px';
      host.style.bottom = '10px';
      host.style.zIndex = '2147483647';
      host.style.maxWidth = 'calc(100vw - 20px)';
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = `
        <style>
          :host { all: initial; }
          * { box-sizing: border-box; }
          .panel {
            width: min(330px, calc(100vw - 20px));
            border: 1px solid #7d8797;
            border-radius: 8px;
            overflow: hidden;
            color: #edf1f5;
            background: #171a1f;
            box-shadow: 0 14px 34px #000a;
            font: 12px/1.42 ui-monospace, SFMono-Regular, Consolas, monospace;
          }
          .head {
            display: flex; align-items: center; gap: 7px; min-height: 34px; padding: 6px 7px 6px 9px;
            background: #242a33; border-bottom: 1px solid #47515f;
          }
          .dot { width: 8px; height: 8px; border-radius: 50%; background: #8f9bab; flex: none; }
          .dot.live { background: #55d187; box-shadow: 0 0 7px #55d18788; }
          .dot.warn { background: #f0b84e; }
          .dot.err { background: #ff6d64; }
          .title { font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1; }
          button {
            border: 1px solid #5a6676; border-radius: 5px; background: #2d3541; color: #f1f5f9;
            padding: 3px 6px; font: inherit; cursor: pointer; white-space: nowrap;
          }
          button:hover { background: #394352; }
          button.mode { color: #ffd37a; border-color: #8f7435; }
          button.mode.live { color: #90e8b5; border-color: #3b7655; }
          .body { padding: 7px 9px 8px; }
          .panel.collapsed .body { display: none; }
          .row { display: grid; grid-template-columns: 78px minmax(0, 1fr); gap: 6px; padding: 2px 0; }
          .label { color: #9ba6b4; }
          .value { color: #f2f5f8; overflow-wrap: anywhere; }
          .value.good { color: #81dca9; }
          .value.warn { color: #ffd37a; }
          .value.err { color: #ff918a; }
          .sub { color: #aab4c0; }
          .logs { margin-top: 6px; border-top: 1px solid #3d4652; padding-top: 5px; }
          .log-line { color: #b9c2cd; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding: 1px 0; }
          .log-line.warn { color: #f2c66d; } .log-line.error { color: #ff918a; }
          .controls { display: flex; gap: 5px; margin-top: 7px; }
          .controls button { flex: 1; }
          .hint { margin: 5px 0 0; color: #85909d; font-size: 10.5px; }
          @media (max-width: 430px) { .panel { width: min(310px, calc(100vw - 16px)); } .row { grid-template-columns: 70px minmax(0, 1fr); } }
        </style>
        <section class="panel${panel.collapsed ? ' collapsed' : ''}" id="panel">
          <header class="head">
            <i class="dot" id="dot"></i>
            <strong class="title">100bcards AutoPilot</strong>
            <button type="button" id="mode" class="mode" title="切换 dry-run / live">DRY</button>
            <button type="button" id="pause" title="暂停或继续自动循环">暂停</button>
            <button type="button" id="collapse" title="收起或展开面板">−</button>
          </header>
          <div class="body">
            <div class="row"><span class="label">当前状态</span><b class="value" id="state">启动中</b></div>
            <div class="row"><span class="label">下一步</span><span class="value sub" id="nextAction">探测中</span></div>
            <div class="row"><span class="label">上次领取</span><span class="value" id="lastClaim">--</span></div>
            <div class="row"><span class="label">下次可领</span><span class="value" id="countdown">--</span></div>
            <div class="row"><span class="label">待拆包</span><span class="value" id="packs">--</span></div>
            <div class="row"><span class="label">等级/经验</span><span class="value" id="level">--</span></div>
            <div class="row"><span class="label">升级奖励</span><span class="value" id="rewards">--</span></div>
            <div class="row"><span class="label">最近动作</span><span class="value" id="action">尚未执行</span></div>
            <div class="row"><span class="label">异常</span><span class="value" id="error">无</span></div>
            <div class="logs" id="logs"></div>
            <div class="controls">
              <button type="button" id="export" title="导出 localStorage/sessionStorage JSON">导出备份</button>
              <button type="button" id="import" title="从 JSON 备份恢复并刷新页面">导入备份</button>
              <input type="file" id="file" accept="application/json,.json" hidden>
            </div>
            <p class="hint" id="hint">Storage: 探测中</p>
          </div>
        </section>`;
      document.documentElement.appendChild(host);
      panel.host = host;
      panel.shadow = shadow;
      panel.fields = {
        panel: shadow.getElementById('panel'),
        dot: shadow.getElementById('dot'),
        mode: shadow.getElementById('mode'),
        pause: shadow.getElementById('pause'),
        collapse: shadow.getElementById('collapse'),
        state: shadow.getElementById('state'),
        nextAction: shadow.getElementById('nextAction'),
        lastClaim: shadow.getElementById('lastClaim'),
        countdown: shadow.getElementById('countdown'),
        packs: shadow.getElementById('packs'),
        level: shadow.getElementById('level'),
        rewards: shadow.getElementById('rewards'),
        action: shadow.getElementById('action'),
        error: shadow.getElementById('error'),
        logs: shadow.getElementById('logs'),
        exportButton: shadow.getElementById('export'),
        importButton: shadow.getElementById('import'),
        file: shadow.getElementById('file'),
        hint: shadow.getElementById('hint'),
      };

      shadow.addEventListener('click', (event) => {
        const button = event.target.closest('button');
        if (!button) return;
        event.preventDefault();
        event.stopPropagation();
        if (button.id === 'pause') togglePause();
        else if (button.id === 'collapse') togglePanelCollapsed();
        else if (button.id === 'mode') requestModeToggle();
        else if (button.id === 'export') void exportBackup();
        else if (button.id === 'import') panel.fields.file.click();
      });
      panel.fields.file.addEventListener('change', (event) => {
        const file = event.target.files?.[0];
        if (file) void importBackup(file);
        event.target.value = '';
      });
      setInterval(renderCountdownOnly, 1000);
      renderPanel();
    } catch (error) {
      console.warn(SCRIPT_NAME, 'Panel initialization failed', error);
    }
  }

  function togglePanelCollapsed() {
    panel.collapsed = !panel.collapsed;
    try {
      panel.fields.panel.classList.toggle('collapsed', panel.collapsed);
      panel.fields.collapse.textContent = panel.collapsed ? '+' : '−';
    } catch (error) {
      log('warn', '面板折叠失败', error);
    }
  }

  function requestModeToggle() {
    if (runtime.dryRun) {
      const accepted = window.confirm('切换到 LIVE 模式后会执行真实点击。请确认已核对存储 key、选择器和状态判断。继续？');
      if (!accepted) return;
      runtime.dryRun = false;
      log('warn', '已切换到 LIVE 模式');
    } else {
      runtime.dryRun = true;
      log('info', '已切换回 DRY-RUN 模式');
    }
    renderPanel();
    requestTick(100);
  }

  function togglePause() {
    if (runtime.paused) {
      runtime.paused = false;
      runtime.pauseReason = '';
      runtime.failures = 0;
      runtime.nextAllowedAt = 0;
      log('info', '自动循环已继续');
      requestTick(100);
    } else {
      runtime.paused = true;
      runtime.pauseReason = '用户手动暂停';
      releaseLease();
      log('info', '自动循环已暂停');
    }
    renderPanel();
  }

  function setPaused(reason, byFailure = false) {
    runtime.paused = true;
    runtime.pauseReason = reason;
    runtime.lastError = reason;
    releaseLease();
    log('error', byFailure ? '连续失败，自动循环已暂停' : '自动循环已暂停', reason);
    renderPanel();
    if (CONFIG.safety.alertOnPause) {
      try {
        window.alert(`${SCRIPT_NAME} ${reason}`);
      } catch {
        // Ignore alert restrictions.
      }
    }
  }

  function renderPanelLogs() {
    if (!panel.fields.logs) return;
    try {
      const entries = runtime.logs.slice(-CONFIG.panel.maxLogRows);
      panel.fields.logs.replaceChildren();
      for (const entry of entries) {
        const line = document.createElement('div');
        line.className = `log-line ${entry.level}`;
        line.textContent = `${new Date(entry.at).toLocaleTimeString()} ${entry.message}`;
        panel.fields.logs.appendChild(line);
      }
    } catch {
      // Panel rendering must never break the loop.
    }
  }

  function stateLabel(state) {
    if (runtime.paused) return runtime.pauseReason ? `已暂停：${runtime.pauseReason}` : '已暂停';
    if (!state) return '启动中';
    const map = {
      'open-pack': '待拆包',
      'select-pack': '切换到安全卡包',
      'dismiss-skipped-pack': '跳过输入文字卡包',
      'claim-level-reward': '可升级领奖励',
      'claim-pack': '可领卡包',
      'advance-result': '结果页处理中',
      'dismiss-level-dialog': '升级弹窗处理中',
      'dismiss-dialog': '弹窗处理中',
      cooldown: '冷却中',
      wait: '等待状态变化',
      manual: '需要人工输入',
      auth: '登录态/验证异常',
      error: '异常',
      standby: '另一标签页运行中',
    };
    return map[state.action?.type] || map[state.mode] || '等待';
  }

  function describeAction(action) {
    if (!action) return '--';
    const map = {
      'open-pack': `打开卡包（${action.detail || '当前卡包'}）`,
      'select-pack': `切换到安全卡包（${action.detail || '待选择'}）`,
      'dismiss-skipped-pack': `关闭输入提示并跳过 ${action.detail || '输入文字卡包'}`,
      'claim-level-reward': '领取升级奖励/打开等级宝箱',
      'claim-pack': `领取卡包（${action.detail || '可用来源'}）`,
      'advance-result': '点击继续，处理结果卡牌',
      'dismiss-level-dialog': '关闭升级提示',
      'dismiss-dialog': '关闭非输入型弹窗',
      cooldown: '按时间戳等待冷却结束',
      wait: '轮询等待',
    };
    return map[action.type] || action.type || '--';
  }

  function renderCountdownOnly() {
    if (!panel.fields.countdown || !runtime.lastState) return;
    const now = Date.now();
    const nextAt = runtime.lastState.claim?.nextClaimAt;
    const value = Number.isFinite(nextAt) ? (nextAt > now ? `还有 ${formatDuration(nextAt - now)}` : '现在可领取') : '待确认';
    panel.fields.countdown.textContent = value;
    panel.fields.countdown.className = `value ${nextAt && nextAt <= now ? 'good' : ''}`;
  }

  function renderPanel() {
    if (!panel.fields.state) return;
    try {
      const state = runtime.lastState;
      const mode = runtime.dryRun ? 'DRY' : 'LIVE';
      panel.fields.mode.textContent = mode;
      panel.fields.mode.classList.toggle('live', !runtime.dryRun);
      panel.fields.pause.textContent = runtime.paused ? '继续' : '暂停';

      let dotClass = 'dot';
      if (runtime.lastError) dotClass += ' err';
      else if (runtime.paused || runtime.dryRun) dotClass += ' warn';
      else dotClass += ' live';
      panel.fields.dot.className = dotClass;

      panel.fields.state.textContent = stateLabel(state);
      let stateClass = 'value';
      if (state?.action?.type === 'claim-pack' || state?.action?.type === 'claim-level-reward') stateClass += ' good';
      if (runtime.paused || runtime.lastError) stateClass += ' err';
      panel.fields.state.className = stateClass;

      panel.fields.nextAction.textContent = state?.action ? describeAction(state.action) : '探测中';
      panel.fields.lastClaim.textContent = state ? formatTime(state.claim?.lastClaimAt) : '--';
      renderCountdownOnly();
      if (state) {
        const openable = state.packs.openable ?? state.packs.total;
        const skipped = state.packs.skipped || 0;
        const parts = [`${openable} 可拆`];
        if (state.packs.openableSummary && state.packs.openableSummary !== '无') parts.push(state.packs.openableSummary);
        if (skipped > 0) parts.push(`${skipped} 忽略（${state.packs.skippedSummary || '输入文字包'}）`);
        panel.fields.packs.textContent = parts.join(' · ');
      } else {
        panel.fields.packs.textContent = '--';
      }
      panel.fields.level.textContent = state ? `Lv ${state.level.value ?? '?'} · ${state.exp.value ?? '?'}/${state.exp.max ?? '?'}` : '--';
      panel.fields.rewards.textContent = state ? `${state.rewards.total} 个${state.rewards.note ? ` · ${state.rewards.note}` : ''}` : '--';
      panel.fields.action.textContent = runtime.lastAction;
      panel.fields.error.textContent = runtime.lastError || (state?.warnings?.length ? state.warnings[0] : '无');
      panel.fields.error.className = `value ${runtime.lastError ? 'err' : state?.warnings?.length ? 'warn' : ''}`;
      panel.fields.hint.textContent = state?.storage
        ? `Storage: ${state.storage.type}/${state.storage.key || '未发现'}${state.storage.autoDetected ? '（自动探测）' : ''}`
        : 'Storage: 探测中';
      runtime.lastRenderAt = Date.now();
    } catch (error) {
      console.warn(SCRIPT_NAME, 'Panel render failed', error);
    }
  }

  // ---------------------------------------------------------------------------
  // Ledger, lease, and backup
  // ---------------------------------------------------------------------------
  function loadLedger() {
    try {
      const raw = localStorage.getItem(SCRIPT_STATE_KEY);
      if (!raw) return { version: 1, processed: [], lastSuccess: null };
      const parsed = JSON.parse(raw);
      return {
        version: 1,
        processed: Array.isArray(parsed?.processed) ? parsed.processed.slice(-80) : [],
        lastSuccess: parsed?.lastSuccess || null,
      };
    } catch (error) {
      log('warn', '自动脚本自身状态解析失败，已使用空记录', error);
      return { version: 1, processed: [], lastSuccess: null };
    }
  }

  function saveLedger() {
    try {
      localStorage.setItem(SCRIPT_STATE_KEY, JSON.stringify(runtime.ledger));
    } catch (error) {
      warnOnce('ledger-write', '自动脚本自身状态写入失败（不影响游戏读取）', error);
    }
  }

  function wasRecentlyProcessed(fingerprint, type, windowMs = 30000) {
    try {
      const now = Date.now();
      return (runtime.ledger?.processed || []).some((item) => (
        item.type === type && item.fingerprint === fingerprint && now - item.at < windowMs
      ));
    } catch {
      return false;
    }
  }

  function recordSuccess(type, fingerprint, detail) {
    try {
      const entry = { type, fingerprint, detail: safeString(detail, 160), at: Date.now() };
      runtime.ledger.processed.push(entry);
      if (runtime.ledger.processed.length > 80) runtime.ledger.processed.splice(0, runtime.ledger.processed.length - 80);
      runtime.ledger.lastSuccess = entry;
      saveLedger();
    } catch (error) {
      warnOnce('ledger-record', '动作记录写入失败', error);
    }
  }

  function readLease() {
    try {
      const raw = localStorage.getItem(SCRIPT_LEASE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function acquireLease() {
    if (!CONFIG.safety.singleTabLease) return true;
    const now = Date.now();
    const current = readLease();
    if (current && current.owner !== runtime.tabId && Number(current.expiresAt) > now) {
      runtime.leaseHeld = false;
      return false;
    }
    try {
      localStorage.setItem(SCRIPT_LEASE_KEY, JSON.stringify({
        owner: runtime.tabId,
        expiresAt: now + CONFIG.safety.leaseTtlMs,
        at: now,
      }));
      runtime.leaseHeld = true;
      return true;
    } catch (error) {
      warnOnce('lease-write', '单标签页锁写入失败，继续运行', error);
      runtime.leaseHeld = false;
      return true;
    }
  }

  function releaseLease() {
    if (!runtime.leaseHeld) return;
    try {
      const current = readLease();
      if (!current || current.owner === runtime.tabId) localStorage.removeItem(SCRIPT_LEASE_KEY);
    } catch {
      // Ignore lease release failures.
    }
    runtime.leaseHeld = false;
  }

  function collectBackupStorage() {
    const local = readAllStorage(localStorage);
    const session = readAllStorage(sessionStorage);
    const withoutInternalKeys = (map) => Object.fromEntries(Object.entries(map).filter(([key]) => (
      key !== SCRIPT_STATE_KEY && key !== SCRIPT_LEASE_KEY
    )));
    const safeLocal = withoutInternalKeys(local.map);
    const safeSession = withoutInternalKeys(session.map);
    const localSelected = CONFIG.backup.includeAllLocalStorage
      ? safeLocal
      : Object.fromEntries(Object.entries(safeLocal).filter(([key]) => (
        CONFIG.storage.localStorageKeys.includes(key)
      )));
    const sessionSelected = CONFIG.backup.includeSessionStorage ? safeSession : {};
    return { local: localSelected, session: sessionSelected, errors: [local.error, session.error].filter(Boolean) };
  }

  async function exportBackup() {
    try {
      log('info', '正在生成存储备份');
      const collected = collectBackupStorage();
      const backup = {
        format: BACKUP_FORMAT,
        version: 1,
        exportedAt: new Date().toISOString(),
        origin: location.origin,
        url: location.href,
        scriptVersion: SCRIPT_VERSION,
        localStorage: collected.local,
        sessionStorage: collected.session,
      };
      if (CONFIG.backup.includeIndexedDB) {
        try {
          backup.indexedDB = await readIndexedDB({ force: true, forBackup: true });
        } catch (error) {
          backup.indexedDB = { error: error instanceof Error ? error.message : String(error) };
        }
      }
      if (collected.errors.length) backup.readErrors = collected.errors;
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
      anchor.href = url;
      anchor.download = `100bcards-backup-${stamp}.json`;
      anchor.style.display = 'none';
      document.documentElement.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      log('info', '备份已导出', `${Object.keys(collected.local).length} 个 localStorage 项`);
    } catch (error) {
      log('error', '备份导出失败', error);
    }
  }

  async function importBackup(file) {
    try {
      if (!file || file.size > 25 * 1024 * 1024) throw new Error('备份文件不存在或超过 25 MB');
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!isObject(parsed)) throw new Error('备份根节点不是对象');
      const backup = parsed.format === BACKUP_FORMAT && isObject(parsed.localStorage)
        ? parsed
        : (isObject(parsed.localStorage) && isObject(parsed.sessionStorage) ? parsed : { localStorage: parsed.localStorage || parsed, sessionStorage: {} });
      const localData = backup.localStorage;
      if (!isObject(localData) || !Object.keys(localData).length) throw new Error('没有可恢复的 localStorage 数据');
      const accepted = window.confirm(
        '导入会覆盖同名 localStorage/sessionStorage 键，然后刷新页面。\n' +
        '建议先导出当前状态。是否继续？'
      );
      if (!accepted) return;
      let restored = 0;
      for (const [key, value] of Object.entries(localData)) {
        if (typeof value !== 'string') continue;
        if (key === SCRIPT_STATE_KEY || key === SCRIPT_LEASE_KEY) continue;
        localStorage.setItem(key, value);
        restored += 1;
      }
      if (isObject(backup.sessionStorage)) {
        for (const [key, value] of Object.entries(backup.sessionStorage)) {
          if (typeof value !== 'string') continue;
          if (key === SCRIPT_STATE_KEY || key === SCRIPT_LEASE_KEY) continue;
          sessionStorage.setItem(key, value);
          restored += 1;
        }
      }
      if (backup.indexedDB) log('warn', '备份含 IndexedDB 数据；当前版本只恢复 localStorage/sessionStorage');
      log('info', '备份导入完成，页面即将刷新', `${restored} 项`);
      runtime.paused = true;
      releaseLease();
      setTimeout(() => location.reload(), 700);
    } catch (error) {
      log('error', '备份导入失败', error);
    }
  }

  // ---------------------------------------------------------------------------
  // Storage probing: LocalStorage, SessionStorage, then read-only IndexedDB
  // ---------------------------------------------------------------------------
  let idbCache = { at: 0, data: null, error: null };
  let bodyTextCache = { at: 0, text: '' };

  function scoreRoot(root, keyName = '') {
    let score = 0;
    try {
      if (!root || typeof root !== 'object') return -100;
      const flat = flattenPaths(root);
      const has = (pattern) => flat.some((path) => pattern.test(path));
      if (has(/(^|\.)packs?$/i)) score += 18;
      if (has(/(^|\.)currentPack$/i)) score += 12;
      if (has(/(^|\.)chests?$/i)) score += 8;
      if (has(/(^|\.)level(\.|$)/i)) score += 8;
      if (has(/(^|\.)market(\.|$)/i)) score += 10;
      if (has(/(^|\.)pending$/i)) score += 7;
      if (has(/(lastClaimAt|baseAt|nextClaimAt)/i)) score += 7;
      if (/human|archive|card|pack|game|save|player|progress/i.test(keyName)) score += 6;
      if (Object.keys(root).length >= 3) score += 2;
    } catch {
      return -100;
    }
    return score;
  }

  function candidateFromRaw(raw, source, key, storageType) {
    const parsed = parseMaybeJSON(raw);
    if (!parsed.ok) {
      return { ok: false, source, key, storageType, error: parsed.error, score: -100 };
    }
    return {
      ok: true,
      source,
      key,
      storageType,
      root: parsed.value,
      score: scoreRoot(parsed.value, key),
      error: null,
    };
  }

  function collectStorageCandidates() {
    const candidates = [];
    const parseErrors = [];
    const sources = [
      { storage: localStorage, type: 'localStorage', explicit: CONFIG.storage.localStorageKeys },
      { storage: sessionStorage, type: 'sessionStorage', explicit: CONFIG.storage.sessionStorageKeys },
    ];
    for (const item of sources) {
      const all = readAllStorage(item.storage);
      if (!all.ok) {
        parseErrors.push({ storageType: item.type, key: '*', error: all.error });
        continue;
      }
      const explicitKeys = new Set(item.explicit || []);
      for (const key of explicitKeys) {
        const raw = all.map[key];
        if (raw === undefined) continue;
        const candidate = candidateFromRaw(raw, 'configured-key', key, item.type);
        candidate.explicit = true;
        candidates.push(candidate);
        if (!candidate.ok) parseErrors.push({ storageType: item.type, key, error: candidate.error });
      }
      if (!CONFIG.storage.autoDiscover) continue;
      for (const [key, raw] of Object.entries(all.map)) {
        if (explicitKeys.has(key) || key === SCRIPT_STATE_KEY || key === SCRIPT_LEASE_KEY) continue;
        if (!/^\s*[\[{]/.test(String(raw || ''))) continue;
        const candidate = candidateFromRaw(raw, 'auto-discovery', key, item.type);
        if (!candidate.ok) continue;
        if (candidate.score >= CONFIG.storage.autoDiscoverMinScore) candidates.push(candidate);
      }
    }
    return { candidates, parseErrors };
  }

  function simplifyIDBValue(value, depth = 0) {
    if (depth > 5) return '[max-depth]';
    if (value == null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
    if (value instanceof Date) return value.toISOString();
    if (value instanceof ArrayBuffer) return `[ArrayBuffer ${value.byteLength}]`;
    if (ArrayBuffer.isView(value)) return `[TypedArray ${value.byteLength}]`;
    if (typeof Blob !== 'undefined' && value instanceof Blob) return `[Blob ${value.size}]`;
    if (Array.isArray(value)) return value.slice(0, 200).map((item) => simplifyIDBValue(item, depth + 1));
    if (isObject(value)) {
      const out = {};
      for (const [key, child] of Object.entries(value).slice(0, 300)) out[key] = simplifyIDBValue(child, depth + 1);
      return out;
    }
    return String(value);
  }

  function openExistingDatabase(name) {
    return new Promise((resolve, reject) => {
      let request;
      try {
        request = indexedDB.open(name);
      } catch (error) {
        reject(error);
        return;
      }
      request.onerror = () => reject(request.error || new Error(`IndexedDB open failed: ${name}`));
      request.onblocked = () => reject(new Error(`IndexedDB open blocked: ${name}`));
      request.onsuccess = () => resolve(request.result);
    });
  }

  function readIDBStore(db, storeName, maxRecords) {
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const records = [];
        const request = store.openCursor();
        request.onerror = () => reject(request.error || new Error(`Cursor failed: ${storeName}`));
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor || records.length >= maxRecords) {
            resolve(records);
            return;
          }
          try {
            records.push({ key: cursor.key, value: simplifyIDBValue(cursor.value) });
          } catch (error) {
            records.push({ key: cursor.key, value: `[unserializable: ${error instanceof Error ? error.message : String(error)}]` });
          }
          cursor.continue();
        };
      } catch (error) {
        reject(error);
      }
    });
  }

  async function readIndexedDB({ force = false, forBackup = false } = {}) {
    const cfg = CONFIG.storage.indexedDB;
    if (!cfg.enabled && !forBackup) return null;
    const now = Date.now();
    if (!force && idbCache.data && now - idbCache.at < CONFIG.poll.idbProbeIntervalMs) return idbCache.data;
    if (typeof indexedDB === 'undefined') {
      idbCache = { at: now, data: null, error: new Error('IndexedDB unavailable') };
      return null;
    }
    try {
      let names = Array.isArray(cfg.databaseNames) ? cfg.databaseNames.slice() : [];
      if ((!names.length || cfg.autoDiscover) && typeof indexedDB.databases === 'function') {
        const dbs = await indexedDB.databases();
        names = [...new Set([...names, ...dbs.map((item) => item.name).filter(Boolean)])];
      }
      names = names.slice(0, cfg.maxDatabaseCount);
      const data = {};
      const candidates = [];
      for (const name of names) {
        const db = await openExistingDatabase(name);
        try {
          let storeNames = Array.from(db.objectStoreNames || []);
          if (Array.isArray(cfg.storeNames) && cfg.storeNames.length) {
            storeNames = storeNames.filter((storeName) => cfg.storeNames.includes(storeName));
          }
          storeNames = storeNames.slice(0, cfg.maxStoresPerDatabase);
          data[name] = {};
          for (const storeName of storeNames) {
            const records = await readIDBStore(db, storeName, cfg.maxRecordsPerStore);
            data[name][storeName] = records;
            if (records.every((record) => isObject(record) && 'key' in record && 'value' in record)) {
              const merged = Object.fromEntries(records.map((record) => [String(record.key), record.value]));
              candidates.push({
                ok: true,
                source: 'indexedDB-merged',
                key: `${name}/${storeName}`,
                storageType: 'indexedDB',
                root: merged,
                score: scoreRoot(merged, name),
                error: null,
              });
            }
            for (const record of records.slice(0, 20)) {
              const root = isObject(record?.value) ? record.value : record;
              candidates.push({
                ok: true,
                source: 'indexedDB-record',
                key: `${name}/${storeName}/${safeString(record?.key, 60)}`,
                storageType: 'indexedDB',
                root,
                score: scoreRoot(root, name),
                error: null,
              });
            }
          }
        } finally {
          try { db.close(); } catch { /* ignore */ }
        }
      }
      const result = { data, candidates, at: now };
      idbCache = { at: now, data: result, error: null };
      return result;
    } catch (error) {
      idbCache = { at: now, data: null, error };
      warnOnce('idb-read', 'IndexedDB 读取失败，继续使用 DOM 兜底', error);
      return null;
    }
  }

  async function readStorageSnapshot() {
    const { candidates, parseErrors } = collectStorageCandidates();
    let allCandidates = candidates.slice();
    let idb = null;
    const bestLocal = allCandidates.filter((item) => item.ok).sort((a, b) => b.score - a.score)[0];
    if ((!bestLocal || bestLocal.score < CONFIG.storage.autoDiscoverMinScore) && CONFIG.storage.indexedDB.enabled) {
      idb = await readIndexedDB();
      if (idb?.candidates?.length) allCandidates = allCandidates.concat(idb.candidates);
    }
    const best = allCandidates.filter((item) => item.ok).sort((a, b) => {
      const aWeighted = a.score + (a.explicit && a.score >= CONFIG.storage.autoDiscoverMinScore ? 100 : 0);
      const bWeighted = b.score + (b.explicit && b.score >= CONFIG.storage.autoDiscoverMinScore ? 100 : 0);
      return bWeighted - aWeighted;
    })[0] || null;
    return { best, candidates: allCandidates, parseErrors, idb, idbError: idbCache.error };
  }

  // ---------------------------------------------------------------------------
  // Normalize storage + DOM into one state object
  // ---------------------------------------------------------------------------
  function packKindOf(key) {
    return String(key || '').split(':')[0].trim().toLowerCase();
  }

  function isSkippedPackKey(key) {
    const kind = packKindOf(key);
    return Boolean(kind) && (CONFIG.packs.skipTextInputKinds || []).includes(kind);
  }

  function summarizePacks(map) {
    return Object.entries(map)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([key, count]) => `${key}×${count}`)
      .join(' ') || '无';
  }

  function prioritizedOpenableKeys(map) {
    const keys = Object.keys(map).filter((key) => !isSkippedPackKey(key) && map[key] > 0);
    return keys.includes('base:1')
      ? ['base:1', ...keys.filter((key) => key !== 'base:1')]
      : keys;
  }

  function normalizePacks(raw) {
    const map = {};
    if (isObject(raw)) {
      for (const [key, value] of Object.entries(raw)) {
        const count = Number(value);
        if (Number.isFinite(count) && count > 0) map[key] = Math.floor(count);
      }
    } else if (Array.isArray(raw)) {
      for (const key of raw) {
        if (typeof key === 'string') map[key] = (map[key] || 0) + 1;
      }
    } else if (Number.isFinite(Number(raw)) && Number(raw) > 0) {
      map.__count__ = Math.floor(Number(raw));
    }
    const openableMap = {};
    const skippedMap = {};
    for (const [key, count] of Object.entries(map)) {
      if (isSkippedPackKey(key)) skippedMap[key] = count;
      else openableMap[key] = count;
    }
    const sumMap = (value) => Object.values(value).reduce((sum, count) => sum + count, 0);
    const openableKeys = prioritizedOpenableKeys(openableMap);
    return {
      map,
      total: sumMap(map),
      summary: summarizePacks(map),
      openableMap,
      openableTotal: sumMap(openableMap),
      openableSummary: summarizePacks(openableMap),
      openableKeys,
      skippedMap,
      skippedTotal: sumMap(skippedMap),
      skippedSummary: summarizePacks(skippedMap),
    };
  }

  function readDomMetrics(now) {
    const metrics = {
      packsCurrent: null,
      packsTray: null,
      packsTotal: null,
      chests: null,
      level: null,
      exp: null,
      nextClaimAt: null,
      marketBadge: null,
      claimButtons: 0,
      resultVisible: false,
      homeVisible: false,
      marketVisible: false,
      levelDialogVisible: false,
      blockingDialogVisible: false,
      manualInputVisible: false,
      levelRewardAvailable: false,
      loginVisible: false,
      captchaVisible: false,
      message: '',
    };
    try {
      const current = firstVisibleFromList(CONFIG.selectors.domPacksCurrent).element;
      const currentText = current?.textContent?.trim() || '';
      metrics.packsCurrent = /^[×x]\s*\d+/i.test(currentText) || /^\d+$/.test(currentText) ? safeParseInt(currentText) : null;

      let trayTotal = 0;
      let trayFound = false;
      for (const selector of CONFIG.selectors.domPacksTray) {
        try {
          for (const node of document.querySelectorAll(selector)) {
            if (!isVisible(node)) continue;
            const count = safeParseInt(node.textContent);
            if (count != null) {
              trayTotal += count;
              trayFound = true;
            }
          }
        } catch { /* ignore selector errors */ }
      }
      metrics.packsTray = trayFound ? trayTotal : null;
      if (metrics.packsCurrent != null || metrics.packsTray != null) {
        metrics.packsTotal = (metrics.packsCurrent || 0) + (metrics.packsTray || 0);
      }

      const chest = firstVisibleFromList(CONFIG.selectors.domChests).element;
      metrics.chests = chest ? safeParseInt(chest.textContent) : null;

      const levelElement = firstVisibleFromList(CONFIG.selectors.domLevel).element;
      metrics.level = levelElement ? safeParseInt(levelElement.textContent) : null;

      let expCount = 0;
      for (const selector of CONFIG.selectors.domExp) {
        try {
          expCount = Math.max(expCount, [...document.querySelectorAll(selector)].filter(isVisible).length);
        } catch { /* ignore */ }
      }
      metrics.exp = expCount || null;

      const timer = firstVisibleFromList(CONFIG.selectors.domClaimTimer).element;
      const timerMs = timer ? parseClock(timer.textContent) : null;
      if (timerMs != null) metrics.nextClaimAt = now + timerMs;

      const badge = firstVisibleFromList(CONFIG.selectors.domMarketBadge).element;
      metrics.marketBadge = badge ? safeParseInt(badge.textContent) : null;

      const claimSelectors = [
        ...CONFIG.selectors.claimBase,
        ...CONFIG.selectors.claimFree,
        ...CONFIG.selectors.claimOffer,
        ...CONFIG.selectors.claimAnyExtra,
      ];
      const uniq = [...new Set(claimSelectors)];
      for (const selector of uniq) {
        try {
          for (const node of document.querySelectorAll(selector)) {
            if (isVisible(node) && isEnabled(node)) metrics.claimButtons += 1;
          }
        } catch { /* ignore */ }
      }

      metrics.resultVisible = anyVisibleFromList(CONFIG.selectors.resultView);
      metrics.homeVisible = anyVisibleFromList(CONFIG.selectors.homeView);
      metrics.marketVisible = anyVisibleFromList(CONFIG.selectors.marketView);
      metrics.levelDialogVisible = Boolean(queryVisible('#levelDialog:not([hidden])'));
      metrics.blockingDialogVisible = anyVisibleFromList(CONFIG.selectors.blockingDialog);
      metrics.manualInputVisible = anyVisibleFromList(CONFIG.selectors.manualInput);
      metrics.levelRewardAvailable = Boolean(firstVisibleFromList(CONFIG.selectors.levelReward, true).element);
      metrics.loginVisible = anyVisibleFromList(CONFIG.selectors.login);
      metrics.captchaVisible = anyVisibleFromList(CONFIG.selectors.captcha);

      const messages = [];
      for (const selector of CONFIG.selectors.message) {
        try {
          for (const node of document.querySelectorAll(selector)) {
            if (isVisible(node)) messages.push(String(node.textContent || '').trim());
          }
        } catch { /* ignore */ }
      }
      metrics.message = messages.filter(Boolean).join(' | ').slice(0, 500);
    } catch (error) {
      warnOnce('dom-metrics', 'DOM 状态读取失败', error);
    }
    return metrics;
  }

  function deriveClaimState(root, fields, market, dom, now, warnings) {
    let lastClaimAt = null;
    const lastField = firstConfiguredValue(root, fields.lastClaimAt);
    if (lastField.found && Number.isFinite(Number(lastField.value))) lastClaimAt = Number(lastField.value);
    else if (Number.isFinite(Number(market?.baseAt))) lastClaimAt = Number(market.baseAt);

    let nextClaimAt = null;
    const nextField = firstConfiguredValue(root, fields.nextClaimAt);
    if (nextField.found && Number.isFinite(Number(nextField.value))) nextClaimAt = Number(nextField.value);
    else if (lastClaimAt != null) nextClaimAt = lastClaimAt > 0 ? lastClaimAt + CONFIG.storage.fallbackClaimCooldownMs : 0;
    else if (dom.nextClaimAt != null) nextClaimAt = dom.nextClaimAt;
    else warnings.push('冷却时间戳待确认：将结合 DOM 和轮询判断');

    const offersField = firstConfiguredValue(root, CONFIG.storage.market.offersPath);
    const claimedField = firstConfiguredValue(root, CONFIG.storage.market.claimedPath);
    const offers = Array.isArray(offersField.value) ? offersField.value : [];
    const claimed = Array.isArray(claimedField.value) ? claimedField.value : [];
    const offerAvailable = Math.max(0, offers.length - claimed.length);

    const storageDue = nextClaimAt != null && now >= nextClaimAt;
    const uiDue = dom.claimButtons > 0 || Number(dom.marketBadge) > 0;
    const due = storageDue || uiDue || offerAvailable > 0;
    return {
      lastClaimAt,
      nextClaimAt,
      dueAt: nextClaimAt,
      due,
      storageDue,
      uiDue,
      offerAvailable,
      offers,
      claimed,
      marketBadge: dom.marketBadge,
    };
  }

  async function detectState({ quiet = false } = {}) {
    const now = Date.now();
    const warnings = [];
    let storageProbe = null;
    try {
      storageProbe = await readStorageSnapshot();
    } catch (error) {
      warnings.push(`存储探测失败: ${error instanceof Error ? error.message : String(error)}`);
      if (!quiet) log('warn', '存储探测失败，继续使用 DOM 兜底', error);
    }

    const best = storageProbe?.best || null;
    const root = best?.root || {};
    const fields = CONFIG.storage.fields;
    const dom = readDomMetrics(now);

    if (!best) {
      warnings.push('未发现 localStorage/sessionStorage/IndexedDB 存档，正在使用 DOM 兜底');
    } else if (best.autoDetected || best.source !== 'configured-key') {
      warnings.push(`存储 key 为自动探测: ${best.key}`);
    }
    if (storageProbe?.parseErrors?.length) {
      const message = storageProbe.parseErrors.map((item) => `${item.storageType}/${item.key}: ${item.error}`).join('; ');
      warnings.push(`JSON 解析失败，已跳过坏数据: ${message}`);
      if (!quiet) warnOnce('json-parse', '存储 JSON 解析失败，已跳过', message);
    }

    const packsField = firstConfiguredValue(root, fields.packs);
    const chestsField = firstConfiguredValue(root, fields.chests);
    const levelField = firstConfiguredValue(root, fields.level);
    const expField = firstConfiguredValue(root, fields.exp);
    const expMaxField = firstConfiguredValue(root, fields.expMax);
    const marketField = firstConfiguredValue(root, fields.market);
    const pendingField = firstConfiguredValue(root, fields.pending);
    const currentPackField = firstConfiguredValue(root, fields.currentPack);
    const market = isObject(marketField.value) ? marketField.value : null;

    const storagePacks = packsField.found ? normalizePacks(packsField.value) : null;
    const packsTotal = storagePacks?.total ?? (dom.packsTotal != null ? dom.packsTotal : 0);
    const openablePacksTotal = storagePacks?.openableTotal ?? packsTotal;
    const skippedPacksTotal = storagePacks?.skippedTotal ?? 0;
    const packsSummary = storagePacks?.total ? storagePacks.summary : (dom.packsTotal != null ? 'DOM 估算' : '待确认');
    const openablePacksSummary = storagePacks
      ? (storagePacks.openableTotal ? storagePacks.openableSummary : '无')
      : (dom.packsTotal != null ? 'DOM 估算' : '无');
    const skippedPacksSummary = storagePacks?.skippedTotal ? storagePacks.skippedSummary : '无';

    const levelValue = levelField.found ? Number(levelField.value) : dom.level;
    const expValue = expField.found ? Number(expField.value) : dom.exp;
    const expMax = expMaxField.found ? Number(expMaxField.value) : CONFIG.storage.fallbackExpMax;

    let chests = chestsField.found ? Number(chestsField.value) : null;
    if (!Number.isFinite(chests)) chests = dom.chests != null ? dom.chests : 0;
    const rewardCount = Math.max(chests, dom.levelRewardAvailable ? 1 : 0);

    if (!packsField.found) warnings.push('卡包字段路径待确认；已使用 DOM 卡包计数兜底');
    if (!levelField.found) warnings.push('等级字段路径待确认；已使用 DOM 等级兜底');
    if (!chestsField.found) warnings.push('升级奖励字段路径待确认；已使用 DOM 箱子/奖励计数兜底');

    const claim = deriveClaimState(root, fields, market, dom, now, warnings);
    const currentPackKey = currentPackField.value ? String(currentPackField.value) : '';
    const currentPackSkipped = isSkippedPackKey(currentPackKey);
    const pendingValue = pendingField.value;
    const pendingPack = isObject(pendingValue)
      ? String(pendingValue.pack || currentPackField.value || '')
      : '';
    const pendingPackSkipped = isSkippedPackKey(pendingPack);
    const namePackInputVisible = Boolean(firstVisibleFromList(CONFIG.selectors.namePackInput).element);
    const openableKeys = storagePacks?.openableKeys || [];
    const safePackTarget = currentPackSkipped
      ? (openableKeys[0] || null)
      : (openableKeys.includes(currentPackKey)
        ? currentPackKey
        : (openableKeys[0] || (storagePacks ? null : currentPackKey || null)));

    let manualReason = '';
    if (dom.manualInputVisible && !namePackInputVisible) manualReason = '页面弹窗要求输入文字';
    else if (dom.blockingDialogVisible && matchesAny(dom.message, CONFIG.text.manualRequirementPatterns)) manualReason = '弹窗提示需要人工输入';

    if (dom.captchaVisible) {
      manualReason = '检测到验证码/人机验证，脚本不会尝试绕过';
    } else if (dom.loginVisible || matchesAny(getBodyTextSampleCached(), CONFIG.text.loginPatterns)) {
      manualReason = '检测到登录失效或登录页面';
    }

    const storageFullMessage = matchesAny(dom.message, CONFIG.text.storageFullPatterns) ? dom.message : '';
    const action = decideAction({
      now,
      dom,
      packsTotal,
      openablePacksTotal,
      skippedPacksTotal,
      chests: rewardCount,
      claim,
      manualReason,
      storageFullMessage,
      namePackInputVisible,
      currentPack: currentPackKey || null,
      currentPackSkipped,
      pendingPackSkipped,
      safePackTarget,
    });

    const state = {
      at: now,
      mode: action.type,
      action,
      storage: best ? {
        type: best.storageType,
        key: best.key,
        source: best.source,
        score: best.score,
        autoDetected: !best.explicit,
      } : null,
      storageCandidates: storageProbe?.candidates?.map((item) => ({ key: item.key, score: item.score, type: item.storageType })) || [],
      packs: {
        total: packsTotal,
        summary: packsSummary,
        openable: openablePacksTotal,
        openableSummary: openablePacksSummary,
        skipped: skippedPacksTotal,
        skippedSummary: skippedPacksSummary,
        map: storagePacks?.map || {},
        openableMap: storagePacks?.openableMap || {},
        skippedMap: storagePacks?.skippedMap || {},
      },
      level: { value: levelValue, found: levelField.found || dom.level != null },
      exp: { value: expValue, max: expMax, found: expField.found || dom.exp != null },
      rewards: {
        total: rewardCount,
        note: rewardCount > 0 ? '等级宝箱/待领奖励' : '',
      },
      claim,
      currentPack: currentPackKey || null,
      currentPackSkipped,
      pendingPack,
      ui: dom,
      warnings: [...new Set(warnings)].slice(0, 8),
      manualReason,
    };

    // Keep state-level anomalies visible in the panel, but do not crash on them.
    if (CONFIG.safety.maxPacksBeforePause > 0 && packsTotal > CONFIG.safety.maxPacksBeforePause) {
      state.action = { type: 'error', detail: `卡包数量 ${packsTotal} 超过安全阈值` };
      state.mode = 'error';
    }
    if (CONFIG.safety.maxChestsBeforePause > 0 && rewardCount > CONFIG.safety.maxChestsBeforePause) {
      state.action = { type: 'error', detail: `奖励数量 ${rewardCount} 超过安全阈值` };
      state.mode = 'error';
    }
    return state;
  }

  function decideAction(input) {
    if (input.namePackInputVisible) {
      return { type: 'dismiss-skipped-pack', detail: input.currentPack || '输入文字卡包' };
    }
    if (input.manualReason) return { type: 'manual', detail: input.manualReason };
    if (input.storageFullMessage) return { type: 'error', detail: input.storageFullMessage };
    if (input.dom.levelDialogVisible) return { type: 'dismiss-level-dialog', detail: '升级弹窗阻挡操作' };
    if (input.dom.blockingDialogVisible) return { type: 'dismiss-dialog', detail: '关闭遮挡弹窗' };
    if (input.dom.resultVisible) return { type: 'advance-result', detail: '结果卡牌/返回主页' };
    if (input.openablePacksTotal > 0) {
      if (input.safePackTarget && input.safePackTarget !== input.currentPack) {
        return { type: 'select-pack', detail: input.safePackTarget, packKey: input.safePackTarget };
      }
      if (!input.currentPackSkipped) {
        return { type: 'open-pack', detail: input.safePackTarget || input.currentPack || `${input.openablePacksTotal} 个`, packKey: input.safePackTarget || input.currentPack || null };
      }
    }
    if (input.chests > 0) return { type: 'claim-level-reward', detail: `${input.chests} 个奖励` };
    if (input.claim.due) {
      const sources = [];
      if (input.claim.storageDue) sources.push('基础卡包冷却已到');
      if (input.claim.offerAvailable) sources.push(`市场 ${input.claim.offerAvailable} 个`);
      if (input.claim.uiDue) sources.push('页面按钮/角标');
      return { type: 'claim-pack', detail: sources.join(' + ') || '页面提示可领' };
    }
    if (input.claim.nextClaimAt != null && input.now < input.claim.nextClaimAt) {
      const skipped = input.skippedPacksTotal > 0 ? `；已忽略 ${input.skippedPacksTotal} 个输入文字卡包` : '';
      return { type: 'cooldown', detail: `还有 ${formatDuration(input.claim.nextClaimAt - input.now)}${skipped}` };
    }
    return { type: 'wait', detail: input.skippedPacksTotal > 0 ? `仅剩 ${input.skippedPacksTotal} 个输入文字卡包，保持不使用` : '没有可执行动作' };
  }

  // ---------------------------------------------------------------------------
  // DOM/global action adapters
  // ---------------------------------------------------------------------------
  class ActionError extends Error {
    constructor(message, code = 'ACTION_FAILED') {
      super(message);
      this.name = 'ActionError';
      this.code = code;
    }
  }

  async function waitFor(check, timeoutMs, label, minIntervalMs = 150, maxIntervalMs = 400) {
    const started = performance.now();
    let lastValue = null;
    while (performance.now() - started < timeoutMs) {
      try {
        lastValue = await check();
        if (lastValue) return lastValue;
      } catch (error) {
        lastValue = error;
      }
      if (runtime.paused) throw new ActionError('暂停期间终止等待', 'PAUSED');
      await sleep(randomInt(minIntervalMs, maxIntervalMs));
    }
    throw new ActionError(`${label} 超时`, 'TIMEOUT');
  }

  function currentSurface() {
    try {
      const bodyScreen = document.body?.dataset?.screen;
      if (bodyScreen) return bodyScreen;
      if (anyVisibleFromList(CONFIG.selectors.resultView)) return 'result';
      if (anyVisibleFromList(CONFIG.selectors.marketView)) return 'market';
      if (anyVisibleFromList(CONFIG.selectors.homeView)) return 'home';
      const path = location.pathname;
      if (/market/i.test(path)) return 'market';
      if (/result/i.test(path)) return 'result';
      return 'home';
    } catch {
      return 'unknown';
    }
  }

  async function ensureSurface(surface) {
    if (currentSurface() === surface) return true;
    const navSelectors = surface === 'market' ? CONFIG.selectors.marketNav : CONFIG.selectors.homeNav;
    const nav = firstVisibleFromList(navSelectors, true).element;
    if (nav) {
      try {
        clickElement(nav);
      } catch (error) {
        warnOnce(`nav-click-${surface}`, `导航点击失败: ${surface}`, error);
      }
    } else {
      const url = CONFIG.routeUrls?.[surface];
      if (url) {
        location.assign(url);
        await sleep(500);
        return true;
      }
      throw new ActionError(`找不到导航控件: ${surface}`, 'NAV_MISSING');
    }
    const viewSelectors = surface === 'market' ? CONFIG.selectors.marketView : CONFIG.selectors.homeView;
    await waitFor(
      () => currentSurface() === surface || anyVisibleFromList(viewSelectors),
      CONFIG.poll.domReadyTimeoutMs,
      `等待 ${surface} 页面`
    );
    return true;
  }

  async function invokeConfiguredGlobal(key) {
    const name = CONFIG.globals?.[key];
    if (!name) return { attempted: false, ok: false };
    try {
      const fn = String(name).split('.').reduce((value, part) => value?.[part], window);
      if (typeof fn !== 'function') return { attempted: false, ok: false };
      const result = await Promise.resolve(fn());
      return { attempted: true, ok: result !== false, result };
    } catch (error) {
      log('warn', `全局函数 ${name} 调用失败，改用 DOM 兜底`, error);
      return { attempted: true, ok: false, error };
    }
  }

  function findClaimButton() {
    const groups = [
      { selectors: CONFIG.selectors.claimBase, kind: 'base' },
      { selectors: CONFIG.selectors.claimFree, kind: 'free' },
      { selectors: CONFIG.selectors.claimOffer, kind: 'offer' },
      { selectors: CONFIG.selectors.claimAnyExtra, kind: 'extra' },
    ];
    for (const group of groups) {
      const found = firstVisibleFromList(group.selectors, true);
      if (found.element) return { element: found.element, selector: found.selector, kind: group.kind };
    }
    return { element: null, selector: null, kind: null };
  }

  function findPackTrayItem(packKey) {
    if (!packKey || isSkippedPackKey(packKey)) return null;
    let fallback = null;
    for (const selector of CONFIG.selectors.packTray || []) {
      try {
        for (const node of document.querySelectorAll(selector)) {
          if (node?.dataset?.pack !== packKey || isSkippedPackKey(node.dataset.pack)) continue;
          if (isVisible(node) && isEnabled(node)) return node;
          if (!fallback && isProgrammaticallyClickable(node)) fallback = node;
        }
      } catch (error) {
        log('warn', `卡包槽位选择器失败: ${selector}`, error);
      }
    }
    return fallback;
  }

  function actionFingerprint(state) {
    return hashText(JSON.stringify({
      type: state.action?.type,
      packs: state.packs?.total,
      chests: state.rewards?.total,
      lastClaimAt: state.claim?.lastClaimAt,
      claimed: state.claim?.claimed,
      offers: state.claim?.offers,
      level: state.level?.value,
      exp: state.exp?.value,
    }));
  }

  async function probeQuiet() {
    return detectState({ quiet: true });
  }

  async function actOpenPack(state) {
    await ensureSurface('home');
    if (state.currentPackSkipped || isSkippedPackKey(state.action?.packKey || state.currentPack)) {
      throw new ActionError(`拒绝打开输入文字卡包 ${state.action?.packKey || state.currentPack}`, 'SKIPPED_PACK');
    }
    await waitFor(
      () => !isPackInteractionBusy(),
      CONFIG.poll.domReadyTimeoutMs,
      '等待卡包切换/奖励动画结束'
    );
    const before = { packs: state.packs.total };
    const globalResult = await invokeConfiguredGlobal('openPack');
    if (!globalResult.attempted || !globalResult.ok) {
      const opener = await waitFor(
        () => firstVisibleFromList(CONFIG.selectors.openPack, true).element,
        5000,
        '等待开包按钮'
      );
      clickElement(opener);
    }
    const after = await waitFor(async () => {
      const next = await probeQuiet();
      if (next.manualReason) return { manual: true, state: next };
      if (next.packs.total < before.packs) return { success: true, state: next };
      if (next.ui.resultVisible) return { success: true, state: next };
      return null;
    }, CONFIG.poll.actionAckTimeoutMs, '确认卡包已被消耗');
    if (after.manual) throw new ActionError(after.state.manualReason, 'MANUAL_REQUIRED');
    return { detail: `卡包 ${before.packs} → ${after.state.packs.total}`, nextState: after.state };
  }

  async function actSelectPack(state) {
    await ensureSurface('home');
    const target = state.action?.packKey || state.action?.detail;
    if (!target || isSkippedPackKey(target)) {
      throw new ActionError(`无效的安全卡包目标: ${target || '空'}`, 'SELECT_PACK_INVALID');
    }
    const item = await waitFor(
      () => findPackTrayItem(target),
      5000,
      `等待安全卡包槽位 ${target}`
    );
    clickElement(item);
    const nextState = await waitFor(async () => {
      const next = await probeQuiet();
      return next.currentPack === target && !next.currentPackSkipped && !isPackInteractionBusy() ? next : null;
    }, CONFIG.poll.actionAckTimeoutMs, `确认已切换到 ${target}`);
    return { detail: `已切换至安全卡包 ${target}`, nextState };
  }

  async function actClaimLevelReward(state) {
    await ensureSurface('home');
    const before = { packs: state.packs.total, rewards: state.rewards.total };
    const globalResult = await invokeConfiguredGlobal('claimLevelReward');
    if (!globalResult.attempted || !globalResult.ok) {
      let button = firstVisibleFromList(CONFIG.selectors.levelReward, true).element;
      if (!button) {
        await waitFor(
          () => Boolean(firstVisibleFromList(CONFIG.selectors.levelReward, true).element),
          3000,
          '等待升级奖励按钮'
        );
        button = firstVisibleFromList(CONFIG.selectors.levelReward, true).element;
      }
      if (!button) throw new ActionError('找不到升级奖励/宝箱按钮', 'SELECTOR_MISSING');
      clickElement(button);
    }
    const after = await waitFor(async () => {
      const next = await probeQuiet();
      if (next.rewards.total < before.rewards || next.packs.total > before.packs) {
        return { success: true, state: next };
      }
      return null;
    }, CONFIG.poll.actionAckTimeoutMs, '确认升级奖励已领取');
    return { detail: `奖励 ${before.rewards} → ${after.state.rewards.total}，卡包 ${before.packs} → ${after.state.packs.total}`, nextState: after.state };
  }

  async function actClaimPack(state) {
    await ensureSurface('market');
    await waitFor(
      () => anyVisibleFromList([...CONFIG.selectors.claimBase, ...CONFIG.selectors.claimFree, ...CONFIG.selectors.claimOffer, ...CONFIG.selectors.claimAnyExtra]),
      CONFIG.poll.domReadyTimeoutMs,
      '等待市场领取按钮'
    );
    const beforeState = await probeQuiet();
    const before = {
      packs: beforeState.packs.total,
      lastClaimAt: beforeState.claim.lastClaimAt,
      claimed: beforeState.claim.claimed.length,
    };
    const globalResult = await invokeConfiguredGlobal('claimPack');
    let buttonInfo = { element: null, kind: 'global', selector: null };
    if (!globalResult.attempted || !globalResult.ok) {
      buttonInfo = findClaimButton();
      if (!buttonInfo.element) throw new ActionError('可领取状态存在，但找不到启用的领取按钮（选择器/disable 状态待确认）', 'BUTTON_DISABLED');
      clickElement(buttonInfo.element);
    }
    const after = await waitFor(async () => {
      const next = await probeQuiet();
      if (next.packs.total > before.packs) return { state: next };
      if (next.claim.lastClaimAt != null && next.claim.lastClaimAt !== before.lastClaimAt) return { state: next };
      if (next.claim.claimed.length > before.claimed) return { state: next };
      return null;
    }, CONFIG.poll.actionAckTimeoutMs, '确认卡包领取成功');
    return {
      detail: `${buttonInfo.kind || 'global'}：卡包 ${before.packs} → ${after.state.packs.total}`,
      nextState: after.state,
    };
  }

  async function actAdvanceResult(state) {
    let advanced = false;
    for (let attempt = 0; attempt < 3 && !advanced; attempt += 1) {
      const beforeSurface = currentSurface();
      const progressBefore = firstVisibleFromList(['#resultProgress', '.result-progress']).element?.textContent || '';
      const globalResult = await invokeConfiguredGlobal('continueResult');
      if (!globalResult.attempted || !globalResult.ok) {
        const ready = await waitFor(() => {
          if (currentSurface() !== 'result') return { alreadyAdvanced: true };
          const button = firstVisibleFromList(CONFIG.selectors.continueResult, true);
          return button.element ? { button: button.element } : null;
        }, 5000, '等待结果页继续按钮', 200, 400);
        if (ready.alreadyAdvanced) {
          advanced = true;
          break;
        }
        clickElement(ready.button);
      }
      try {
        await waitFor(() => {
          const surface = currentSurface();
          const progressAfter = firstVisibleFromList(['#resultProgress', '.result-progress']).element?.textContent || '';
          return surface !== beforeSurface || (progressBefore && progressAfter !== progressBefore) || surface !== 'result';
        }, Math.min(CONFIG.poll.actionAckTimeoutMs, 5000), '确认结果页已推进', 150, 300);
        advanced = true;
      } catch (error) {
        if (attempt >= 2) throw error;
        await sleep(randomInt(300, 500));
      }
    }
    return { detail: '结果页已推进' };
  }

  async function actDismissLevelDialog() {
    const button = firstVisibleFromList(CONFIG.selectors.levelDialogOk, true);
    if (!button.element) throw new ActionError('升级弹窗找不到确认按钮', 'SELECTOR_MISSING');
    clickElement(button.element);
    await waitFor(
      () => !firstVisibleFromList(['#levelDialog:not([hidden])', '[role="dialog"]:not([hidden])'], false).element,
      5000,
      '确认升级弹窗关闭'
    );
    return { detail: '升级弹窗已关闭' };
  }

  async function actDismissSkippedPack(state) {
    let closed = false;
    try {
      const dialog = document.querySelector('dialog[open]');
      if (dialog && typeof dialog.close === 'function') {
        dialog.close();
        closed = true;
      }
    } catch { /* fall back to Escape */ }
    if (!closed) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    }
    await waitFor(
      () => !firstVisibleFromList(CONFIG.selectors.namePackInput).element,
      5000,
      '确认输入文字卡包弹窗关闭'
    );
    return { detail: `${state.action?.detail || state.currentPack || '输入文字卡包'} 保持未使用` };
  }

  async function actDismissDialog() {
    let closed = false;
    const closeButton = firstVisibleFromList(CONFIG.selectors.closeDialog, true);
    if (closeButton.element) {
      clickElement(closeButton.element);
      closed = true;
    } else {
      try {
        const dialog = document.querySelector('dialog[open]');
        if (dialog && typeof dialog.close === 'function') {
          dialog.close();
          closed = true;
        }
      } catch { /* fall through to Escape */ }
      if (!closed) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
        closed = true;
      }
    }
    await waitFor(
      () => !anyVisibleFromList(CONFIG.selectors.blockingDialog),
      5000,
      '确认弹窗关闭'
    );
    return { detail: '非输入型弹窗已关闭' };
  }

  async function executeAction(state) {
    const action = state.action;
    if (runtime.dryRun) {
      const signature = `${action.type}:${action.detail}`;
      if (runtime.dryRunSignature !== signature || Date.now() - runtime.dryRunLoggedAt > 60000) {
        runtime.dryRunSignature = signature;
        runtime.dryRunLoggedAt = Date.now();
        log('info', `[DRY-RUN] 将执行: ${describeAction(action)}`);
      }
      runtime.lastAction = `DRY-RUN: ${describeAction(action)}`;
      return { dryRun: true };
    }

    if (Date.now() < runtime.nextAllowedAt) return { deferred: true };
    if (!acquireLease()) {
      runtime.lastState = { ...state, action: { type: 'standby', detail: '另一标签页持有操作锁' }, mode: 'standby' };
      return { standby: true };
    }
    const rate = reserveActionSlot();
    if (!rate.allowed) return { rateLimited: true, waitMs: rate.waitMs };

    await sleep(actionDelay());
    const latest = await probeQuiet();
    if (latest.action.type !== action.type || latest.manualReason) {
      runtime.lastAction = `动作前状态已变化，取消本轮 (${describeAction(latest.action)})`;
      return { changed: true };
    }

    const fingerprint = actionFingerprint(latest);
    const idempotentTypes = new Set(['open-pack', 'claim-level-reward', 'claim-pack']);
    if (idempotentTypes.has(action.type) && wasRecentlyProcessed(fingerprint, action.type)) {
      runtime.lastAction = `幂等保护：近期已处理相同状态`;
      return { duplicate: true };
    }

    let result;
    if (action.type === 'open-pack') result = await actOpenPack(latest);
    else if (action.type === 'select-pack') result = await actSelectPack(latest);
    else if (action.type === 'dismiss-skipped-pack') result = await actDismissSkippedPack(latest);
    else if (action.type === 'claim-level-reward') result = await actClaimLevelReward(latest);
    else if (action.type === 'claim-pack') result = await actClaimPack(latest);
    else if (action.type === 'advance-result') result = await actAdvanceResult(latest);
    else if (action.type === 'dismiss-level-dialog') result = await actDismissLevelDialog(latest);
    else if (action.type === 'dismiss-dialog') result = await actDismissDialog(latest);
    else return { unchanged: true };

    recordSuccess(action.type, fingerprint, result.detail);
    runtime.failures = 0;
    runtime.lastError = '';
    runtime.nextAllowedAt = 0;
    runtime.lastAction = `${new Date().toLocaleTimeString()} ${describeAction(action)} → 成功`;
    log('info', `${describeAction(action)} 成功`, result.detail);
    return result;
  }

  function reserveActionSlot() {
    const now = Date.now();
    runtime.actionTimes = runtime.actionTimes.filter((at) => now - at < 60000);
    if (runtime.actionTimes.length >= CONFIG.safety.maxActionsPerMinute) {
      const waitMs = Math.max(500, runtime.actionTimes[0] + 60000 - now);
      runtime.lastAction = `达到每分钟动作上限，等待 ${formatDuration(waitMs)}`;
      return { allowed: false, waitMs };
    }
    runtime.actionTimes.push(now);
    return { allowed: true, waitMs: 0 };
  }

  // ---------------------------------------------------------------------------
  // Main loop, scheduling, failure backoff, SPA/visibility hooks
  // ---------------------------------------------------------------------------
  function backoffDelay(failures) {
    const exponent = Math.min(10, Math.max(0, failures - 1));
    const raw = CONFIG.safety.backoffBaseMs * (2 ** exponent);
    return Math.min(CONFIG.safety.backoffMaxMs, raw) + randomInt(200, 900);
  }

  function handleFailure(error) {
    runtime.failures += 1;
    const message = error instanceof Error ? error.message : String(error);
    runtime.lastError = message;
    if (error instanceof ActionError && error.code === 'MANUAL_REQUIRED') {
      runtime.lastState = runtime.lastState ? { ...runtime.lastState, action: { type: 'manual', detail: message }, mode: 'manual' } : null;
      runtime.pauseReason = message;
      runtime.paused = true;
      releaseLease();
      log('warn', '需要人工处理，已暂停自动点击', message);
      return;
    }
    const delay = backoffDelay(runtime.failures);
    runtime.nextAllowedAt = Date.now() + delay;
    log('error', `动作失败（连续 ${runtime.failures} 次），${formatDuration(delay)} 后重试`, error);
    if (runtime.failures >= CONFIG.safety.maxConsecutiveFailures) {
      setPaused(`连续失败达到 ${runtime.failures} 次，等待人工检查`, true);
    }
  }

  function scheduleTick(delayMs) {
    clearTimeout(runtime.timer);
    runtime.timer = setTimeout(() => {
      runtime.timer = 0;
      void runTick();
    }, Math.max(50, delayMs));
  }

  function requestTick(delayMs = 0) {
    if (runtime.tickBusy) {
      runtime.tickAgain = true;
      return;
    }
    clearTimeout(runtime.timer);
    runtime.timer = setTimeout(() => {
      runtime.timer = 0;
      void runTick();
    }, Math.max(0, delayMs));
  }

  async function runTick() {
    if (runtime.tickBusy) return;
    runtime.tickBusy = true;
    runtime.tickAgain = false;
    let delay = pollDelay();
    try {
      if (runtime.paused) {
        renderPanel();
        delay = 3000;
        return;
      }
      if (document.hidden) {
        runtime.lastAction = '页面在后台，等待可见';
        renderPanel();
        delay = randomInt(3000, 6000);
        return;
      }
      if (!acquireLease()) {
        runtime.lastState = {
          ...(runtime.lastState || {}),
          mode: 'standby',
          action: { type: 'standby', detail: '另一标签页正在运行' },
        };
        runtime.lastAction = '另一标签页持有操作锁';
        renderPanel();
        delay = Math.max(3000, pollDelay());
        return;
      }

      const state = await detectState();
      runtime.lastState = state;
      renderPanel();

      if (state.action.type === 'manual') {
        runtime.pauseReason = state.action.detail || '需要人工输入';
        runtime.paused = true;
        releaseLease();
        log('warn', '检测到需要人工处理的状态，已暂停自动操作', runtime.pauseReason);
        renderPanel();
        delay = 3000;
        return;
      }

      if (state.action.type === 'error') {
        throw new ActionError(state.action.detail, 'STATE_ERROR');
      }

      if (state.action.type === 'cooldown' || state.action.type === 'wait') {
        runtime.healthyTicks += 1;
        if (runtime.healthyTicks >= 3) {
          runtime.failures = 0;
          runtime.lastError = '';
        }
        runtime.lastAction = state.action.type === 'cooldown'
          ? `冷却中，剩余 ${formatDuration((state.claim.nextClaimAt || Date.now()) - Date.now())}`
          : '状态稳定，继续轮询';
        renderPanel();
        return;
      }

      runtime.healthyTicks = 0;
      const outcome = await executeAction(state);
      if (outcome.rateLimited) delay = outcome.waitMs;
      else if (outcome.deferred) delay = Math.max(500, runtime.nextAllowedAt - Date.now());
      else if (outcome.standby) delay = 3000;
      else delay = randomInt(Math.max(CONFIG.poll.minMs, 700), CONFIG.poll.maxMs);
      const fresh = await probeQuiet();
      runtime.lastState = fresh;
      renderPanel();
    } catch (error) {
      handleFailure(error);
      delay = Math.max(1000, runtime.nextAllowedAt - Date.now());
      renderPanel();
    } finally {
      runtime.tickBusy = false;
      if (!runtime.paused) {
        if (runtime.tickAgain) scheduleTick(Math.min(delay, 350));
        else scheduleTick(delay);
      }
    }
  }

  function installObservers() {
    try {
      window.addEventListener('popstate', () => requestTick(250), { passive: true });
      window.addEventListener('hashchange', () => requestTick(250), { passive: true });
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
          acquireLease();
          requestTick(400);
        }
      });
      window.addEventListener('storage', (event) => {
        if (event.key === SCRIPT_LEASE_KEY || event.key === SCRIPT_STATE_KEY) requestTick(500);
      });

      let observerTimer = 0;
      const observer = new MutationObserver((mutations) => {
        const relevant = mutations.some((mutation) => {
          if (mutation.type === 'attributes') {
            return mutation.attributeName === 'data-screen'
              || mutation.attributeName === 'hidden'
              || mutation.attributeName === 'open';
          }
          return false;
        });
        if (!relevant) return;
        clearTimeout(observerTimer);
        observerTimer = setTimeout(() => requestTick(300), 250);
      });
      observer.observe(document.documentElement, {
        subtree: true,
        attributes: true,
        attributeFilter: ['data-screen', 'hidden', 'open'],
      });

      window.addEventListener('pagehide', () => releaseLease());
      window.addEventListener('beforeunload', () => releaseLease());
    } catch (error) {
      log('warn', '页面监听器安装失败，轮询仍会继续', error);
    }
  }

  // ---------------------------------------------------------------------------
  // Console/debug API and startup
  // ---------------------------------------------------------------------------
  function exposeDebugApi() {
    try {
      window.__BC_AUTOPILOT__ = Object.freeze({
        version: SCRIPT_VERSION,
        config: CONFIG,
        isDryRun: () => runtime.dryRun,
        isPaused: () => runtime.paused,
        probe: () => detectState({ quiet: false }),
        storage: () => readStorageSnapshot(),
        indexedDB: (force = false) => readIndexedDB({ force, forBackup: true }),
        pause: () => {
          runtime.paused = true;
          runtime.pauseReason = 'Console API 暂停';
          releaseLease();
          renderPanel();
        },
        resume: () => {
          runtime.paused = false;
          runtime.pauseReason = '';
          runtime.failures = 0;
          requestTick(100);
        },
        setDryRun: (enabled) => {
          runtime.dryRun = Boolean(enabled);
          runtime.lastAction = runtime.dryRun ? 'Console 已切换 DRY-RUN' : 'Console 已切换 LIVE';
          renderPanel();
          requestTick(100);
        },
        exportBackup,
        state: () => runtime.lastState,
        logs: () => runtime.logs.slice(),
      });
    } catch (error) {
      console.warn(SCRIPT_NAME, 'Debug API install failed', error);
    }
  }

  function start() {
    if (runtime.started) return;
    runtime.started = true;
    try {
      runtime.ledger = loadLedger();
      installPanel();
      installObservers();
      exposeDebugApi();
      log('info', `脚本已启动 v${SCRIPT_VERSION}`, runtime.dryRun ? 'DRY-RUN：不会点击' : 'LIVE：会执行真实点击');
      if (!bestHint()) {
        log('warn', '尚未确认存储 key；请查看面板 Storage 行或 DevTools > Application');
      }
      requestTick(300);
    } catch (error) {
      console.error(SCRIPT_NAME, 'Startup failed', error);
    }
  }

  function bestHint() {
    try {
      const keys = CONFIG.storage.localStorageKeys || [];
      return keys.some((key) => localStorage.getItem(key) != null);
    } catch {
      return false;
    }
  }

  // Re-check after a tiny delay so the page's initial render has completed.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(start, 200), { once: true });
  } else {
    setTimeout(start, 200);
  }
})();
