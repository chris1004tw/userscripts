'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {
  readUserScript,
  runUserScript,
} = require('./helpers/userscript-harness');

const SCRIPT_FILE = 'social-media-volume-fix.user.js';

/** 在另一個 VM 執行正式 AudioWorklet，從 PCM 到影片音量都走正式程式。 */
function createAudioRig({ suspended = false, blockModule = false } = {}) {
  const contexts = [];
  const modules = new Map();
  let nextId = 0;
  class AudioContext {
    constructor({ sampleRate = 48000 }) {
      this.sampleRate = sampleRate;
      this.state = suspended ? 'suspended' : 'running';
      this.audioWorklet = {
        addModule: async url => {
          if (blockModule) throw new Error('CSP');
          vm.runInNewContext(modules.get(url), {
            sampleRate,
            AudioWorkletProcessor: class {},
            registerProcessor: (name, Processor) => { this.Processor = Processor; },
          });
        },
      };
      contexts.push(this);
    }

    createMediaStreamSource(stream) {
      this.stream = stream;
      return {
        connect(node) { stream.node = node; },
        disconnect() { stream.disconnected = true; },
      };
    }

    createScriptProcessor(bufferSize, inputChannels, outputChannels) {
      assert.equal(outputChannels, 0, '量測副本不得產生播放輸出');
      return { bufferSize, inputChannels };
    }

    async resume() {
      this.state = 'running';
      this.onstatechange?.();
    }

    async close() {
      this.state = 'closed';
    }
  }

  class AudioWorkletNode {
    constructor(context) {
      this.port = { close() { this.closed = true; } };
      this.processor = new context.Processor();
      this.processor.port = { postMessage: data => this.port.onmessage?.({ data }) };
    }

    disconnect() {}
  }

  function prepare(video, { denied = false, silent = false } = {}) {
    const captures = [];
    video.captureStream = () => {
      if (denied) throw new DOMException('CORS', 'SecurityError');
      const track = kind => ({
        kind,
        readyState: 'live',
        stop() { this.readyState = 'ended'; },
      });
      const audio = silent ? null : track('audio');
      const picture = track('video');
      const tracks = new Set(audio ? [audio, picture] : [picture]);
      const stream = {
        audio, picture,
        getTracks: () => [...tracks],
        getAudioTracks: () => [...tracks].filter(item => item.kind === 'audio'),
        getVideoTracks: () => [...tracks].filter(item => item.kind === 'video'),
        removeTrack(item) { tracks.delete(item); },
        replaceSource(kind) {
          const added = track(kind);
          tracks.add(added);
          this.onaddtrack?.({ currentTarget: this, track: added });
          return added;
        },
      };
      captures.push(stream);
      return stream;
    };
    return captures;
  }

  return {
    contexts, modules, prepare,
    api: {
      AudioContext, AudioWorkletNode,
      MediaStream: class {
        constructor(tracks) { this.tracks = tracks; }
      },
      Blob: class { constructor(parts) { this.text = parts.join(''); } },
      URL: {
        createObjectURL(blob) { modules.set(++nextId, blob.text); return nextId; },
        revokeObjectURL(id) { modules.delete(id); },
      },
    },
  };
}

/** 依 AudioWorklet 或音訊緩衝區的大小切分 48 kHz 測試音，讓 100ms 邊界落在區塊內。 */
function playTone(stream, seconds, peakDb, frequency = 1000, channels = [1, 1]) {
  const amplitude = 10 ** (peakDb / 20);
  const frames = Math.round(seconds * 48000);
  const node = stream.node;
  const size = node.bufferSize ?? 128;
  const pcm = channels.map(() => new Float32Array(size));
  for (let offset = 0; offset < frames; offset += size) {
    const count = Math.min(size, frames - offset);
    for (let i = 0; i < count; i++) {
      const sample = amplitude * Math.sin(2 * Math.PI * frequency * (offset + i) / 48000);
      for (let c = 0; c < channels.length; c++) pcm[c][i] = sample * channels[c];
    }
    if (node.bufferSize) {
      // Gecko 隔離環境只允許把樣本複製到腳本自己的陣列。
      const inputBuffer = {
        length: count,
        copyFromChannel(destination, i) {
          assert.ok(i < node.inputChannels);
          const source = pcm[i] ?? (node.channelInterpretation === 'discrete' ? null : pcm[0]);
          if (source) destination.set(source);
          else destination.fill(0);
        },
      };
      node.onaudioprocess({ inputBuffer });
    } else {
      node.processor.process([count === size ? pcm : pcm.map(row => row.subarray(0, count))]);
    }
  }
}

const settleAudio = () => new Promise(resolve => setImmediate(resolve));

/**
 * 建立社群影片腳本所需的最小瀏覽器環境，並保留可觀察的 DOM、計時器與 GM 寫入紀錄。
 *
 * @param {{ volume?: number, muted?: boolean, mode?: string, targetLufs?: number }} [initialSettings={}] 舊版或新版設定。
 * @param {{
 *   denyUnsafeDocumentEvents?: boolean,
 *   denyUnsafeObserverOptions?: boolean,
 *   isIframe?: boolean,
 *   hostname?: string,
 *   loading?: boolean,
 *   promptResult?: string,
 *   audio?: ReturnType<typeof createAudioRig>,
 *   simulateMediaEvents?: boolean,
 *   platformVolume?: number,
 *   platformMuted?: boolean,
 *   replayPlayingAfterPlatformWrite?: boolean
 * }} [environmentOptions={}] Firefox 權限邊界與媒體事件回授模擬選項。
 * @returns {object} 測試操作介面；建立時會立即執行正式 userscript，副作用侷限於 VM stub。
 */
function createEnvironment(initialSettings = {}, environmentOptions = {}) {
  let savedSettings = {
    muted: false,
    ...initialSettings,
  };
  let debugEnabled = environmentOptions.debugEnabled ?? false;
  let nextMenuId = 1;
  let nextTimerId = 1;
  let nextFrameId = 1;
  let subtreeQueryCount = 0;
  let currentTime = 1000;

  const settingsWrites = [];
  const clearedTimerIds = [];
  const timers = new Map();
  const animationFrames = new Map();
  const observers = [];
  const menuRegistrations = [];
  const currentVideos = [];
  const documentListeners = new Map();
  const windowListeners = new Map();
  const pendingMediaEvents = [];
  const promptDefaults = [];
  let hitStack = [];

  /** 模擬頁面原生媒體元素，讓測試能區分原生狀態與 userscript setter。 */
  class FakeMediaElement {
    /** 建立採用瀏覽器預設音量與靜音狀態的媒體元素。 */
    constructor() {
      this.nativeVolume = 1;
      this.nativeMuted = false;
      this.paused = true;
      this.readyState = 4;
      this.nodeType = 1;
      this.isConnected = true;
      this.parentElement = null;
      this.children = [];
    }

    /** @returns {FakeMediaElement | null} 第一個直接子元素；影片固定沒有後代。 */
    get firstElementChild() {
      return this.children[0] ?? null;
    }

    /** @returns {FakeMediaElement | FakeElement | null} 同一父層中的下一個元素兄弟。 */
    get nextElementSibling() {
      if (!this.parentElement) return null;
      const siblings = this.parentElement.children;
      const index = siblings.indexOf(this);
      return index >= 0 ? (siblings[index + 1] ?? null) : null;
    }
  }

  Object.defineProperties(FakeMediaElement.prototype, {
    volume: {
      get() { return this.nativeVolume; },
      set(value) {
        if (this.nativeVolume === value) return;
        this.nativeVolume = value;
        if (environmentOptions.simulateMediaEvents) pendingMediaEvents.push(this);
      },
      configurable: true,
      enumerable: true,
    },
    muted: {
      get() { return this.nativeMuted; },
      set(value) {
        const normalized = Boolean(value);
        if (this.nativeMuted === normalized) return;
        this.nativeMuted = normalized;
        if (environmentOptions.simulateMediaEvents) pendingMediaEvents.push(this);
      },
      configurable: true,
      enumerable: true,
    },
  });

  /** 模擬實際 video 節點，供事件目標識別與新增節點套用設定。 */
  class FakeVideoElement extends FakeMediaElement {
    /** 建立沒有後代節點的 video 元素。 */
    constructor() {
      super();
      this.tagName = 'VIDEO';
      this.src = '';
      this.currentSrc = '';
      this.crossOrigin = null;
    }

    getAttribute(name) {
      assert.equal(name, 'crossorigin');
      return this.crossOrigin;
    }

    hasAttribute(name) {
      return this.getAttribute(name) !== null;
    }

    removeAttribute(name) {
      assert.equal(name, 'crossorigin');
      this.crossOrigin = null;
    }

    getBoundingClientRect() {
      return { left: 100, top: 50, right: 580, bottom: 320, width: 480, height: 270 };
    }

    /**
     * 回傳 video 節點的後代查詢結果。
     *
     * @param {string} selector CSS 選擇器。
     * @returns {FakeVideoElement[]} video 自身沒有 video 後代，因此固定回傳空陣列。
     */
    querySelectorAll(selector) {
      assert.equal(selector, 'video');
      subtreeQueryCount += 1;
      return [];
    }
  }

  /** 模擬可包含動態影片的普通 DOM 子樹。 */
  class FakeElement {
    /**
     * @param {Array<FakeElement | FakeVideoElement>} [children=[]] 此節點包含的後代節點。
     */
    constructor(children = []) {
      this.tagName = 'DIV';
      this.style = {};
      this.nodeType = 1;
      this.isConnected = true;
      this.parentElement = null;
      this.children = [];
      children.forEach((child) => this.appendChild(child));
    }

    setAttribute(name, value) {
      this[name] = value;
    }

    get textContent() {
      return this.text ?? this.children.map(child => child.textContent).join('');
    }

    set textContent(value) {
      this.text = value;
    }

    closest() {
      return null;
    }

    remove() {
      const siblings = this.parentElement.children;
      siblings.splice(siblings.indexOf(this), 1);
      this.parentElement = null;
      this.isConnected = false;
    }

    get firstChild() {
      return this.children[0] ?? null;
    }

    /** @returns {FakeElement | FakeVideoElement | null} 第一個直接子元素。 */
    get firstElementChild() {
      return this.children[0] ?? null;
    }

    /** @returns {FakeElement | FakeVideoElement | null} 同一父層中的下一個元素兄弟。 */
    get nextElementSibling() {
      if (!this.parentElement) return null;
      const siblings = this.parentElement.children;
      const index = siblings.indexOf(this);
      return index >= 0 ? (siblings[index + 1] ?? null) : null;
    }

    /**
     * 加入直接子元素並建立父子關係。
     *
     * @param {FakeElement | FakeVideoElement} child 要加入的元素。
     * @returns {FakeElement | FakeVideoElement} 原子元素；副作用是更新 children 與 parentElement。
     */
    appendChild(child) {
      child.parentElement = this;
      child.isConnected = this.isConnected;
      this.children.push(child);
      return child;
    }

    /**
     * 以深度優先方式回傳子樹內所有 video，模擬 `querySelectorAll('video')`。
     *
     * @param {string} selector CSS 選擇器。
     * @returns {FakeVideoElement[]} 子樹內的所有影片節點。
     */
    querySelectorAll(selector) {
      assert.equal(selector, 'video');
      subtreeQueryCount += 1;
      const videos = [];
      this.children.forEach((child) => {
        if (child instanceof FakeVideoElement) videos.push(child);
        videos.push(...child.querySelectorAll(selector));
      });
      return videos;
    }
  }

  /** 記錄 observer 設定與清理狀態，並允許測試主動送入 mutation records。 */
  class FakeMutationObserver {
    /**
     * @param {(records: Array<object>) => void} callback DOM 變動時執行的回呼。
     */
    constructor(callback) {
      this.callback = callback;
      this.observeCalls = [];
      this.disconnected = false;
      observers.push(this);
    }

    /**
     * 記錄監聽目標與選項。
     *
     * @param {object} target 被監聽的 DOM 目標。
     * @param {MutationObserverInit} options 監聽選項。
     * @returns {void} 無回傳值；副作用是新增一筆監聽紀錄。
     */
    observe(target, options) {
      this.observeCalls.push({ target, options });
    }

    /**
     * 標記 observer 已釋放。
     *
     * @returns {void} 無回傳值；副作用是更新清理狀態。
     */
    disconnect() {
      this.disconnected = true;
    }

    /**
     * 將指定 records 同步交給正式 observer callback。
     *
     * @param {Array<object>} records 要模擬的 DOM 變動紀錄。
     * @returns {void} 無回傳值；副作用由正式 callback 決定。
     */
    emit(records) {
      if (!this.disconnected) this.callback(records);
    }
  }

  /**
   * 將事件處理器加入指定事件表。
   *
   * @param {Map<string, Function[]>} listenerMap 目標的事件表。
   * @param {string} type 事件類型。
   * @param {Function} callback 事件回呼。
   * @returns {void} 無回傳值；副作用是保存事件回呼。
   */
  function addListener(listenerMap, type, callback) {
    const callbacks = listenerMap.get(type) ?? [];
    callbacks.push(callback);
    listenerMap.set(type, callbacks);
  }

  /**
   * 從指定事件表移除完全相同的事件處理器。
   *
   * @param {Map<string, Function[]>} listenerMap 目標的事件表。
   * @param {string} type 事件類型。
   * @param {Function} callback 要移除的事件回呼。
   * @returns {void} 無回傳值；副作用是更新事件表。
   */
  function removeListener(listenerMap, type, callback) {
    const callbacks = listenerMap.get(type) ?? [];
    listenerMap.set(type, callbacks.filter((candidate) => candidate !== callback));
  }

  /**
   * 執行指定事件表中的全部回呼。
   *
   * @param {Map<string, Function[]>} listenerMap 目標的事件表。
   * @param {string} type 事件類型。
   * @param {object} event 事件內容。
   * @returns {void} 無回傳值；副作用是觸發正式事件邏輯。
   */
  function dispatch(listenerMap, type, event) {
    if (event.type === undefined) event.type = type;
    (listenerMap.get(type) ?? []).forEach((callback) => callback(event));
  }

  const documentStub = {
    readyState: environmentOptions.loading ? 'loading' : 'complete',
    body: new FakeElement(),
    createElement: () => new FakeElement(),
    createElementNS: () => new FakeElement(),
    elementsFromPoint: () => hitStack,
    querySelectorAll(selector) {
      assert.equal(selector, 'video');
      return currentVideos;
    },
    addEventListener(type, callback) {
      addListener(documentListeners, type, callback);
    },
    removeEventListener(type, callback) {
      removeListener(documentListeners, type, callback);
    },
  };

  // 模擬 Firefox 中 unsafeWindow.document 與 userscript document 具有不同權限邊界。
  const unsafeDocumentStub = Object.create(documentStub);
  if (environmentOptions.denyUnsafeDocumentEvents) {
    unsafeDocumentStub.addEventListener = function () {
      throw new Error('Permission denied to access unsafeWindow.document');
    };
    unsafeDocumentStub.removeEventListener = function () {
      throw new Error('Permission denied to access unsafeWindow.document');
    };
  }

  const pageWindow = {
    document: documentStub,
    ...environmentOptions.audio?.api,
    innerWidth: 1280,
    innerHeight: 720,
    location: { hostname: environmentOptions.hostname ?? 'www.facebook.com', pathname: '/' },
    HTMLMediaElement: FakeMediaElement,
    HTMLVideoElement: FakeVideoElement,
    MutationObserver: FakeMutationObserver,
    requestAnimationFrame(callback) {
      const id = nextFrameId;
      nextFrameId += 1;
      animationFrames.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id) {
      animationFrames.delete(id);
    },
    addEventListener(type, callback) {
      addListener(windowListeners, type, callback);
    },
    removeEventListener(type, callback) {
      removeListener(windowListeners, type, callback);
    },
  };
  pageWindow.self = pageWindow;
  pageWindow.top = environmentOptions.isIframe ? {} : pageWindow;

  // unsafeWindow 使用獨立物件，讓測試能偵測頁面 realm 與 userscript realm 混用。
  const unsafeWindowStub = Object.create(pageWindow);
  unsafeWindowStub.document = unsafeDocumentStub;
  if (environmentOptions.denyUnsafeObserverOptions) {
    /** 模擬 Firefox 拒絕頁面 realm observer 讀取 userscript realm observe options。 */
    class UnsafeMutationObserver extends FakeMutationObserver {
      /**
       * @returns {void} 固定拋出跨 context 權限錯誤，不建立觀察。
       */
      observe() {
        throw new Error('Permission denied to access property "attributeFilter"');
      }
    }
    unsafeWindowStub.MutationObserver = UnsafeMutationObserver;
  }

  /**
   * 建立可由測試控制的計時器。
   *
   * @param {Function} callback 到期時執行的回呼。
   * @param {number} [delay=0] 延遲毫秒數。
   * @returns {number} 可供取消的計時器識別碼。
   */
  function setTimeoutStub(callback, delay = 0) {
    const id = nextTimerId;
    nextTimerId += 1;
    timers.set(id, { callback, due: currentTime + delay });
    return id;
  }

  /**
   * 取消指定計時器並記錄清理行為。
   *
   * @param {number} id 計時器識別碼。
   * @returns {void} 無回傳值；副作用是移除計時器並保存識別碼。
   */
  function clearTimeoutStub(id) {
    clearedTimerIds.push(id);
    timers.delete(id);
  }

  /** 提供可由測試推進的時間來源，避免 burst 熔斷測試依賴真實等待。 */
  class FakeDate extends Date {
    /** @returns {number} 目前測試控制的 Unix 毫秒時間。 */
    static now() {
      return currentTime;
    }
  }

  runUserScript(SCRIPT_FILE, {
    window: pageWindow,
    unsafeWindow: unsafeWindowStub,
    document: documentStub,
    MutationObserver: FakeMutationObserver,
    setTimeout: setTimeoutStub,
    clearTimeout: clearTimeoutStub,
    requestAnimationFrame: pageWindow.requestAnimationFrame,
    cancelAnimationFrame: pageWindow.cancelAnimationFrame,
    Date: FakeDate,
    GM_getValue(key) {
      if (key === 'vvf_debug_overlay') return debugEnabled;
      return { ...savedSettings };
    },
    GM_setValue(key, value) {
      if (key === 'vvf_debug_overlay') {
        debugEnabled = value;
        return;
      }
      assert.equal(key, 'vvf_settings');
      savedSettings = { ...value };
      settingsWrites.push({ ...value });
    },
    GM_registerMenuCommand(label, callback, menuOptions) {
      const id = menuOptions?.id ?? nextMenuId;
      if (menuOptions?.id == null) nextMenuId += 1;
      const registration = { label, callback, menuOptions, id };
      const index = menuRegistrations.findIndex(item => item.id === id);
      if (index >= 0) menuRegistrations[index] = registration;
      else menuRegistrations.push(registration);
      return id;
    },
    prompt(message, defaultValue) {
      promptDefaults.push(defaultValue);
      return environmentOptions.promptResult ?? null;
    },
  });

  return {
    FakeElement,
    FakeVideoElement,
    observers,
    menuRegistrations,
    menu(pattern) {
      const command = menuRegistrations.find(item => pattern.test(item.label));
      assert.ok(command, `缺少選單 ${pattern}`);
      return command;
    },
    settingsWrites,
    clearedTimerIds,
    timers,
    animationFrames,
    getSavedSettings: () => ({ ...savedSettings }),
    promptDefaults,
    body: documentStub.body,
    location: pageWindow.location,
    wheel(target, options = {}, layers = [target]) {
      hitStack = layers;
      const event = {
        target, isTrusted: true, shiftKey: true, cancelable: true, defaultPrevented: false,
        clientX: 200, clientY: 100, deltaX: 0, deltaY: -100, deltaMode: 0,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.stopped = true; },
        ...options,
      };
      dispatch(documentListeners, 'wheel', event);
      return event;
    },
    addCurrentVideo(video) {
      currentVideos.push(video);
    },
    changeSrc(target, src) {
      target.src = src;
      for (const observer of observers) {
        const options = observer.observeCalls.at(-1)?.options;
        if (options?.attributes && (!options.attributeFilter || options.attributeFilter.includes('src'))) {
          observer.emit([{ type: 'attributes', attributeName: 'src', target, addedNodes: [], removedNodes: [] }]);
        }
      }
    },
    muteShortcut(options = {}) {
      const event = {
        target: documentStub.body, code: 'KeyM', shiftKey: true, isTrusted: true, cancelable: true,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.stopped = true; },
        ...options,
      };
      dispatch(documentListeners, 'keydown', event);
      return event;
    },
    dispatchDocument(type, event) {
      dispatch(documentListeners, type, event);
    },
    dispatchWindow(type, event = {}) {
      dispatch(windowListeners, type, event);
    },
    /**
     * 依序派送原生 setter 產生的 volumechange，並在 capture listener 後模擬平台恢復自身狀態。
     *
     * @param {number} [limit=50] 判定事件活鎖的安全上限。
     * @returns {number} 實際派送的媒體事件數；副作用是執行 userscript 與平台回寫邏輯。
     */
    flushMediaEvents(limit = 50) {
      let dispatched = 0;
      while (pendingMediaEvents.length > 0) {
        assert.ok(dispatched < limit, 'volumechange 事件佇列不應形成活鎖');
        const video = pendingMediaEvents.shift();
        dispatch(documentListeners, 'volumechange', { type: 'volumechange', target: video });

        // 真實頁面 listener 會在 userscript 的 capture handler 後執行，並可能恢復平台狀態。
        if (environmentOptions.platformVolume !== undefined) {
          video.volume = environmentOptions.platformVolume;
        }
        if (environmentOptions.platformMuted !== undefined) {
          video.muted = environmentOptions.platformMuted;
        }
        if (environmentOptions.replayPlayingAfterPlatformWrite) {
          dispatch(documentListeners, 'playing', { type: 'playing', target: video });
        }
        dispatched += 1;
      }
      return dispatched;
    },
    pendingMediaEventCount: () => pendingMediaEvents.length,
    /**
     * 更新後續媒體事件要模擬的平台回寫狀態；傳入 undefined 可停止對應欄位的回寫。
     *
     * @param {{ volume?: number, muted?: boolean }} state 平台希望維持的媒體狀態。
     * @returns {void} 無回傳值；副作用是更新測試環境選項。
     */
    setPlatformMediaState(state) {
      environmentOptions.platformVolume = state.volume;
      environmentOptions.platformMuted = state.muted;
    },
    /**
     * 依到期時間執行計時器，同步推進媒體事件與滾輪手勢的測試時間。
     *
     * @param {number} milliseconds 要增加的毫秒數。
     * @returns {void} 無回傳值；副作用是更新 FakeDate.now() 的結果。
     */
    advanceTime(milliseconds) {
      const end = currentTime + milliseconds;
      while (timers.size) {
        const [id, timer] = [...timers].sort((a, b) => a[1].due - b[1].due)[0];
        if (timer.due > end) break;
        currentTime = timer.due;
        timers.delete(id);
        timer.callback();
      }
      currentTime = end;
    },
    flushTimers() {
      let safetyCount = 0;
      while (timers.size > 0) {
        const pending = [...timers.entries()];
        timers.clear();
        pending.forEach(([, timer]) => timer.callback());
        safetyCount += 1;
        assert.ok(safetyCount < 10, '計時器不應無限重排');
      }
    },
    /**
     * 執行目前最早的一個動畫幀。
     *
     * @returns {boolean} 有動畫幀可執行時為 true；副作用是推進正式逐幀工作。
     */
    runAnimationFrame() {
      const next = animationFrames.entries().next();
      if (next.done) return false;
      const [id, callback] = next.value;
      animationFrames.delete(id);
      callback(0);
      return true;
    },
    /**
     * 在安全上限內執行全部動畫幀。
     *
     * @param {number} [limit=20] 防止錯誤排程無限循環的最大幀數。
     * @returns {void} 無回傳值；副作用是執行正式逐幀工作直到佇列清空。
     */
    drainAnimationFrames(limit = 20) {
      let count = 0;
      while (animationFrames.size > 0 && count < limit) {
        this.runAnimationFrame();
        count += 1;
      }
      assert.equal(animationFrames.size, 0, '動畫幀應在安全上限內清空');
    },
    getSubtreeQueryCount: () => subtreeQueryCount,
    resetSubtreeQueryCount() {
      subtreeQueryCount = 0;
    },
  };
}

test('metadata 宣告 @noframes，避免在社群網站 iframe 建立 userscript realm', () => {
  const source = readUserScript(SCRIPT_FILE);
  const metadataEnd = source.indexOf('// ==/UserScript==');

  assert.ok(metadataEnd >= 0, '必須存在完整的 userscript metadata');
  assert.match(source.slice(0, metadataEnd), /^\/\/ @noframes\s*$/m);
});

test('runtime iframe 防線仍會在任何事件、observer 與選單註冊前返回', () => {
  const env = createEnvironment({}, { isIframe: true });

  assert.equal(env.observers.length, 0);
  assert.equal(env.menuRegistrations.length, 0);
  assert.equal(env.timers.size, 0);
  assert.equal(env.animationFrames.size, 0);
});

const THREADS_MP4 = 'https://instagram.ftpe8-3.fna.fbcdn.net/o1/v/clip.mp4?sig=a%2Fb%3D&part=2#t=5';

test('Threads 自動響度在第一個 src 通知就啟用匿名 CORS，不改簽章網址或等待下一幀', async () => {
  const audio = createAudioRig();
  const env = createEnvironment({}, { hostname: 'www.threads.com', loading: true, audio });
  const video = new env.FakeVideoElement();
  const captures = audio.prepare(video);
  env.addCurrentVideo(video);
  video.readyState = 0;
  env.changeSrc(video, THREADS_MP4);
  assert.equal(video.crossOrigin, 'anonymous');
  assert.equal(video.src, THREADS_MP4);
  assert.equal(env.animationFrames.size, 0);
  assert.equal(captures.length, 0);

  video.currentSrc = video.src;
  video.readyState = 4;
  video.paused = false;
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  playTone(captures[0], 1, -6);
  assert.ok(Math.abs(video.volume - 0.398) < 0.004);
  const normalized = video.volume;
  env.wheel(video, { deltaY: 100 });
  assert.match(env.body.textContent, /95%.*自動調整中/);
  assert.equal(video.volume, normalized * 0.95);
  env.advanceTime(300);
  assert.equal(video.crossOrigin, 'anonymous');
  assert.equal(captures.length, 1);
  assert.equal(env.getSavedSettings().masterVolume, 95);
  assert.equal(env.getSavedSettings().targetLufs, -14);
});

const FB_STORY_MP4 = 'https://video.ftpe8-1.fna.fbcdn.net/o1/v/clip.mp4?sig=a%2Fb%3D&part=2#t=5';

test('Facebook 從動態牆進入限動後，播放音量套用於已量測的直連 MP4', async () => {
  const audio = createAudioRig();
  const env = createEnvironment({}, { audio });
  const video = new env.FakeVideoElement();
  env.addCurrentVideo(video);
  video.readyState = 0;
  env.changeSrc(video, FB_STORY_MP4);
  assert.equal(video.crossOrigin, null);
  env.location.pathname = '/stories/170300091126641/first/';
  env.changeSrc(video, FB_STORY_MP4 + '1');
  assert.equal(video.crossOrigin, 'anonymous');
  assert.equal(video.src, FB_STORY_MP4 + '1');
  const streams = audio.prepare(video);
  Object.assign(video, { currentSrc: video.src, paused: false, readyState: 4 });
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  playTone(streams[0], 1, -6);
  env.wheel(video, { deltaY: 100 });
  assert.match(env.body.textContent, /95%.*自動調整中/);
  playTone(streams[0], 1, -6);
  assert.ok(Math.abs(video.volume - 0.398 * 0.95) < 0.004);
  env.advanceTime(300);
  assert.equal(env.getSavedSettings().masterVolume, 95);

  env.location.pathname = '/reel/123/';
  env.changeSrc(video, FB_STORY_MP4);
  assert.equal(video.crossOrigin, null, '離開限動後重用影片節點，不沿用腳本加的匿名設定');
});

test('Facebook 限動整個播放器一起插入時，在選定來源前準備音軌，同一幀多批通知共用掃描額度', () => {
  const env = createEnvironment({}, { hostname: 'm.facebook.com' });
  env.location.pathname = '/stories/123/';
  const videos = Array.from({ length: 110 }, () =>
    Object.assign(new env.FakeVideoElement(), { readyState: 0, src: FB_STORY_MP4 }));
  for (const group of [videos.slice(0, 60), videos.slice(60)]) {
    const wrapper = new env.FakeElement([new env.FakeElement(group)]);
    env.observers[0].emit([{ addedNodes: [wrapper] }]);
  }
  assert.equal(videos[0].crossOrigin, 'anonymous');
  assert.equal(videos.filter(video => video.crossOrigin).length, 96, '四個容器和 96 支影片共用 100 個節點');
  assert.equal(env.getSubtreeQueryCount(), 0);
  env.drainAnimationFrames();
  assert.ok(videos.every(video => video.crossOrigin === 'anonymous'));
});

test('Facebook 限動只處理新載入的 CDN MP4，不改站方設定、既有播放、串流或其他頁面', () => {
  for (const hostname of ['facebook.com', 'facebook.com.example', 'notfacebook.com', 'www.instagram.com']) {
    const env = createEnvironment({}, { hostname });
    for (const pathname of ['/watch/', '/stories/create/', '/reel/123/', '/stories/123/']) {
      env.location.pathname = pathname;
      const video = new env.FakeVideoElement();
      video.readyState = 0;
      env.changeSrc(video, FB_STORY_MP4);
      const allowed = hostname === 'facebook.com' && pathname === '/stories/123/';
      assert.equal(video.crossOrigin, allowed ? 'anonymous' : null, hostname + pathname);
    }
  }
  const env = createEnvironment();
  env.location.pathname = '/stories/123/';
  for (const state of [{ currentSrc: FB_STORY_MP4, readyState: 4 }, { srcObject: {} },
    { crossOrigin: 'use-credentials' }, { crossOrigin: '' }, { isConnected: false }]) {
    const video = Object.assign(new env.FakeVideoElement(), { readyState: 0 }, state);
    env.changeSrc(video, FB_STORY_MP4);
    assert.equal(video.crossOrigin, state.crossOrigin ?? null);
  }
  const video = new env.FakeVideoElement();
  video.readyState = 0;
  env.changeSrc(video, FB_STORY_MP4);
  env.changeSrc(video, 'https://video.fbcdn.net.example/clip.mp4');
  assert.equal(video.crossOrigin, null);
  env.changeSrc(video, FB_STORY_MP4);
  video.crossOrigin = 'use-credentials';
  env.changeSrc(video, 'blob:https://www.facebook.com/next');
  assert.equal(video.crossOrigin, 'use-credentials');
});

test('Threads 以外的一般頁面不準備 CORS，僅接受 HTTPS CDN 的 MP4，不處理圖片、串流或偽裝網址', () => {
  for (const hostname of ['threads.com', 'm.threads.com', 'notthreads.com', 'threads.com.example',
    'www.facebook.com', 'www.instagram.com', 'x.com']) {
    const env = createEnvironment({}, { hostname });
    const video = new env.FakeVideoElement();
    video.readyState = 0;
    env.changeSrc(video, THREADS_MP4);
    assert.equal(video.crossOrigin, ['threads.com', 'm.threads.com'].includes(hostname) ? 'anonymous' : null, hostname);
  }
  const frame = createEnvironment({}, { hostname: 'www.threads.com', isIframe: true });
  assert.equal(frame.observers.length, 0);

  const env = createEnvironment({}, { hostname: 'www.threads.com' });
  const image = new env.FakeElement();
  image.tagName = 'IMG';
  env.changeSrc(image, THREADS_MP4);
  assert.equal(image.crossOrigin, undefined);
  for (const src of [
    '', 'https://[', 'http://instagram.ftpe8-3.fna.fbcdn.net/v.mp4',
    'https://fbcdn.net.example/v.mp4', 'https://fakefbcdn.net/v.mp4',
    'https://cdn.fbcdn.net@other.test/v.mp4', 'https://example.org/?url=' + THREADS_MP4,
    'https://video.fbcdn.net:8443/v.mp4', 'https://video.fbcdn.net/v.webm?video=a.mp4',
    'https://video.fbcdn.net/v.mp4/other', 'blob:https://video.fbcdn.net/v.mp4',
    'data:video/mp4;base64,AAAA',
  ]) {
    const video = new env.FakeVideoElement();
    video.readyState = 0;
    env.changeSrc(video, src);
    assert.equal(video.crossOrigin, null, src);
  }
  for (const properties of [
    { currentSrc: THREADS_MP4 }, { readyState: 1 }, { srcObject: {} }, { isConnected: false },
    { crossOrigin: '' }, { crossOrigin: 'use-credentials' },
  ]) {
    const video = Object.assign(new env.FakeVideoElement(), { readyState: 0 }, properties);
    env.changeSrc(video, THREADS_MP4);
    assert.equal(video.crossOrigin, properties.crossOrigin ?? null);
  }
  assert.equal(env.animationFrames.size, 0);
  assert.equal(env.settingsWrites.length, 0);
});

test('舊固定設定也自動準備 Threads 新來源；已載入影片不重載，換源只撤銷自己的 CORS', async () => {
  const audio = createAudioRig();
  const env = createEnvironment({ mode: 'fixed', volume: 45 }, { hostname: 'threads.com', audio });
  const loaded = new env.FakeVideoElement();
  const next = new env.FakeVideoElement();
  const site = new env.FakeVideoElement();
  for (const video of [loaded, next, site]) {
    video.readyState = 0;
    env.addCurrentVideo(video);
  }
  site.crossOrigin = 'anonymous';
  Object.assign(loaded, { src: THREADS_MP4, currentSrc: THREADS_MP4, readyState: 4, currentTime: 12, paused: false });
  audio.prepare(loaded, { denied: true });
  env.observers[0].emit([{ addedNodes: [loaded] }]);
  env.drainAnimationFrames();
  await settleAudio();
  assert.equal(loaded.crossOrigin, null);
  assert.equal(loaded.src, THREADS_MP4);
  assert.equal(loaded.currentTime, 12);
  assert.equal(loaded.paused, false);
  assert.ok(loaded.volume > 0 && loaded.volume < 1);

  env.changeSrc(next, THREADS_MP4);
  assert.equal(next.crossOrigin, 'anonymous');
  env.changeSrc(site, THREADS_MP4);
  env.changeSrc(next, 'https://other.example/next.mp4');
  env.changeSrc(site, 'https://other.example/next.mp4');
  assert.equal(next.crossOrigin, null);
  assert.equal(site.crossOrigin, 'anonymous');
  env.changeSrc(next, THREADS_MP4 + '0');
  assert.equal(next.crossOrigin, 'anonymous');
});

test('Threads 重用影片節點、從 bfcache 返回及終局離頁時，CORS 設定不外溢', () => {
  const env = createEnvironment({}, { hostname: 'www.threads.com' });
  const video = new env.FakeVideoElement();
  video.readyState = 0;
  video.src = THREADS_MP4;
  env.observers[0].emit([{ addedNodes: [video] }]);
  assert.equal(video.crossOrigin, 'anonymous');
  env.changeSrc(video, 'https://other.example/movie.mp4');
  assert.equal(video.crossOrigin, null);
  env.dispatchWindow('pagehide', { persisted: true });
  env.dispatchWindow('pageshow', { persisted: true });
  env.changeSrc(video, THREADS_MP4);
  assert.equal(video.crossOrigin, 'anonymous');
  video.crossOrigin = 'use-credentials';
  env.changeSrc(video, '');
  assert.equal(video.crossOrigin, 'use-credentials');
  env.dispatchWindow('pagehide', { persisted: false });
  const later = new env.FakeVideoElement();
  later.readyState = 0;
  env.changeSrc(later, THREADS_MP4);
  assert.equal(later.crossOrigin, null);
});

test('observer callback 不掃描新增子樹，影片改由逐幀 traversal 套用設定', () => {
  const env = createEnvironment({ muted: true });
  const directVideo = new env.FakeVideoElement();
  const nestedVideo = new env.FakeVideoElement();
  const subtree = new env.FakeElement([new env.FakeElement([nestedVideo])]);

  assert.equal(env.observers.length, 1);
  assert.equal(env.observers[0].observeCalls[0].options.childList, true);
  assert.equal(env.observers[0].observeCalls[0].options.subtree, true);

  env.resetSubtreeQueryCount();
  env.observers[0].emit([{ addedNodes: [directVideo, subtree] }]);
  assert.equal(env.getSubtreeQueryCount(), 0, 'observer callback 不可 querySelectorAll 整棵新增 subtree');
  assert.equal(directVideo.volume, 1, '正式處理應延到 animation frame');

  assert.equal(env.runAnimationFrame(), true);
  assert.equal(directVideo.volume, 0);
  assert.equal(directVideo.muted, true);
  assert.equal(nestedVideo.volume, 0);
  assert.equal(nestedVideo.muted, true);
});

test('空容器不佔用掃描幀，之後插入影片仍會從無聲開始', () => {
  const env = createEnvironment();
  const root = new env.FakeElement();
  env.observers[0].emit([{ addedNodes: [root] }]);
  assert.equal(env.animationFrames.size, 0);

  const video = root.appendChild(new env.FakeVideoElement());
  env.observers[0].emit([{ target: root, addedNodes: [video] }]);
  env.drainAnimationFrames();
  assert.equal(video.volume, 0);
});

test('新增根與子樹工作重疊時仍能完成兄弟鏈，且不重複套用同一支影片', () => {
  const env = createEnvironment();
  const first = new env.FakeVideoElement();
  const last = new env.FakeVideoElement();
  const root = new env.FakeElement([first, new env.FakeElement([last])]);
  let visits = 0;
  Object.defineProperty(first, 'firstElementChild', {
    get() { visits++; return null; },
  });
  env.observers[0].emit([{ addedNodes: [root] }, { target: root, addedNodes: [first] }]);
  env.drainAnimationFrames();
  assert.equal(first.volume, 0);
  assert.equal(last.volume, 0);
  assert.equal(visits, 1);
});

test('大型新增子樹每幀最多探索 100 個節點並將剩餘工作排到下一幀', () => {
  const env = createEnvironment({ muted: true });
  const videos = Array.from({ length: 101 }, () => new env.FakeVideoElement());
  const subtree = new env.FakeElement(videos);

  env.observers[0].emit([{ addedNodes: [subtree] }]);
  assert.equal(env.runAnimationFrame(), true);
  assert.equal(videos.filter((video) => video.volume === 0).length, 99);
  assert.equal(env.animationFrames.size, 1, '剩餘節點應排入下一個 animation frame');

  assert.equal(env.runAnimationFrame(), true);
  assert.equal(videos.every((video) => video.volume === 0 && video.muted === true), true);
  assert.equal(env.animationFrames.size, 0);
});

test('持續大量 mutation 不會讓較早入列的影片工作無限延後', () => {
  const env = createEnvironment({ muted: true });
  const olderVideos = Array.from({ length: 101 }, () => new env.FakeVideoElement());
  env.observers[0].emit([{ addedNodes: [new env.FakeElement(olderVideos)] }]);
  env.runAnimationFrame();
  assert.equal(olderVideos.at(-1).volume, 1);

  const newerVideos = Array.from({ length: 100 }, () => new env.FakeVideoElement());
  env.observers[0].emit([{ addedNodes: newerVideos }]);
  env.runAnimationFrame();

  assert.equal(olderVideos.at(-1).volume, 0, 'FIFO 應先完成較早入列的 subtree');
});

test('跨幀等待的中間 sibling 被移除後會從 nextSibling 接續且不重掃父層', () => {
  const env = createEnvironment({ muted: true });
  const videos = Array.from({ length: 150 }, () => new env.FakeVideoElement());
  const subtree = new env.FakeElement(videos);
  let rootFirstChildReads = 0;
  Object.defineProperty(subtree, 'firstElementChild', {
    get() {
      rootFirstChildReads += 1;
      return subtree.children[0] ?? null;
    },
  });
  env.observers[0].emit([{ addedNodes: [subtree] }]);
  env.runAnimationFrame();
  const initialRootFirstChildReads = rootFirstChildReads;

  const removedVideo = videos[100];
  const nextVideo = videos[101];
  subtree.children.splice(subtree.children.indexOf(removedVideo), 1);
  removedVideo.parentElement = null;
  removedVideo.isConnected = false;
  env.observers[0].emit([{
    target: subtree,
    addedNodes: [],
    removedNodes: [removedVideo],
    nextSibling: nextVideo,
  }]);
  env.drainAnimationFrames();

  assert.equal(videos.at(-1).volume, 0, '移除中間節點不可截斷後方兄弟鏈');
  assert.equal(
    rootFirstChildReads,
    initialRootFirstChildReads,
    '修復斷鏈只能從 nextSibling 接續，不可重掃大型父層',
  );
});

test('沒有待處理 traversal 時的無關 DOM 移除不會建立影片掃描 rAF', () => {
  const env = createEnvironment({ muted: true });
  const parent = new env.FakeElement([new env.FakeElement()]);
  const removed = parent.children[0];
  parent.children = [];
  removed.parentElement = null;
  removed.isConnected = false;

  env.observers[0].emit([{
    target: parent,
    addedNodes: [],
    removedNodes: [removed],
  }]);

  assert.equal(env.animationFrames.size, 0, '閒置時的 removal 不應觸發整個父層重掃');
});

test('beforeunload 後 observer 仍會同步動態影片', () => {
  const env = createEnvironment({ muted: true });
  const video = new env.FakeVideoElement();

  env.dispatchWindow('beforeunload');
  env.observers[0].emit([{ addedNodes: [video] }]);
  env.runAnimationFrame();

  assert.equal(env.observers[0].disconnected, false);
  assert.equal(video.volume, 0);
  assert.equal(video.muted, true);
});

test('pagehide persisted 為 true 時保留 observer 供 bfcache 恢復後使用', () => {
  const env = createEnvironment({ muted: true });
  const video = new env.FakeVideoElement();

  env.dispatchWindow('pagehide', { persisted: true });
  env.observers[0].emit([{ addedNodes: [video] }]);

  assert.equal(env.observers[0].disconnected, false);
  assert.equal(env.animationFrames.size, 1);
  env.runAnimationFrame();
  assert.equal(video.volume, 0);
  assert.equal(video.muted, true);
});

test('pagehide persisted 為 false 時中止 observer、取消 rAF 並清空待掃描節點', () => {
  const env = createEnvironment({ muted: true });
  const video = new env.FakeVideoElement();

  env.observers[0].emit([{ addedNodes: [video] }]);
  assert.equal(env.animationFrames.size, 1);
  env.dispatchWindow('pagehide', { persisted: false });

  assert.equal(env.observers[0].disconnected, true);
  assert.equal(env.animationFrames.size, 0);
  assert.equal(env.runAnimationFrame(), false);
  assert.equal(video.volume, 1);
  assert.equal(video.muted, false);
});

test('不覆寫頁面的原生 video volume 與 muted prototype descriptor', () => {
  const env = createEnvironment({ masterVolume: 50 });

  assert.equal(Object.hasOwn(env.FakeVideoElement.prototype, 'volume'), false);
  assert.equal(Object.hasOwn(env.FakeVideoElement.prototype, 'muted'), false);
});

test('Firefox 拒絕 unsafeWindow.document 事件存取時仍會註冊 Tampermonkey 選單', () => {
  const env = createEnvironment(
    { masterVolume: 50, muted: false },
    { denyUnsafeDocumentEvents: true }
  );

  env.menu(/目標響度：-14 LUFS/);
  env.menu(/播放音量：50%/);
  env.menu(/未靜音/);
});

test('Firefox 拒絕 unsafeWindow observer 讀取 options 時仍會註冊選單', () => {
  const env = createEnvironment(
    { masterVolume: 50, muted: false },
    { denyUnsafeObserverOptions: true }
  );

  env.menu(/播放音量：50%/);
  assert.equal(env.observers.length, 1);
  assert.equal(env.observers[0].observeCalls.length, 1);
});

test('X 每個媒體來源只在第一次 playing 解除靜音，重入播放不得再次改寫', () => {
  const env = createEnvironment(
    { masterVolume: 50, muted: false },
    {
      hostname: 'x.com',
      simulateMediaEvents: true,
    },
  );
  const firstVideo = new env.FakeVideoElement();
  firstVideo.nativeVolume = 0.25;
  firstVideo.nativeMuted = true;
  firstVideo.paused = false;

  env.dispatchDocument('playing', { target: firstVideo });
  assert.equal(firstVideo.muted, false, '第一支影片首次播放須解除 autoplay 暫時靜音');
  env.flushMediaEvents();

  firstVideo.nativeMuted = true;
  env.dispatchDocument('playing', { target: firstVideo });
  assert.equal(firstVideo.muted, true, '同一來源重入 playing 不得再次解除');

  const nextVideo = new env.FakeVideoElement();
  nextVideo.nativeVolume = 0.25;
  nextVideo.nativeMuted = true;
  nextVideo.paused = false;
  env.dispatchDocument('playing', { target: nextVideo });
  assert.equal(nextVideo.muted, false, '下一支影片首次播放也須解除靜音');

  env.dispatchDocument('loadedmetadata', { target: firstVideo });
  firstVideo.nativeMuted = true;
  env.dispatchDocument('playing', { target: firstVideo });
  assert.equal(firstVideo.muted, false, '同一 DOM 載入新媒體來源後可再解除一次');
});

test('X 平台回寫後重入 playing 不得重設額度並形成 volumechange 活鎖', () => {
  const env = createEnvironment(
    { masterVolume: 50, muted: false },
    {
      hostname: 'x.com',
      simulateMediaEvents: true,
      platformVolume: 1,
      platformMuted: true,
      replayPlayingAfterPlatformWrite: true,
    },
  );
  const video = new env.FakeVideoElement();
  video.nativeVolume = 1;
  video.nativeMuted = true;
  video.paused = false;

  env.dispatchDocument('playing', { target: video });
  const dispatched = env.flushMediaEvents(20);

  assert.equal(env.pendingMediaEventCount(), 0);
  assert.ok(dispatched < 20, `X 回寫與重入 playing 必須收斂，實際派送 ${dispatched} 次`);
});

test('平台可在播放前暫時靜音，playing 後才恢復使用者的未靜音設定', () => {
  const env = createEnvironment({ masterVolume: 50 });
  const video = new env.FakeVideoElement();

  video.muted = true;
  assert.equal(video.muted, true, '平台的原生 muted setter 不可被 userscript 攔截');

  env.observers[0].emit([{ addedNodes: [video] }]);
  env.runAnimationFrame();
  assert.equal(video.volume, 0);
  assert.equal(video.muted, true, '影片尚未播放時須保留 autoplay 所需的暫時靜音');

  video.paused = false;
  env.dispatchDocument('playing', { target: video });

  assert.equal(video.muted, false);
  assert.equal(env.getSavedSettings().muted, false);
  assert.equal(env.settingsWrites.length, 0);
});

test('播放中被平台程式改寫音量與靜音時，volumechange 會恢復預設值', () => {
  const env = createEnvironment({ masterVolume: 50 });
  const video = new env.FakeVideoElement();
  video.paused = false;

  video.volume = 1;
  video.muted = true;
  env.dispatchDocument('volumechange', { target: video });

  assert.ok(video.volume > 0 && video.volume < 0.5);
  assert.equal(video.muted, false);
  assert.equal(env.settingsWrites.length, 0);
});

test('平台與預設值持續衝突時，volumechange 回授必須在有限事件內停止並放行平台調整', () => {
  const env = createEnvironment(
    { masterVolume: 50, muted: false },
    {
      simulateMediaEvents: true,
      platformVolume: 1,
      platformMuted: true,
    },
  );
  const video = new env.FakeVideoElement();
  video.paused = false;

  video.volume = 0.75;
  video.muted = true;
  const dispatched = env.flushMediaEvents();

  assert.equal(env.pendingMediaEventCount(), 0);
  assert.ok(dispatched < 50, `事件回授應收斂，實際派送 ${dispatched} 次`);
  assert.equal(env.settingsWrites.length, 0);
});

test('單一影片用盡回授額度時，不得阻止其他影片恢復預設值', () => {
  const env = createEnvironment(
    { masterVolume: 50, muted: false },
    {
      simulateMediaEvents: true,
      platformVolume: 1,
      platformMuted: true,
    },
  );
  const conflictingVideo = new env.FakeVideoElement();
  conflictingVideo.paused = false;
  conflictingVideo.volume = 0.75;
  conflictingVideo.muted = true;
  env.flushMediaEvents();

  env.setPlatformMediaState({ volume: undefined, muted: undefined });
  const independentVideo = new env.FakeVideoElement();
  independentVideo.paused = false;
  independentVideo.volume = 0.75;
  independentVideo.muted = true;
  env.flushMediaEvents();

  assert.ok(independentVideo.volume > 0 && independentVideo.volume < 0.5);
  assert.equal(independentVideo.muted, false);
});

test('衝突事件安靜一秒後，同一影片可重新取得有限修正額度', () => {
  const env = createEnvironment(
    { masterVolume: 50, muted: false },
    {
      simulateMediaEvents: true,
      platformVolume: 1,
      platformMuted: true,
    },
  );
  const video = new env.FakeVideoElement();
  video.paused = false;
  video.volume = 0.75;
  video.muted = true;
  env.flushMediaEvents();

  env.setPlatformMediaState({ volume: undefined, muted: undefined });
  video.volume = 0.75;
  env.flushMediaEvents();
  assert.equal(video.volume, 0.75, '同一 burst 用盡額度後必須停止對抗');

  env.advanceTime(1001);
  video.volume = 0.5;
  env.flushMediaEvents();
  assert.ok(video.volume > 0 && video.volume < 0.5);
  assert.equal(video.muted, false);
});

test('切換到下一次播放時，playing 會重新套用預設音量並重設回授額度', () => {
  const env = createEnvironment(
    { masterVolume: 50, muted: false },
    {
      simulateMediaEvents: true,
      platformVolume: 1,
      platformMuted: true,
    },
  );
  const video = new env.FakeVideoElement();
  video.paused = false;
  video.volume = 0.75;
  video.muted = true;
  env.flushMediaEvents();

  env.setPlatformMediaState({ volume: undefined, muted: undefined });
  env.dispatchDocument('playing', { target: video });

  assert.ok(video.volume > 0 && video.volume < 0.5);
  assert.equal(video.muted, false);
});

test('Tampermonkey 靜音選單會保存並同步 muted 設定', () => {
  const env = createEnvironment({ muted: false });
  const video = new env.FakeVideoElement();
  env.addCurrentVideo(video);
  const muteMenu = env.menuRegistrations.find((menu) => menu.label.includes('未靜音'));

  assert.ok(muteMenu);
  assert.equal(video.muted, false);
  muteMenu.callback();

  assert.deepEqual(env.settingsWrites, [{ targetLufs: -14, masterVolume: 100, muted: true }]);
  assert.equal(env.getSavedSettings().muted, true);
  assert.equal(video.muted, true);
});

test('沿用靜音設定時在首次播放提醒一次，重入、換片和一般音量事件不延長或重複顯示', () => {
  const env = createEnvironment({ muted: true });
  const video = new env.FakeVideoElement();
  env.addCurrentVideo(video);
  env.observers[0].emit([{ addedNodes: [video] }]);
  env.drainAnimationFrames();
  assert.equal(env.body.children.length, 0, '尚未播放時不干擾瀏覽');

  video.paused = false;
  env.dispatchDocument('playing', { target: video });
  assert.match(env.body.textContent, /目前已靜音.*Shift \+ M.*解除/);
  const panel = env.body.firstElementChild;
  assert.equal(panel.role, 'status');
  env.advanceTime(2000);
  env.dispatchDocument('volumechange', { target: video });
  env.dispatchDocument('playing', { target: video });
  env.advanceTime(500);
  assert.equal(panel.style.opacity, '0');
  env.advanceTime(160);
  assert.equal(env.body.children.length, 0);

  const next = new env.FakeVideoElement();
  next.paused = false;
  env.dispatchDocument('playing', { target: next });
  assert.equal(next.muted, true);
  assert.equal(env.body.children.length, 0);
  assert.equal(env.settingsWrites.length, 0);
});

test('初始化時已有播放中的靜音影片也會提醒，離頁清除，bfcache 恢復不再提醒', () => {
  const env = createEnvironment({ muted: true }, { loading: true });
  const video = new env.FakeVideoElement();
  video.paused = false;
  env.addCurrentVideo(video);
  env.dispatchWindow('DOMContentLoaded');
  assert.match(env.body.textContent, /目前已靜音/);
  env.dispatchWindow('pagehide', { persisted: true });
  assert.equal(env.body.children.length, 0);
  assert.equal(env.timers.size, 0);
  env.dispatchWindow('pageshow', { persisted: true });
  env.dispatchDocument('playing', { target: video });
  assert.equal(env.body.children.length, 0);
});

test('預設未靜音及 X 自動播放的暫時靜音不顯示腳本靜音通知', () => {
  const env = createEnvironment({}, { hostname: 'x.com' });
  const video = new env.FakeVideoElement();
  video.paused = false;
  env.dispatchDocument('playing', { target: video });
  video.muted = true;
  env.dispatchDocument('volumechange', { target: video });
  env.dispatchDocument('playing', { target: video });
  assert.equal(video.muted, true);
  assert.equal(env.body.children.length, 0);
  assert.equal(env.timers.size, 0);
});

test('Shift + M 與選單共用持久靜音設定，保存待存數值並同步目前與下一支影片', () => {
  const env = createEnvironment({ targetLufs: -16 });
  const current = new env.FakeVideoElement();
  current.paused = false;
  env.addCurrentVideo(current);
  const muteId = env.menu(/未靜音.*Shift \+ M/).id;
  env.wheel(current, { deltaY: 100 });
  const event = env.muteShortcut();
  assert.equal(event.defaultPrevented, true);
  assert.equal(event.stopped, true);
  assert.deepEqual(env.settingsWrites, [{ targetLufs: -16, masterVolume: 95, muted: true }]);
  assert.equal(current.muted, true);
  assert.equal(env.menu(/已靜音.*Shift \+ M/).id, muteId);
  assert.match(env.body.textContent, /目前已靜音.*Shift \+ M/);
  env.advanceTime(2700);
  const next = new env.FakeVideoElement();
  next.paused = false;
  env.addCurrentVideo(next);
  env.dispatchDocument('playing', { target: next });
  assert.equal(next.muted, true);
  assert.equal(env.body.children.length, 0);
  assert.equal(env.settingsWrites.length, 1);

  env.muteShortcut();
  assert.equal(current.muted, false);
  assert.equal(next.muted, false);
  assert.match(env.body.textContent, /已解除靜音.*95%/);
  assert.deepEqual(env.getSavedSettings(), { targetLufs: -16, masterVolume: 95, muted: false });
  env.menu(/未靜音/).callback();
  assert.equal(env.getSavedSettings().muted, true);
  assert.equal(env.menuRegistrations.length, 4);
  env.dispatchWindow('pagehide', { persisted: false });
  env.muteShortcut();
  assert.equal(env.settingsWrites.length, 3);
  assert.equal(env.timers.size, 0);
});

test('X 手動解除靜音時同步正在播放的影片，但不提早解除預載影片或反覆對抗平台回寫', () => {
  const env = createEnvironment({}, { hostname: 'x.com', simulateMediaEvents: true });
  const current = new env.FakeVideoElement();
  const waiting = new env.FakeVideoElement();
  current.paused = false;
  waiting.nativeMuted = true;
  env.addCurrentVideo(current);
  env.addCurrentVideo(waiting);
  env.dispatchDocument('playing', { target: current });
  env.muteShortcut();
  env.flushMediaEvents();
  assert.equal(current.muted, true);
  env.muteShortcut();
  env.flushMediaEvents();
  assert.equal(current.muted, false);
  assert.equal(waiting.muted, true);

  current.muted = true;
  env.flushMediaEvents();
  env.dispatchDocument('playing', { target: current });
  assert.equal(current.muted, true, '手動操作不得重設同一來源的自動解除額度');
  env.menu(/未靜音/).callback();
  env.menu(/已靜音/).callback();
  assert.equal(current.muted, false);
  waiting.paused = false;
  env.dispatchDocument('playing', { target: waiting });
  assert.equal(waiting.muted, false);
});

test('Shift + M 不攔截編輯、組字、按鍵重複、其他組合或網頁合成事件', () => {
  const env = createEnvironment();
  const field = { closest: selector => selector.includes('input') ? field : null };
  for (const options of [
    { shiftKey: false }, { code: 'KeyN' }, { metaKey: true }, { ctrlKey: true }, { altKey: true },
    { repeat: true }, { isComposing: true }, { isTrusted: false }, { cancelable: false },
    { defaultPrevented: true }, { target: { isContentEditable: true } },
    { target: field }, { composedPath: () => [field, env.body] },
  ]) {
    const event = env.muteShortcut(options);
    assert.equal(event.stopped, undefined);
    assert.equal(event.defaultPrevented, options.defaultPrevented);
  }
  assert.deepEqual(env.settingsWrites, []);
  assert.equal(env.body.children.length, 0);
});

test('選單切換靜音即時提示，快速切換與滾輪共用單一提示並取消舊的淡出工作', () => {
  const env = createEnvironment({ targetLufs: -16 });
  env.menu(/未靜音/).callback();
  assert.match(env.body.textContent, /目前已靜音/);
  env.advanceTime(2500);
  env.menu(/已靜音/).callback();
  assert.equal(env.body.children.length, 1);
  assert.match(env.body.textContent, /已解除靜音.*100%/);
  env.advanceTime(200);
  assert.equal(env.body.firstElementChild.style.opacity, '1');

  const video = new env.FakeVideoElement();
  env.wheel(video, { deltaY: 100 });
  assert.equal(env.body.children.length, 1);
  assert.match(env.body.textContent, /95%.*播放音量/);
  assert.doesNotMatch(env.body.textContent, /已解除靜音/);
  env.menu(/未靜音/).callback();
  assert.equal(env.body.children.length, 1);
  assert.match(env.body.textContent, /目前已靜音/);
  assert.equal(env.getSavedSettings().masterVolume, 95);
  env.dispatchDocument('fullscreenchange', {});
  assert.equal(env.timers.size, 0);
  assert.equal(env.body.children.length, 0);
});

test('Shift 滾輪立即調整目前影片，稍後才同步其他影片、儲存和更新選單', () => {
  const env = createEnvironment({ masterVolume: 30 });
  const [video, other] = Array.from({ length: 2 }, () => new env.FakeVideoElement());
  for (const item of [video, other]) {
    env.addCurrentVideo(item);
    item.paused = false;
    env.dispatchDocument('playing', { target: item });
  }
  env.advanceTime(300);
  const originalMenu = env.menu(/播放音量：30%/);
  assert.equal(env.wheel(video).defaultPrevented, true);
  assert.equal(video.volume, 0.35);
  env.advanceTime(250);
  env.wheel(video);
  assert.equal(video.volume, 0.4);
  assert.match(env.body.textContent, /40%.*播放音量/);
  env.advanceTime(299);
  assert.equal(other.volume, 0.3);
  assert.equal(env.settingsWrites.length, 0);
  env.advanceTime(1);
  assert.equal(other.volume, 0.4);
  assert.deepEqual(env.settingsWrites, [{ targetLufs: -14, masterVolume: 40, muted: false }]);
  assert.equal(env.menu(/播放音量：40%/).id, originalMenu.id);
  env.advanceTime(1000);
  assert.equal(env.body.children.length, 0);
});

test('一般捲動、其他修飾鍵、不可信事件與影片外操作不攔截也不改設定', () => {
  const env = createEnvironment();
  const video = new env.FakeVideoElement();
  for (const options of [
    { shiftKey: false }, { ctrlKey: true }, { altKey: true }, { metaKey: true },
    { isTrusted: false }, { deltaY: 0 }, { cancelable: false }, { clientX: 600 },
  ]) {
    assert.equal(env.wheel(video, options).defaultPrevented, false);
  }
  assert.equal(env.wheel(new env.FakeElement()).defaultPrevented, false);
  env.wheel(video, { defaultPrevented: true });
  env.flushTimers();
  assert.equal(video.volume, 1);
  assert.equal(env.body.children.length, 0);
  assert.equal(env.settingsWrites.length, 0);
});

test('播放器覆蓋層下可用橫向 Shift 滾輪，行與頁單位各一格且音量不超出 0～100%', () => {
  for (const [start, direction, limit, back] of [[98, -1, 100, 95], [2, 1, 0, 5]]) {
    const env = createEnvironment({ masterVolume: start });
    const video = new env.FakeVideoElement();
    video.paused = false;
    env.dispatchDocument('playing', { target: video });
    env.advanceTime(300);
    const layer = new env.FakeElement();
    const event = env.wheel(layer, { deltaY: 0, deltaX: direction * 120 }, [layer, video]);
    assert.equal(event.defaultPrevented, true);
    assert.equal(video.volume, limit / 100);
    env.wheel(video, { deltaMode: 1, deltaY: direction * 3 });
    assert.equal(video.volume, limit / 100);
    env.advanceTime(300);
    assert.equal(env.getSavedSettings().masterVolume, limit);
    env.wheel(video, { deltaMode: 2, deltaY: -direction });
    env.advanceTime(300);
    assert.equal(env.getSavedSettings().masterVolume, back);
  }
});

test('觸控板小位移按影片累積，停頓或換方向不沿用殘值', () => {
  const env = createEnvironment({ masterVolume: 30 });
  const video = new env.FakeVideoElement();
  const other = new env.FakeVideoElement();
  const move = (target, deltaY, count) => {
    for (let i = 0; i < count; i++) env.wheel(target, { deltaY });
  };
  move(video, -5, 10);
  move(other, -5, 10);
  env.advanceTime(400);
  move(video, -5, 10);
  move(video, 5, 5);
  move(video, -5, 10);
  assert.equal(env.body.children.length, 0);
  assert.equal(env.settingsWrites.length, 0);
  move(video, -5, 10);
  assert.match(env.body.textContent, /35%.*播放音量/);
  env.advanceTime(300);
  assert.deepEqual(env.settingsWrites, [{ targetLufs: -14, masterVolume: 35, muted: false }]);
});

test('合併保存期間操作選單，以最新音量切換靜音或精確輸入，不被舊計時器覆蓋', () => {
  const env = createEnvironment({ masterVolume: 30 }, { promptResult: '47' });
  const video = new env.FakeVideoElement();
  env.addCurrentVideo(video);
  env.wheel(video);
  env.menu(/未靜音/).callback();
  assert.equal(video.muted, true);
  env.wheel(video);
  assert.match(env.body.textContent, /已靜音/);
  env.menu(/播放音量：35%/).callback();
  env.flushTimers();
  assert.deepEqual(env.promptDefaults, [40]);
  assert.deepEqual(env.settingsWrites, [
    { targetLufs: -14, masterVolume: 35, muted: true },
    { targetLufs: -14, masterVolume: 47, muted: true },
  ]);
  assert.equal(video.muted, true);
});

test('滾輪不解除 X 同一來源的暫時或持久靜音', () => {
  for (const muted of [true, false]) {
    const env = createEnvironment({ muted }, { hostname: 'x.com', simulateMediaEvents: true });
    const video = new env.FakeVideoElement();
    env.addCurrentVideo(video);
    video.paused = false;
    env.dispatchDocument('playing', { target: video });
    video.muted = true;
    env.wheel(video, { deltaY: 100 });
    env.advanceTime(300);
    env.dispatchDocument('playing', { target: video });
    env.flushMediaEvents();
    assert.equal(video.muted, true);
    assert.deepEqual(env.settingsWrites, [{ targetLufs: -14, masterVolume: 95, muted }]);
  }
});

test('離頁前立即保存最後一格並清除提示，只有 bfcache 恢復後仍可用滾輪', () => {
  for (const persisted of [false, true]) {
    const env = createEnvironment();
    const video = new env.FakeVideoElement();
    env.wheel(video, { deltaY: 100 });
    env.dispatchWindow('pagehide', { persisted });
    assert.deepEqual(env.settingsWrites, [{ targetLufs: -14, masterVolume: 95, muted: false }]);
    assert.equal(env.timers.size, 0);
    assert.equal(env.body.children.length, 0);
    if (persisted) env.dispatchWindow('pageshow', { persisted });
    assert.equal(env.wheel(video, { deltaY: 100 }).defaultPrevented, persisted);
    env.flushTimers();
    assert.equal(env.getSavedSettings().masterVolume, persisted ? 90 : 95);
  }
});

test('忽略舊備用音量設定；播放音量歸零再調回不丟失量測', async () => {
  for (const saved of [{}, { mode: 'fixed', volume: 42, targetLufs: -16 }]) {
    const audio = createAudioRig();
    const env = createEnvironment(saved, { audio });
    const video = new env.FakeVideoElement();
    const streams = audio.prepare(video);
    const target = saved.targetLufs ?? -14;
    video.paused = false;
    env.addCurrentVideo(video);
    env.dispatchDocument('playing', { target: video });
    await settleAudio();
    assert.ok(video.volume > 0 && video.volume < 0.1);
    playTone(streams[0], 1, -6);
    assert.ok(video.volume > 0);
    const normalized = video.volume;
    for (let i = 0; i < 21; i++) env.wheel(video, { deltaY: 100 });
    assert.equal(video.volume, 0);
    assert.equal(video.muted, false);
    assert.match(env.body.textContent, /0%.*播放音量/);
    env.advanceTime(300);
    assert.deepEqual(env.getSavedSettings(), { targetLufs: target, masterVolume: 0, muted: false });
    env.wheel(video);
    assert.equal(video.volume, normalized * 0.05);
    assert.equal(streams.length, 1);
  }
});

test('選單不再提供備用音量；精確輸入播放音量不改目標響度或解除靜音', () => {
  for (const input of ['47', '', null, '7%', 'Infinity']) {
    const env = createEnvironment({ targetLufs: -16, muted: true, volume: 30 }, { promptResult: input });
    const video = new env.FakeVideoElement();
    env.addCurrentVideo(video);
    env.dispatchDocument('playing', { target: video });
    assert.equal(env.menuRegistrations.length, 4);
    assert.doesNotMatch(env.menuRegistrations.map(row => row.label).join(), /備用音量/);
    env.wheel(video, { deltaY: 100 });
    env.menu(/播放音量/).callback();
    assert.deepEqual(env.promptDefaults, [95]);
    env.dispatchWindow('pagehide', { persisted: false });
    assert.deepEqual(env.settingsWrites, [{ targetLufs: -16, masterVolume: input === '47' ? 47 : 95, muted: true }]);
    assert.equal(video.muted, true);
    assert.equal(env.timers.size, 0);
  }
});

test('量測失效時保留目前音量，逐步淡入且採用淡入期間更新的播放音量', async () => {
  const audio = createAudioRig();
  const env = createEnvironment({ masterVolume: 60 }, { audio });
  const video = new env.FakeVideoElement();
  video.paused = false;
  env.addCurrentVideo(video);
  const streams = audio.prepare(video);
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  playTone(streams[0], 1, -6);
  const measured = video.volume;
  assert.ok(Math.abs(measured - 0.398 * 0.6) < 0.004);
  streams[0].audio.onended();
  assert.equal(video.volume, measured, '失效時不可直接跳到未調整音量');
  env.advanceTime(150);
  assert.ok(video.volume > measured && video.volume < 0.6);
  env.wheel(video, { deltaY: 100 });
  assert.match(env.body.textContent, /55%.*未套用響度調整/);
  env.advanceTime(150);
  assert.equal(video.volume, 0.55);
  assert.equal(video.muted, false);
  assert.equal(streams.length, 1);
});

test('偵錯面板更新量測、淡入和直通音量，關閉或離頁即清除', async () => {
  const audio = createAudioRig();
  const env = createEnvironment({ masterVolume: 60 }, { audio });
  const idle = new env.FakeVideoElement();
  const video = new env.FakeVideoElement();
  video.paused = false;
  env.addCurrentVideo(idle);
  env.addCurrentVideo(video);
  const streams = audio.prepare(video);
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  assert.doesNotMatch(env.body.textContent, /音量偵錯/);

  const shortcut = env.muteShortcut({ code: 'KeyD', altKey: true });
  assert.equal(shortcut.stopped, undefined);
  assert.doesNotMatch(env.body.textContent, /音量偵錯/);
  env.menu(/^開啟音量偵錯$/).callback();
  assert.match(env.body.textContent, /播放設定：60% · 目標：-14 LUFS\n狀態：起播淡入中 · 等待量測\n實際音量：2\.0%/);
  env.advanceTime(350);
  const startupVolume = video.volume;
  assert.ok(startupVolume > 0.02 && startupVolume < 0.239);
  playTone(streams[0], 0.41, -6);
  const firstVolume = video.volume;
  assert.ok(firstVolume > startupVolume && firstVolume < 0.239);
  env.advanceTime(100);
  assert.equal(video.volume, firstVolume, '開始正規化後不再沿用起播淡入計時器');
  assert.match(env.body.textContent, /狀態：自動調整淡入中/);
  playTone(streams[0], 0.1, -6);
  assert.ok(video.volume > firstVolume && video.volume < 0.2);
  playTone(streams[0], 0.3, -6);
  env.advanceTime(100);
  assert.match(env.body.textContent, /狀態：自動調整中\n實際音量：23\.9%/);
  assert.match(env.body.textContent, /最近量測：-6\.0 LUFS/);

  streams[0].audio.onended();
  env.advanceTime(100);
  assert.match(env.body.textContent, /狀態：直通淡入中/);
  env.advanceTime(300);
  assert.match(env.body.textContent, /狀態：直通（無法量測）\n實際音量：60\.0% · 未靜音/);

  env.dispatchWindow('pagehide', { persisted: true });
  assert.doesNotMatch(env.body.textContent, /音量偵錯/);
  assert.equal(env.timers.size, 0);
  env.dispatchWindow('pageshow', { persisted: true });
  assert.match(env.body.textContent, /音量偵錯/);
  env.menu(/關閉音量偵錯/).callback();
  assert.doesNotMatch(env.body.textContent, /音量偵錯/);
  assert.equal(env.timers.size, 0);
});

test('已開啟的偵錯面板自動顯示，沒有可見影片時也可從選單關閉', () => {
  const env = createEnvironment({}, { debugEnabled: true });
  assert.match(env.body.textContent, /沒有可見影片/);
  env.menu(/關閉音量偵錯/).callback();
  assert.equal(env.body.children.length, 0);
  assert.equal(env.timers.size, 0);
});

test('換源取消舊的淡入，新來源立即以低音量開始量測', async () => {
  const audio = createAudioRig();
  const env = createEnvironment({ masterVolume: 50 }, { audio });
  const video = new env.FakeVideoElement();
  video.paused = false;
  env.dispatchDocument('playing', { target: video });
  assert.ok(video.volume > 0 && video.volume < 0.05);
  env.advanceTime(150);
  assert.ok(video.volume > 0.25 && video.volume < 0.5);
  env.dispatchDocument('emptied', { target: video });
  const streams = audio.prepare(video);
  env.dispatchDocument('loadedmetadata', { target: video });
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  env.advanceTime(300);
  assert.ok(video.volume > 0 && video.volume < 0.15);
  playTone(streams[0], 1, -6);
  assert.ok(Math.abs(video.volume - 0.398 * 0.5) < 0.004);
});

test('連續跳轉保留目前增益，每次只用新片段的樣本重新量測', async () => {
  const audio = createAudioRig();
  const env = createEnvironment({}, { audio, debugEnabled: true });
  const video = new env.FakeVideoElement();
  const streams = audio.prepare(video);
  video.paused = false;
  env.addCurrentVideo(video);
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  playTone(streams[0], 3, -12);
  const before = video.volume;
  assert.ok(Math.abs(before - 0.794) < 0.004);

  video.seeking = true;
  env.dispatchDocument('waiting', { target: video });
  env.dispatchDocument('seeking', { target: video });
  assert.equal(streams[0].audio.readyState, 'ended');
  assert.equal(video.volume, before);
  env.advanceTime(100);
  assert.match(env.body.textContent, /跳轉中 · 保留增益/);

  video.seeking = false;
  env.dispatchDocument('seeked', { target: video });
  await settleAudio();
  playTone(streams[1], 0.2, 0);
  assert.equal(video.volume, before);
  video.seeking = true;
  env.dispatchDocument('seeking', { target: video });
  video.seeking = false;
  env.dispatchDocument('seeked', { target: video });
  await settleAudio();
  env.advanceTime(100);
  assert.match(env.body.textContent, /重新量測中 · 保留增益/);
  playTone(streams[2], 0.3, -6);
  assert.equal(video.volume, before);
  playTone(streams[2], 0.11, -6);
  assert.ok(video.volume < before - 0.1 && video.volume > 0.398);
  playTone(streams[2], 1, -6);
  assert.ok(Math.abs(video.volume - 0.398) < 0.004);
});

test('跳轉中換源時捨棄保留的增益，新影片重新淡入', async () => {
  const audio = createAudioRig();
  const env = createEnvironment({}, { audio });
  const video = new env.FakeVideoElement();
  const streams = audio.prepare(video);
  video.paused = false;
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  playTone(streams[0], 1, -6);
  video.seeking = true;
  env.dispatchDocument('seeking', { target: video });
  env.changeSrc(video, 'https://example.com/next.mp4');
  env.dispatchDocument('emptied', { target: video });
  assert.equal(video.volume, 0);

  video.seeking = false;
  env.dispatchDocument('loadedmetadata', { target: video });
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  assert.ok(video.volume > 0 && video.volume < 0.05);
  playTone(streams[1], 1, -12);
  assert.ok(Math.abs(video.volume - 0.794) < 0.004);
});

test('首筆量測較低時從當下音量平順下調，途中失效則從當下音量淡入直通', async () => {
  const audio = createAudioRig();
  const env = createEnvironment({}, { audio });
  const video = new env.FakeVideoElement();
  video.paused = false;
  const streams = audio.prepare(video);
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  env.advanceTime(1000);
  const before = video.volume;
  playTone(streams[0], 0.41, -6);
  const measured = video.volume;
  assert.ok(measured < before && measured > 0.4);
  streams[0].audio.onended();
  assert.equal(video.volume, measured);
  env.advanceTime(150);
  assert.ok(video.volume > measured && video.volume < 1);
  env.advanceTime(150);
  assert.equal(video.volume, 1);
});

test('目標響度選單預設 -14 LUFS，輸入限制在 -30～-10，不改播放音量或靜音', () => {
  for (const [input, limit] of [['-5', -10], ['-35', -30]]) {
    const env = createEnvironment({ masterVolume: 60, muted: true }, { promptResult: input });
    env.menu(/目標響度/).callback();
    assert.deepEqual(env.promptDefaults, [-14]);
    assert.deepEqual(env.settingsWrites, [{ masterVolume: 60, muted: true, targetLufs: limit }]);
  }
  for (const invalid of ['', 'abc', '-20dB', null]) {
    const env = createEnvironment({}, { promptResult: invalid });
    env.menu(/目標響度/).callback();
    assert.deepEqual(env.settingsWrites, []);
  }
});

test('BS.1770 校準：997 Hz 單聲道、反相立體聲、高頻加權、LFE 排除及環繞權重', async () => {
  const audio = createAudioRig();
  const env = createEnvironment({ targetLufs: -24 }, { audio });
  const video = new env.FakeVideoElement();
  const captures = audio.prepare(video);
  video.paused = false;
  for (const [hz, channels, expected] of [
    [997, [1], -15.01],
    [1000, [1, -1], -12],
    [10000, [1, 1], -8.7],
    [1000, [1, 1, 0, 1, 0, 0], -12],
    [1000, [0, 0, 0, 0, 1, 1], -10.5],
  ]) {
    env.dispatchDocument('playing', { target: video });
    await settleAudio();
    const stream = captures.at(-1);
    playTone(stream, 0.3, -12, hz, channels);
    assert.ok(video.volume > 0 && video.volume < 0.1, '有足夠樣本前維持低音量');
    playTone(stream, 1.2, -12, hz, channels);
    const output = expected + 20 * Math.log10(video.volume);
    assert.ok(Math.abs(output + 24) < 0.12, `${hz} Hz ${channels}: ${output} LUFS`);
    env.dispatchDocument('emptied', { target: video });
  }
  assert.equal(env.settingsWrites.length, 0);
});

test('3 秒響度抑制短暫安靜後的回升，400ms 響度壓低突增，靜音不放大且增益不超過原聲', async () => {
  const audio = createAudioRig();
  const env = createEnvironment({ targetLufs: -18 }, { audio, simulateMediaEvents: true });
  const video = new env.FakeVideoElement();
  video.paused = false;
  env.addCurrentVideo(video);
  const streams = audio.prepare(video);
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  const stream = streams[0];
  playTone(stream, 3, -6);
  env.flushMediaEvents();
  assert.ok(Math.abs(video.volume - 0.2512) < 0.004);
  playTone(stream, 1, -30);
  assert.ok(video.volume > 0.25 && video.volume < 0.28, '短期窗仍保留兩秒大聲片段');
  const beforeSilence = video.volume;
  playTone(stream, 3, -Infinity);
  assert.ok(video.volume <= beforeSilence, '不在停頓時拉高音量');
  playTone(stream, 0.5, -30);
  assert.ok(video.volume < 0.5, '放大方向必須平滑');
  playTone(stream, 14, -30);
  assert.ok(video.volume <= 1 && video.volume > 0.99);
  playTone(stream, 0.5, -6);
  assert.ok(video.volume < 0.34, '短時間突增不能等完整 3 秒才壓低');
  env.wheel(video, { deltaY: 100 });
  assert.match(env.body.textContent, /95%.*調整中/);
  env.advanceTime(300);
  assert.ok(video.volume < 0.34, '保存播放音量不應重設正在調整的增益');
  playTone(stream, 1, -6);
  assert.ok(Math.abs(video.volume - 0.2512 * 0.95) < 0.004);
  assert.deepEqual(env.settingsWrites, [{ targetLufs: -18, masterVolume: 95, muted: false }]);
});

test('無法量測時淡入設定音量並釋放捕獲資源', async () => {
  for (const reason of ['unsupported', 'protected', 'denied', 'silent', 'blocked', 'timeout', 'zero samples', 'suspended', 'processorerror']) {
    const audio = createAudioRig({ blockModule: reason === 'blocked', suspended: reason === 'suspended' });
    const env = createEnvironment({ masterVolume: 45 }, { audio });
    const video = new env.FakeVideoElement();
    const captures = reason === 'unsupported' ? [] : audio.prepare(video, {
      denied: reason === 'denied', silent: reason === 'silent',
    });
    if (reason === 'protected') video.mediaKeys = {};
    video.paused = false;
    env.dispatchDocument('playing', { target: video });
    await settleAudio();
    assert.ok(video.volume > 0 && video.volume < 0.45, reason);
    if (reason === 'processorerror') captures[0].node.onprocessorerror();
    if (reason === 'zero samples') playTone(captures[0], 3, -Infinity);
    if (['timeout', 'zero samples', 'suspended'].includes(reason)) {
      env.advanceTime(2999);
      assert.equal(video.volume, 0.45, reason);
      assert.equal(audio.contexts.length, 1, reason);
      assert.notEqual(audio.contexts[0].state, 'closed', reason);
      env.advanceTime(1);
    } else {
      env.advanceTime(150);
      assert.ok(video.volume > 0 && video.volume < 0.45, reason);
      env.advanceTime(150);
    }
    assert.equal(video.volume, 0.45, reason);
    assert.equal(video.muted, false, reason);
    assert.ok(audio.contexts.every(context => context.state === 'closed'), reason);
    assert.ok(captures.every(s => s.getTracks().every(t => t.readyState === 'ended')), reason);
    assert.equal(audio.modules.size, 0);
  }
});

test('只量測播放中影片，靜音、暫停、換源、移除及 bfcache 釋放資源並拒絕舊回呼', async () => {
  const audio = createAudioRig();
  const env = createEnvironment({}, { audio });
  const video = new env.FakeVideoElement();
  const idle = new env.FakeVideoElement();
  const streams = audio.prepare(video);
  const idleStreams = audio.prepare(idle);
  env.addCurrentVideo(video);
  env.addCurrentVideo(idle);
  video.paused = false;
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  assert.equal(idleStreams.length, 0);
  assert.equal(streams[0].picture.readyState, 'ended');
  playTone(streams[0], 1.2, -6);
  assert.ok(Math.abs(video.volume - 0.398) < 0.004);
  const stale = streams[0].node.port.onmessage;
  env.menu(/未靜音/).callback();
  assert.equal(video.muted, true);
  stale({ data: 1 });
  assert.equal(video.volume, 0);
  assert.equal(streams[0].audio.readyState, 'ended');
  for (const kind of ['audio', 'video']) {
    const extra = streams[0].replaceSource(kind);
    assert.equal(extra.readyState, 'ended', '停用後瀏覽器在舊擷取串流新增的軌道也要停止');
    assert.ok(!streams[0].getTracks().includes(extra));
  }
  video.srcObject = { getTracks: () => [] };
  const liveTrack = streams[0].replaceSource('audio');
  assert.equal(liveTrack.readyState, 'live', '舊串流不可停止換源後網站自行提供的直播軌');
  assert.ok(!streams[0].getTracks().includes(liveTrack));
  video.srcObject = null;
  env.menu(/已靜音/).callback();
  video.paused = true;
  env.dispatchDocument('pause', { target: video });
  await settleAudio();
  assert.ok(audio.contexts.every(context => context.state === 'closed'));
  video.paused = false;
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  const second = streams.at(-1);
  env.dispatchDocument('loadedmetadata', { target: video });
  assert.equal(second.audio.readyState, 'ended');
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  env.dispatchWindow('pagehide', { persisted: true });
  assert.equal(streams.at(-1).audio.readyState, 'ended');
  env.dispatchWindow('pageshow', { persisted: true });
  await settleAudio();
  assert.equal(streams.at(-1).audio.readyState, 'live');
  video.isConnected = false;
  env.observers[0].emit([{ addedNodes: [], removedNodes: [video] }]);
  assert.equal(streams.at(-1).audio.readyState, 'ended');
  env.dispatchWindow('pagehide', { persisted: false });
  assert.ok(audio.contexts.every(context => context.state === 'closed'));
  assert.equal(env.timers.size, 0);
});

test('讀取器中途不再傳回樣本時，淡入播放音量且不等待下一個播放事件', async () => {
  const audio = createAudioRig();
  const env = createEnvironment({ masterVolume: 70 }, { audio });
  const video = new env.FakeVideoElement();
  const streams = audio.prepare(video);
  video.paused = false;
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  playTone(streams[0], 1, -6);
  assert.ok(Math.abs(video.volume - 0.398 * 0.7) < 0.004);
  env.advanceTime(6300);
  assert.equal(video.volume, 0.7);
  assert.equal(streams[0].audio.readyState, 'ended');
  assert.equal(env.timers.size, 0);
});

test('直播串流只釋放音軌副本；量測中斷時淡入，不關閉網站的原始音軌', async () => {
  const audio = createAudioRig();
  const env = createEnvironment({ masterVolume: 90 }, { audio });
  const video = new env.FakeVideoElement();
  const copy = { readyState: 'live', stop() { this.readyState = 'ended'; } };
  const original = { ...copy, clone() { return copy; } };
  video.srcObject = { getAudioTracks: () => [original] };
  video.paused = false;
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  const context = audio.contexts[0];
  playTone(context.stream, 1, -6);
  assert.ok(Math.abs(video.volume - 0.398 * 0.9) < 0.004);
  context.state = 'suspended';
  context.onstatechange();
  env.advanceTime(300);
  assert.equal(video.volume, 0.9);
  assert.equal(original.readyState, 'live');
  assert.equal(copy.readyState, 'ended');
});

test('瀏覽器暫停 AudioContext 時等可信操作，兩支播放影片獨立調整且不重複建立工作', async () => {
  const audio = createAudioRig({ suspended: true });
  const env = createEnvironment({}, { audio });
  const videos = [new env.FakeVideoElement(), new env.FakeVideoElement()];
  const streams = videos.map(video => audio.prepare(video));
  for (const video of videos) {
    video.paused = false;
    env.dispatchDocument('playing', { target: video });
    env.dispatchDocument('playing', { target: video });
  }
  await settleAudio();
  env.dispatchDocument('keydown', { isTrusted: false });
  assert.equal(audio.contexts[0].state, 'suspended');
  env.dispatchDocument('pointerdown', { isTrusted: true });
  await settleAudio();
  assert.equal(audio.contexts.length, 1);
  assert.deepEqual(streams.map(group => group.length), [1, 1]);
  playTone(streams[0][0], 1, -6);
  playTone(streams[1][0], 1, -12);
  assert.ok(Math.abs(videos[0].volume - 0.398) < 0.004);
  assert.ok(Math.abs(videos[1].volume - 0.794) < 0.004);
  env.dispatchWindow('pagehide', { persisted: false });
  assert.equal(audio.contexts[0].state, 'closed');
  assert.ok(streams.every(group => group[0].audio.readyState === 'ended'));
});

test('X 的原生音訊幀與禁止 Worklet 的頁面共用響度校準，換源後不再套用舊幀', async () => {
  for (const [hostname, sampleRate] of [['x.com', 44100], ['www.facebook.com', 48000]]) {
    const audio = createAudioRig({ blockModule: true });
    let frames;
    let released = 0;
    audio.api.MediaStreamTrackProcessor = class {
      constructor() {
        this.readable = new ReadableStream({ start(controller) { frames = controller; } });
      }
    };
    const env = createEnvironment({}, { audio, hostname });
    const video = new env.FakeVideoElement();
    const captures = audio.prepare(video);
    video.paused = false;
    env.dispatchDocument('playing', { target: video });
    await settleAudio();
    const numberOfFrames = sampleRate / 50;
    for (let i = 0; i < 60; i++) {
      frames.enqueue({
        sampleRate, numberOfChannels: 2, numberOfFrames,
        copyTo(buffer, { planeIndex }) {
          const peak = (planeIndex ? -1 : 1) * 10 ** (-12 / 20);
          for (let j = 0; j < numberOfFrames; j++) {
            buffer[j] = peak * Math.sin(2 * Math.PI * j * 1000 / sampleRate);
          }
        },
        close() { released++; },
      });
    }
    await settleAudio();
    assert.ok(Math.abs(20 * Math.log10(video.volume) + 2) < 0.12, `${hostname} ${sampleRate} Hz`);
    assert.equal(released, 60);
    assert.equal(audio.modules.size, 0);
    env.dispatchDocument('emptied', { target: video });
    await settleAudio();
    assert.equal(video.volume, 0);
    assert.equal(captures[0].audio.readyState, 'ended');
    assert.equal(frames.desiredSize, 0);
    assert.equal(env.settingsWrites.length, 0);
  }
});

test('X 不允許 Worklet 且瀏覽器沒有音訊幀 API 時，仍能量測反相立體聲並調整播放音量', async () => {
  const audio = createAudioRig({ blockModule: true, suspended: true });
  const env = createEnvironment({}, { audio, hostname: 'x.com' });
  const video = new env.FakeVideoElement();
  const streams = audio.prepare(video);
  env.addCurrentVideo(video);
  video.paused = false;
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  assert.equal(streams.length, 0, '瀏覽器尚未允許音訊前不擷取');
  env.dispatchDocument('pointerdown', { isTrusted: true });
  await settleAudio();
  assert.equal(streams.length, 1);
  const stream = streams[0];
  playTone(stream, 1, -6, 1000, [1, -1]);
  assert.ok(Math.abs(video.volume - 0.398) < 0.004);
  env.wheel(video, { deltaY: 100 });
  assert.match(env.body.textContent, /95%.*自動調整中/);
  playTone(stream, 1, -6, 1000, [1, -1]);
  assert.ok(Math.abs(video.volume - 0.398 * 0.95) < 0.004);
  env.advanceTime(300);
  assert.deepEqual(env.getSavedSettings(), { masterVolume: 95, muted: false, targetLufs: -14 });

  env.dispatchDocument('emptied', { target: video });
  assert.equal(video.volume, 0);
  assert.equal(stream.node.onaudioprocess, null);
  assert.equal(stream.disconnected, true);
  assert.equal(stream.audio.readyState, 'ended');
  assert.equal(audio.contexts[0].state, 'closed');

  env.dispatchDocument('playing', { target: video });
  env.dispatchDocument('keydown', { isTrusted: true });
  await settleAudio();
  playTone(streams[1], 1, -6, 1000, [1]);
  assert.ok(Math.abs(video.volume - 0.562 * 0.95) < 0.004, '聲道數不明時不得將單聲道音量計入兩次');
});

test('X 同來源暫停再播放時恢復量測，但不重複解除平台靜音', async () => {
  const audio = createAudioRig();
  const env = createEnvironment({}, { audio, hostname: 'x.com' });
  const video = new env.FakeVideoElement();
  const streams = audio.prepare(video);
  video.paused = false;
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  playTone(streams[0], 1, -6);
  const priorGain = video.volume;
  video.paused = true;
  env.dispatchDocument('pause', { target: video });
  assert.equal(streams[0].audio.readyState, 'ended');

  video.paused = false;
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  assert.equal(video.volume, priorGain);
  playTone(streams[1], 1, -12);
  assert.ok(video.volume > priorGain && video.volume < 0.794);
  video.muted = true;
  env.dispatchDocument('volumechange', { target: video });
  env.dispatchDocument('playing', { target: video });
  assert.equal(video.muted, true);
  assert.equal(streams[1].audio.readyState, 'ended');
});

test('自動響度保留 X 同來源重入守衛，平台持續回寫後停止對抗', async () => {
  const audio = createAudioRig();
  const env = createEnvironment({}, {
    audio, hostname: 'x.com', simulateMediaEvents: true, replayPlayingAfterPlatformWrite: true,
  });
  const video = new env.FakeVideoElement();
  const streams = audio.prepare(video);
  video.paused = false;
  video.nativeMuted = true;
  env.dispatchDocument('playing', { target: video });
  await settleAudio();
  playTone(streams[0], 1, -6);
  env.flushMediaEvents(20);
  assert.ok(Math.abs(video.volume - 0.398) < 0.004);
  assert.equal(streams.length, 1);
  env.setPlatformMediaState({ volume: 0.9, muted: true });
  video.volume = 0.7;
  env.flushMediaEvents(20);
  assert.equal(video.muted, true);
  assert.equal(video.volume, 0.9);
  assert.equal(streams[0].audio.readyState, 'ended');
  assert.equal(env.settingsWrites.length, 0);
});
