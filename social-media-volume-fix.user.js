// ==UserScript==
// @name         社群媒體影片音量鎖定
// @namespace    https://chris.taipei
// @version      0.1.8
// @description  自動平衡 Facebook、Instagram、Threads、X 影片響度，可用快捷鍵調整播放音量
// @author       chris1004tw
// @match        https://*.facebook.com/*
// @match        https://*.instagram.com/*
// @match        https://*.threads.com/*
// @match        https://*.x.com/*
// @noframes
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @run-at       document-start
// @updateURL    https://github.com/chris1004tw/userscripts/raw/main/social-media-volume-fix.user.js
// @downloadURL  https://github.com/chris1004tw/userscripts/raw/main/social-media-volume-fix.user.js
// ==/UserScript==
// Co-authored with Claude Opus 4.6 Thinking
// Co-authored with ChatGPT 6.3 Astra Ultra
// 維護索引：README.md「維護索引」
// 原始版本由 ttoan12 開發 (https://github.com/ttoan12/social-network-video-volume-fix)
// 使用方式：影片上 Shift + 滾輪調整播放音量。Shift + M 切換預設靜音。

(function () {
  'use strict';

  try { if (window.self !== window.top) return; } catch { return; }

  // 原生存取器與事件都使用同一個 realm，不覆寫頁面 prototype。
  var browserWindow = window;
  var pageHostname = browserWindow.location.hostname;
  var isXSite = pageHostname === 'x.com' || pageHostname.endsWith('.x.com');
  var isThreadsSite = pageHostname === 'threads.com' || pageHostname.endsWith('.threads.com');
  var isFacebookSite = pageHostname === 'facebook.com' || pageHostname.endsWith('.facebook.com');
  var corsVideos = isThreadsSite || isFacebookSite ? new WeakSet() : null;
  var volDesc = Object.getOwnPropertyDescriptor(browserWindow.HTMLMediaElement.prototype, 'volume');
  var mutDesc = Object.getOwnPropertyDescriptor(browserWindow.HTMLMediaElement.prototype, 'muted');
  if (!volDesc || !mutDesc) return;

  // 設定與滾輪合併保存
  /** @typedef {{masterVolume: number, muted: boolean, targetLufs: number}} VolumeSettings */
  var MIN_LUFS = -30;
  var MAX_LUFS = -10;
  var volumeSaveTimer;
  var currentSettings = getSettings();

  /** @returns {VolumeSettings} 待存欄位優先，其餘沿用最新的跨頁設定。 */
  function getSettings() {
    var saved = GM_getValue('vvf_settings', { muted: false });
    return {
      masterVolume: volumeSaveTimer !== undefined ? currentSettings.masterVolume :
        Number.isFinite(saved.masterVolume) ? clampLevel(saved.masterVolume, false) : 100,
      muted: saved.muted,
      targetLufs: Number.isFinite(saved.targetLufs) ? clampLevel(saved.targetLufs, true) : -14
    };
  }

  /**
   * @param {number} value 滾輪或選單指定的數值。
   * @param {boolean} isTarget 是否為 LUFS 目標。
   * @returns {number} 限制在響度目標或百分比音量的可調範圍內。
   */
  function clampLevel(value, isTarget) {
    return isTarget ? Math.max(MIN_LUFS, Math.min(MAX_LUFS, value)) : Math.max(0, Math.min(100, value));
  }

  /**
   * @param {VolumeSettings} settings 含尚未保存的滾輪操作。
   * @param {boolean} [muteCommand=false] 是否由使用者明確切換靜音，而非讀到其他分頁更新的設定。
   * @returns {void} 寫入設定、同步頁面影片與選單。
   */
  function saveSettings(settings, muteCommand = false) {
    var masterChanged = volumeSaveTimer !== undefined || settings.masterVolume !== currentSettings.masterVolume;
    clearTimeout(volumeSaveTimer);
    volumeSaveTimer = undefined;
    GM_setValue('vvf_settings', settings);
    if (videoScanStopped) return;
    if (muteCommand || settings.muted !== currentSettings.muted) {
      syncToPage(settings, muteCommand);
    } else {
      // 目標由下一筆量測讀取；調整播放音量不重置增益或靜音。
      currentSettings = settings;
      if (masterChanged) document.querySelectorAll('video').forEach(applyPlaybackVolume);
    }
    registerMenu(settings);
  }

  /** @returns {void} 保存最後一次滾輪調整的播放音量。 */
  function flushWheelVolume() {
    if (volumeSaveTimer !== undefined) saveSettings(getSettings());
  }

  // 響度量測：各音訊來源共用 K 加權。
  /**
   * ITU-R BS.1770-5 Annex 1 的 K 加權。用 libebur128 的頻率與 Q 參數做雙線性轉換，
   * 不能將 48 kHz 係數直接套在 44.1 kHz 音軌上。此函式也會載入 AudioWorklet。
   * @param {number} rate PCM 取樣率。
   * @param {(power: number) => void} emit 接收每 100ms 的聲道加權平均功率。
   * @returns {(channels: Float32Array[], length: number) => boolean} 連續處理各聲道的 PCM。
   */
  function createPowerMeter(rate, emit) {
    var k = Math.tan(Math.PI * 1681.974450955533 / rate);
    var q = k / 0.7071752369554196;
    var high = Math.pow(10, 3.999843853973347 / 20);
    var middle = Math.pow(high, 0.4996667741545416);
    var scale = 1 / (1 + q + k * k);
    var b0 = (high + middle * q + k * k) * scale;
    var b1 = 2 * (k * k - high) * scale;
    var b2 = (high - middle * q + k * k) * scale;
    var a1 = 2 * (k * k - 1) * scale;
    var a2 = (1 - q + k * k) * scale;
    k = Math.tan(Math.PI * 38.13547087602444 / rate);
    q = k / 0.5003270373238773;
    scale = 1 / (1 + q + k * k);
    var r1 = 2 * (k * k - 1) * scale;
    var r2 = (1 - q + k * k) * scale;

    var filters = new Float64Array(6 * 4);
    var blockSize = Math.round(rate / 10);
    var frames = 0;
    var energy = 0;
    return function (channels, length) {
      if (channels.length > 6) {
        emit(NaN);
        return false;
      }
      var offset = 0;
      while (offset < length) {
        var end = Math.min(length, offset + blockSize - frames);
        for (var c = 0; c < channels.length; c++) {
          // Web Audio：5.1 的第 4 聲道是 LFE；四聲道及 5.0／5.1 最後兩聲道為環繞。
          if (channels.length === 6 && c === 3) continue;
          var surround = channels.length >= 4 && c >= channels.length - 2;
          var samples = channels[c];
          var index = c * 4;
          var s1 = filters[index], s2 = filters[index + 1];
          var h1 = filters[index + 2], h2 = filters[index + 3];
          var power = 0;
          for (var i = offset; i < end; i++) {
            var x = samples[i];
            var shelf = b0 * x + s1;
            s1 = b1 * x - a1 * shelf + s2;
            s2 = b2 * x - a2 * shelf;
            var y = shelf + h1;
            h1 = -2 * shelf - r1 * y + h2;
            h2 = shelf - r2 * y;
            power += y * y;
          }
          filters[index] = s1;
          filters[index + 1] = s2;
          filters[index + 2] = h1;
          filters[index + 3] = h2;
          energy += power * (surround ? 1.41 : 1);
        }
        frames += end - offset;
        offset = end;
        if (frames === blockSize) {
          emit(energy / blockSize);
          frames = energy = 0;
        }
      }
      return true;
    };
  }

  /** @returns {void} 註冊無輸出的處理器，只送回功率。 */
  function registerLoudnessProcessor() {
    registerProcessor('vvf-lufs', class extends AudioWorkletProcessor {
      constructor() {
        super();
        this.measure = createPowerMeter(sampleRate, power => this.port.postMessage(power));
      }
      process(inputs) {
        var channels = inputs[0];
        return channels.length > 0 && this.measure(channels, channels[0].length);
      }
    });
  }

  /**
   * @param {object} meter 由瀏覽器提供音訊幀的播放工作。
   * @returns {Promise<void>} 音軌結束或被取消時完成，每次處理後立即釋放 AudioData。
   */
  async function readAudioFrames(meter) {
    var processor = new browserWindow.MediaStreamTrackProcessor({ track: meter.track });
    var reader = meter.reader = processor.readable.getReader();
    var channels = [];
    var copy = { format: 'f32-planar', planeIndex: 0 };
    var rate, measure;
    try {
      while (true) {
        var { done, value: frame } = await reader.read();
        if (done) return;
        try {
          var { numberOfChannels, numberOfFrames, sampleRate } = frame;
          if (meters.get(meter.video) !== meter || numberOfChannels > 6) return;
          if (rate !== sampleRate || channels.length !== numberOfChannels) {
            rate = sampleRate;
            measure = createPowerMeter(rate, power => adjustLoudness(meter, power));
            meter.count = 0;
            channels.length = numberOfChannels;
          }
          for (var i = 0; i < numberOfChannels; i++) {
            if (!channels[i] || channels[i].length < numberOfFrames) channels[i] = new Float32Array(numberOfFrames);
            copy.planeIndex = i;
            frame.copyTo(channels[i], copy);
          }
          measure(channels, numberOfFrames);
        } finally {
          frame.close();
        }
      }
    } finally {
      meter.reader = null;
      reader.releaseLock();
    }
  }

  /**
   * @param {object} meter 只讀取音軌副本的量測工作。
   * @param {AudioContext} context 已啟動的共用環境。
   * @returns {void} X 禁止 blob Worklet 且沒有原生音訊幀時，透過無輸出的緩衝區量測。
   */
  function readAudioBuffers(meter, context) {
    // Gecko 的擷取音軌未必回報聲道數；discrete 避免把單聲道複製兩次而高估 3 LU。
    var count = meter.track.getSettings?.().channelCount || 2;
    if (count > 6) return failMeter(meter);
    var node = meter.bufferNode = context.createScriptProcessor(4096, count, 0);
    node.channelInterpretation = 'discrete';
    // Gecko 的 Xray 包裝禁止逐筆讀取頁面 TypedArray，改用腳本自己的可重用緩衝區。
    var channels = Array.from({ length: count }, () => new Float32Array(node.bufferSize));
    var measure = createPowerMeter(context.sampleRate, power => adjustLoudness(meter, power));
    node.onaudioprocess = function ({ inputBuffer }) {
      for (var i = 0; i < count; i++) inputBuffer.copyFromChannel(channels[i], i);
      measure(channels, inputBuffer.length);
    };
    meter.source.connect(node);
  }

  /** @type {Map<HTMLVideoElement, object>} 只強引用正在啟動或量測的播放工作。 */
  var meters = new Map();
  /** @type {WeakMap<HTMLVideoElement, number>} 同一來源暫停量測時保留的播放增益。 */
  var heldGains = new WeakMap();
  /** @type {WeakMap<HTMLVideoElement, number>} 無法量測的來源及其直通增益。 */
  var directGains = new WeakMap();
  /** @type {Map<HTMLVideoElement, number>} 正在淡入的影片及下一格計時器。 */
  var directRamps = new Map();
  var MEASUREMENT_TIMEOUT_MS = 3000;
  var NORMALIZE_FADE_BLOCKS = 4;
  var RAMP_STEPS = 6;
  var RAMP_STEP_MS = 50;
  var STARTUP_RAMP_STEPS = 30;
  var audioEngine;
  var processorBlob;
  // X 禁止載入 blob Worklet。優先使用原生音訊幀，沒有此 API 時保留 Web Audio 路徑。
  var useAudioFrames = !browserWindow.AudioContext ||
    (isXSite ? !!browserWindow.MediaStreamTrackProcessor : !browserWindow.AudioWorkletNode);
  var pageHidden = false;
  var ATTACK = 1 - Math.exp(-0.1 / 0.1);
  var RELEASE = 1 - Math.exp(-0.1 / 2);

  /**
   * @param {HTMLVideoElement} video 目前播放器。
   * @returns {boolean} 只量測仍連線、播放中且未靜音的影片。
   */
  function canPlayAudio(video) {
    return !pageHidden && !currentSettings.muted &&
      video.isConnected && !video.paused && !video.ended && !video.seeking &&
      video.readyState >= 3 && !mutDesc.get.call(video);
  }

  /**
   * @param {object} engine 共用的量測環境。
   * @returns {void} 模組完成、失敗或最後一支影片離開時釋放暫存 URL。
   */
  function releaseModule(engine) {
    if (engine.url) browserWindow.URL.revokeObjectURL(engine.url);
    engine.url = null;
  }

  /** @returns {void} 最後一支影片離開時釋放共用環境。 */
  function closeAudioEngine() {
    var engine = audioEngine;
    audioEngine = null;
    releaseModule(engine);
    engine.context.onstatechange = null;
    document.removeEventListener('pointerdown', resumeAnalysis, true);
    document.removeEventListener('keydown', resumeAnalysis, true);
    if (engine.context.state !== 'closed') engine.context.close();
  }

  /**
   * @param {HTMLVideoElement} video 結束量測的影片。
   * @param {boolean} [holdGain=false] 暫停量測時保留目前播放增益，以便同一來源恢復播放。
   * @returns {void} 斷開音訊副本；最後一個工作離開時關閉共用 context。
   */
  function stopMeter(video, holdGain) {
    var meter = meters.get(video);
    if (!meter) return;
    if (holdGain && meter.outputGain !== undefined) heldGains.set(video, meter.outputGain);
    meters.delete(video);
    clearTimeout(meter.timer);
    clearTimeout(meter.startupTimer);
    meter.reader?.cancel();
    meter.source?.disconnect();
    if (meter.bufferNode) meter.bufferNode.onaudioprocess = null;
    if (meter.node) {
      meter.node.port.onmessage = meter.node.onprocessorerror = null;
      meter.node.port.close();
    }
    if (meter.track) {
      meter.track.onended = meter.track.onmute = null;
      meter.track.stop();
    }
    if (!meters.size && audioEngine) closeAudioEngine();
  }

  /**
   * @param {object} meter 失敗的工作；舊來源的延遲回呼不能停止新工作。
   * @returns {void} 保留目前增益，轉為直通淡入，不重試失敗的來源。
   */
  function failMeter(meter) {
    var video = meter.video;
    if (meters.get(video) !== meter) return;
    if (video.seeking) return stopMeter(video, true);
    directGains.set(video, meter.outputGain ?? 0);
    stopMeter(video);
    rampDirectGain(video);
  }

  /** @param {HTMLVideoElement} video 要暫停淡入的影片。 @returns {void} 保留目前的直通增益。 */
  function stopDirectRamp(video) {
    clearTimeout(directRamps.get(video));
    directRamps.delete(video);
  }

  /** @param {HTMLVideoElement} video 無法量測的影片。 @returns {void} 從目前增益淡入到播放音量。 */
  function rampDirectGain(video) {
    var start = directGains.get(video);
    if (start === 1 || directRamps.has(video) || !canPlayAudio(video)) return;
    var step = 0;
    /** @returns {void} 更新淡入增益，仍以最新播放音量為上限。 */
    function tick() {
      if (!canPlayAudio(video)) return stopDirectRamp(video);
      step++;
      directGains.set(video, step === RAMP_STEPS ? 1 : start + (1 - start) * step / RAMP_STEPS);
      applyPlaybackVolume(video);
      if (step === RAMP_STEPS) directRamps.delete(video);
      else directRamps.set(video, setTimeout(tick, RAMP_STEP_MS));
    }
    directRamps.set(video, setTimeout(tick, RAMP_STEP_MS));
  }

  /** @param {object} meter 剛開始播放的量測工作。 @returns {void} 從播放開始淡入，不等待樣本。 */
  function rampStartupGain(meter) {
    var video = meter.video;
    var step = 1;
    /** @returns {void} 逐步提高音量；取得量測結果後由正式增益接手。 */
    function tick() {
      if (!canPlayAudio(video)) return stopMeter(video, true);
      meter.outputGain = step / STARTUP_RAMP_STEPS;
      applyPlaybackVolume(video);
      if (step++ < STARTUP_RAMP_STEPS) meter.startupTimer = setTimeout(tick, RAMP_STEP_MS);
    }
    tick();
  }

  /**
   * @param {object} meter 影片本身的 30 個功率區塊。
   * @param {number} power 已 K 加權的 100ms 平均功率。
   * @returns {void} 用短期響度平衡段落、瞬時響度抑制突增，僅寫原生音量。
   */
  function adjustLoudness(meter, power) {
    var video = meter.video;
    if (meters.get(video) !== meter) return;
    if (!canPlayAudio(video)) return stopMeter(video, true);
    if (!Number.isFinite(power) || power < 0) return failMeter(meter);
    // 每 100ms 換掉最舊區塊；取樣率或聲道改變時 count 歸零，不能混入舊資料。
    var blocks = meter.blocks;
    var index = meter.count % 30;
    if (meter.count === 0) meter.powerSum = 0;
    if (meter.count >= 30) meter.powerSum -= blocks[index];
    meter.powerSum += power;
    blocks[index] = power;
    meter.count++;
    // 響度窗本身不設閘門。最新區塊接近靜音時暫停增益控制，避免拉高底噪。
    if (meter.count < 4 || power < 1e-6) return;
    var momentary = (power + blocks[(index + 29) % 30] +
      blocks[(index + 28) % 30] + blocks[(index + 27) % 30]) / 4;
    var shortTerm = meter.count >= 30 ? meter.powerSum / 30 : 0;
    var lufs = -0.691 + 10 * Math.log10(Math.max(momentary, shortTerm));
    meter.lufs = lufs;
    var gainDb = Math.max(-24, Math.min(0, currentSettings.targetLufs - lufs));
    var target = Math.pow(10, gainDb / 20);
    var previous = meter.gain ?? target;
    var delta = target - previous;
    var next = Math.abs(delta) < 0.001 ? target : previous + delta * (delta < 0 ? ATTACK : RELEASE);
    // 從目前聽到的音量銜接首筆量測，不能重設到零或直接跳到正規化音量。
    if (meter.gain === undefined) {
      clearTimeout(meter.startupTimer);
      meter.fadeFrom = meter.outputGain;
      meter.fadeBlocks = 0;
    }
    if (meter.fadeBlocks < NORMALIZE_FADE_BLOCKS) {
      var progress = ++meter.fadeBlocks / NORMALIZE_FADE_BLOCKS;
      meter.outputGain = progress === 1 ? next : meter.fadeFrom + (next - meter.fadeFrom) * progress;
    } else {
      if (Math.abs(next - previous) < 0.0001) return;
      meter.outputGain = next;
    }
    meter.gain = next;
    applyPlaybackVolume(video);
  }

  /**
   * Chromium 換源時，即使舊 captureStream 的軌道都已停止，仍可能自動新增軌道。
   * 只保留最初選定的副本；若新來源是網站的 MediaStream，僅從副本移除，不停止原軌。
   * @param {HTMLVideoElement} video 被重用的播放器。
   * @param {MediaStreamTrackEvent} event 舊擷取串流收到的新增軌道。
   * @returns {void} 不讓舊串流在停用或換片後繼續擷取。
   */
  function discardAddedTrack(video, event) {
    if (event.track === meters.get(video)?.track) return;
    event.currentTarget.removeTrack(event.track);
    if (!video.srcObject?.getTracks) event.track.stop();
  }

  /**
   * @param {object} meter 已取得共用處理器的工作。
   * @returns {void} 只讀取音軌副本，絕不接管原始播放或停止原始串流。
   */
  function connectMeter(meter) {
    var video = meter.video;
    if (meter.track) return;
    if (!canPlayAudio(video)) return stopMeter(video, true);
    try {
      var original = video.srcObject;
      var live = !!original?.getAudioTracks;
      var stream = live ? original : video.captureStream();
      if (!live) {
        stream.onaddtrack = discardAddedTrack.bind(null, video);
        stream.getVideoTracks().forEach(track => track.stop());
      }
      // 多條音軌時無法判斷網站實際播放哪一條。直播僅操作副本。
      var tracks = stream.getAudioTracks();
      if (tracks.length !== 1) {
        if (!live) tracks.forEach(track => track.stop());
        return failMeter(meter);
      }
      meter.track = live ? tracks[0].clone() : tracks[0];
      if (meter.track.readyState === 'ended') return failMeter(meter);
      meter.blocks = new Float64Array(30);
      meter.count = 0;
      var failed = failMeter.bind(null, meter);
      meter.track.onended = meter.track.onmute = failed;
      if (useAudioFrames) {
        readAudioFrames(meter).then(failed, failed);
        return;
      }
      var context = audioEngine.context;
      if (live) stream = new browserWindow.MediaStream([meter.track]);
      meter.source = context.createMediaStreamSource(stream);
      if (audioEngine.useBuffers) return readAudioBuffers(meter, context);
      meter.node = new browserWindow.AudioWorkletNode(context, 'vvf-lufs', { numberOfOutputs: 0 });
      meter.node.onprocessorerror = failed;
      meter.node.port.onmessage = function (event) { adjustLoudness(meter, event.data); };
      meter.source.connect(meter.node);
    } catch (error) {
      // 跨來源、受保護媒體或瀏覽器拒絕 captureStream／Web Audio，原始播放不受影響。
      failMeter(meter);
    }
  }

  /**
   * @param {object} engine 模組或 context 失敗的共用環境。
   * @returns {void} 只結束仍屬於這個環境的工作。
   */
  function failAnalysis(engine) {
    if (audioEngine === engine) meters.forEach(failMeter);
  }

  /**
   * @param {object} engine 無法載入量測模組的環境。
   * @returns {void} 不再嘗試載入被網站拒絕的模組，僅在瀏覽器提供音訊幀時改用本機讀取。
   */
  function handleModuleFailure(engine) {
    if (audioEngine !== engine) return;
    useAudioFrames = true;
    closeAudioEngine();
    if (browserWindow.MediaStreamTrackProcessor) meters.forEach(connectMeter);
    else meters.forEach(failMeter);
  }

  /**
   * @param {Event} event 允許啟動 Web Audio 的真實使用者操作。
   * @returns {void} 自動播放政策暫停量測時，只在使用者操作後要求恢復。
   */
  function resumeAnalysis(event) {
    var engine = audioEngine;
    if (!event.isTrusted || !engine || engine.context.state !== 'suspended') return;
    engine.context.resume().catch(() => failAnalysis(engine));
  }

  /**
   * @param {object} engine 正在載入或等候瀏覽器啟用的共用環境。
   * @returns {void} 模組載入且 context 運作後才取得音訊副本。
   */
  function activateAnalysis(engine) {
    if (audioEngine !== engine) return;
    if (engine.context.state !== 'running') {
      // 尚未啟動可等使用者操作；運作中失去量測則不得沿用先前影片增益。
      if (engine.running || engine.context.state === 'closed') return failAnalysis(engine);
      document.addEventListener('pointerdown', resumeAnalysis, true);
      document.addEventListener('keydown', resumeAnalysis, true);
      return;
    }
    engine.running = true;
    document.removeEventListener('pointerdown', resumeAnalysis, true);
    document.removeEventListener('keydown', resumeAnalysis, true);
    if (engine.ready) meters.forEach(connectMeter);
  }

  /**
   * @param {HTMLVideoElement} video 正在播放的影片。
   * @returns {void} 按需建立音訊幀讀取器或共用的 Web Audio 環境。
   */
  function startMeter(video) {
    if (meters.has(video) || !canPlayAudio(video) ||
        volumeChangeCorrectionStates.get(video)?.correctionBatches >= MAX_CORRECTION_BATCHES_PER_BURST) return;
    if (directGains.has(video)) return rampDirectGain(video);
    var held = heldGains.get(video);
    heldGains.delete(video);
    if ((useAudioFrames && !browserWindow.MediaStreamTrackProcessor) ||
        (!video.captureStream && !video.srcObject?.getAudioTracks) || video.mediaKeys) {
      directGains.set(video, held ?? 1 / STARTUP_RAMP_STEPS);
      applyPlaybackVolume(video);
      return rampDirectGain(video);
    }

    var meter = { video };
    meters.set(video, meter);
    if (held === undefined) {
      rampStartupGain(meter);
    } else {
      // 響度重新取樣，但從中斷前的實際增益開始平滑調整。
      meter.gain = meter.outputGain = held;
      meter.fadeBlocks = NORMALIZE_FADE_BLOCKS;
    }
    var lastCount = 0;
    /** @returns {void} 模組未就緒、取樣停滯或一直沒有有效訊號時，改用直通音量。 */
    function checkProgress() {
      if (!canPlayAudio(video)) return stopMeter(video, true);
      if (meter.lufs === undefined || meter.count === lastCount) return failMeter(meter);
      lastCount = meter.count;
      meter.timer = setTimeout(checkProgress, MEASUREMENT_TIMEOUT_MS);
    }
    meter.timer = setTimeout(checkProgress, MEASUREMENT_TIMEOUT_MS);
    if (useAudioFrames) return connectMeter(meter);
    if (audioEngine) {
      if (audioEngine.ready && audioEngine.running) connectMeter(meter);
      return;
    }
    try {
      var context = new browserWindow.AudioContext({ sinkId: { type: 'none' } });
      var engine = audioEngine = { context, useBuffers: isXSite && !!context.createScriptProcessor };
      context.onstatechange = () => activateAnalysis(engine);
      if (engine.useBuffers) {
        engine.ready = true;
        return activateAnalysis(engine);
      }
      if (!context.audioWorklet) return handleModuleFailure(engine);
      // 模組內容不變；每個 context 仍獨立建立及釋放 URL。
      processorBlob ??= new browserWindow.Blob([
        createPowerMeter.toString(), '\n(', registerLoudnessProcessor.toString(), ')()'
      ], { type: 'text/javascript' });
      engine.url = browserWindow.URL.createObjectURL(processorBlob);
      context.audioWorklet.addModule(engine.url).then(() => {
        if (audioEngine !== engine) return;
        releaseModule(engine);
        engine.ready = true;
        activateAnalysis(engine);
      }, () => handleModuleFailure(engine));
    } catch (error) {
      failMeter(meter);
    }
  }

  // 平台播放與音量同步
  var VOLUMECHANGE_QUIET_MS = 1000;
  var MAX_CORRECTION_BATCHES_PER_BURST = 2;
  var volumeChangeCorrectionStates = new WeakMap();
  var xUnmuteAttemptedVideos = new WeakSet();
  var mediaEvents = ['playing', 'volumechange', 'pause', 'ended', 'emptied', 'loadedmetadata', 'waiting', 'seeking', 'seeked', 'error'];

  /** @param {Node} node 事件或掃描目標。 @returns {boolean} 是否為原生影片元素。 */
  function isVideoElement(node) {
    return node instanceof browserWindow.HTMLVideoElement;
  }

  /** @returns {boolean} 每次按目前路徑辨識 Facebook 限動播放器，排除建立限動等頁面。 */
  function isFacebookStory() {
    return isFacebookSite && /^\/stories\/\d+(?:\/|$)/.test(browserWindow.location.pathname);
  }

  /**
   * @param {string} src 瀏覽器解析的影片網址，可能含 CDN 簽章。
   * @returns {boolean} 僅允許 HTTPS 預設連接埠的 fbcdn.net 子網域及直接 MP4 路徑。
   */
  function isFbcdnMp4(src) {
    if (!src) return false;
    try {
      var url = new URL(src);
      return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
        url.hostname.endsWith('.fbcdn.net') && url.pathname.endsWith('.mp4');
    } catch {
      return false;
    }
  }

  /**
   * @param {HTMLVideoElement} video 新增或更換來源的 Threads 或 Facebook 影片。
   * @returns {void} 在選定來源前要求匿名 CORS，不重寫 src 或重載。換源時只撤銷自己的設定。
   */
  function prepareVideoCors(video) {
    if (!video.isConnected) return;
    var owned = corsVideos.has(video);
    if (owned && video.getAttribute('crossorigin') !== 'anonymous') {
      corsVideos.delete(video);
      return;
    }
    var allowed = isThreadsSite || isFacebookStory();
    if (!owned && (!allowed || video.currentSrc || video.readyState !== 0 || video.hasAttribute('crossorigin'))) return;
    var wanted = allowed && !video.srcObject && isFbcdnMp4(video.src);
    if (wanted === owned) return;
    if (wanted) {
      video.crossOrigin = 'anonymous';
      corsVideos.add(video);
    } else {
      video.removeAttribute('crossorigin');
      corsVideos.delete(video);
    }
  }

  /** @param {number} gain 自動調整或直通增益。 @returns {number} 套用播放音量後的原生音量。 */
  function playbackVolume(gain) {
    return gain * (currentSettings.masterVolume / 100);
  }

  /** @param {HTMLVideoElement} video 頁面影片。 @returns {number} 播放音量套用前的目前增益。 */
  function currentGain(video) {
    return meters.get(video)?.outputGain ?? directGains.get(video) ?? heldGains.get(video) ?? 0;
  }

  /**
   * @param {HTMLVideoElement} video 頁面影片。
   * @returns {boolean} 原生音量是否改變；不改靜音。
   */
  function applyPlaybackVolume(video) {
    var volume = playbackVolume(currentGain(video));
    if (volDesc.get.call(video) === volume) return false;
    volDesc.set.call(video, volume);
    return true;
  }

  /**
   * @param {HTMLVideoElement} video 需同步的影片。
   * @param {boolean} [unmute] 是否可立即解除自動播放的暫時靜音。
   * @returns {boolean} 僅在實際寫入時消耗一次修正額度。
   */
  function applySettingsToVideo(video, unmute) {
    var changed = applyPlaybackVolume(video);

    var muted = currentSettings.muted;
    if ((muted || unmute || (!isXSite && !video.paused)) && mutDesc.get.call(video) !== muted) {
      mutDesc.set.call(video, muted);
      return true;
    }
    return changed;
  }

  /**
   * @param {HTMLVideoElement} video 發生 volumechange 的影片。
   * @returns {{lastEventAt: number, correctionBatches: number}} 連續事件共用額度，包含腳本自己的回寫。
   */
  function getVolumeChangeCorrectionState(video) {
    var now = Date.now();
    var state = volumeChangeCorrectionStates.get(video);
    if (!state) {
      state = { correctionBatches: 0 };
      volumeChangeCorrectionStates.set(video, state);
    } else if (now - state.lastEventAt >= VOLUMECHANGE_QUIET_MS) {
      state.correctionBatches = 0;
    }
    state.lastEventAt = now;
    return state;
  }

  /**
   * @param {HTMLVideoElement} video 新增或既有影片。
   * @param {boolean} [forceMuted] 使用者切換靜音時重設修正額度。
   * @returns {void} 同步設定並按需量測。
   */
  function syncVideo(video, forceMuted) {
    if (corsVideos) prepareVideoCors(video);
    // X 只允許手動指令解除已開始播放的影片；不碰預載影片或重開自動解除額度。
    var unmute = forceMuted && (!isXSite || (!video.paused && xUnmuteAttemptedVideos.has(video)));
    if (forceMuted) volumeChangeCorrectionStates.delete(video);
    applySettingsToVideo(video, unmute);
    // 腳本啟動或影片移入文件時，可能已錯過 playing。
    if (!forceMuted && currentSettings.muted && !muteReminderShown && !video.paused && video.readyState >= 3) {
      showMuteOsd();
    }
    startMeter(video);
  }

  /**
   * @param {VolumeSettings} settings 頁面設定。
   * @param {boolean} [forceMuted] 是否為使用者切換靜音。
   * @returns {void} 初始化或靜音改變時同步全頁，調整響度目標不需掃描。
   */
  function syncToPage(settings, forceMuted) {
    currentSettings = settings;
    if (settings.muted) {
      for (var video of meters.keys()) stopMeter(video);
      for (var video of directRamps.keys()) stopDirectRamp(video);
    }
    document.querySelectorAll('video').forEach(video => syncVideo(video, forceMuted));
  }

  /**
   * @param {Event} event 以 capture 接收不冒泡的媒體事件。
   * @returns {void} 先協調平台回寫，再決定是否啟停響度量測。
   */
  function handleMediaStateChange(event) {
    var video = event.target;
    if (!isVideoElement(video)) return;

    if (event.type === 'volumechange') {
      var state = getVolumeChangeCorrectionState(video);
      if (state.correctionBatches < MAX_CORRECTION_BATCHES_PER_BURST && applySettingsToVideo(video)) {
        state.correctionBatches++;
      }
      if (state.correctionBatches >= MAX_CORRECTION_BATCHES_PER_BURST) {
        stopDirectRamp(video);
        return stopMeter(video);
      }
      if (mutDesc.get.call(video)) {
        stopDirectRamp(video);
        return stopMeter(video, true);
      }
      if (meters.has(video)) return;
    } else if (event.type === 'playing') {
      // X 的同來源重入只能恢復暫停過的量測，不得重設額度或再寫音量、靜音。
      if (isXSite && xUnmuteAttemptedVideos.has(video)) {
        if (volumeChangeCorrectionStates.get(video)?.correctionBatches >= MAX_CORRECTION_BATCHES_PER_BURST) {
          return stopMeter(video);
        }
        return startMeter(video);
      }
      if (isXSite) xUnmuteAttemptedVideos.add(video);
      volumeChangeCorrectionStates.delete(video);
      applySettingsToVideo(video, true);
      if (currentSettings.muted && !muteReminderShown) showMuteOsd();
    } else if (event.type === 'loadedmetadata' || event.type === 'emptied' || event.type === 'error') {
      stopDirectRamp(video);
      stopMeter(video);
      if (event.type === 'loadedmetadata') xUnmuteAttemptedVideos.delete(video);
      directGains.delete(video);
      heldGains.delete(video);
      applyPlaybackVolume(video);
      return;
    } else if (event.type !== 'seeked') {
      stopDirectRamp(video);
      return stopMeter(video, true);
    }
    startMeter(video);
  }

  // 影片快捷鍵與音量提示
  var WHEEL_SAVE_MS = 300;
  var WHEEL_STEP_PX = 80;
  /** @type {WeakMap<HTMLVideoElement, {delta: number, time: number}>} */
  var wheelRemainders = new WeakMap();
  var volumeOsd;
  var muteReminderShown = false;

  /**
   * @param {HTMLVideoElement} video 游標所在的影片。
   * @param {number} delta 垂直位移，或瀏覽器以 Shift 轉換的水平位移。
   * @param {number} mode WheelEvent 的像素、行或頁單位。
   * @returns {number} 每次最多一格；觸控板小位移未累積滿一格時回傳 0。
   */
  function getWheelStep(video, delta, mode) {
    if (mode === 0 && Math.abs(delta) < WHEEL_STEP_PX) {
      var now = Date.now();
      var prev = wheelRemainders.get(video);
      if (!prev || now - prev.time >= WHEEL_SAVE_MS || delta * prev.delta <= 0) {
        wheelRemainders.set(video, { delta, time: now });
        return 0;
      }
      prev.time = now;
      prev.delta += delta;
      if (Math.abs(prev.delta) < WHEEL_STEP_PX) return 0;
    }
    wheelRemainders.delete(video);
    return delta < 0 ? 1 : -1;
  }

  /** @returns {object} 不攔截操作的提示，使用 popover 顯示在全螢幕影片上方。 */
  function createVolumeOsd() {
    var panel = document.createElement('div');
    panel.setAttribute('role', 'status');
    panel.style.cssText = 'all:initial;position:fixed;inset:auto;margin:0;z-index:2147483647;' +
      'pointer-events:none;user-select:none;display:flex;flex-direction:column;align-items:center;' +
      'gap:9px;padding:16px 20px;border:0;border-radius:14px;background:rgba(16,18,24,.88);' +
      'box-shadow:0 4px 18px #0003;color:white;font:500 13px/1.2 system-ui,sans-serif;' +
      'transition:opacity 160ms ease-out;';
    var row = panel.appendChild(document.createElement('div'));
    row.style.cssText = 'display:flex;align-items:center;gap:10px;font:600 28px/1.1 system-ui,sans-serif;font-variant-numeric:tabular-nums;';
    var svgNS = 'http://www.w3.org/2000/svg';
    var icon = row.appendChild(document.createElementNS(svgNS, 'svg'));
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('aria-hidden', 'true');
    icon.style.cssText = 'width:24px;height:24px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;';
    var speaker = icon.appendChild(document.createElementNS(svgNS, 'path'));
    var value = row.appendChild(document.createElement('span'));
    value.style.whiteSpace = 'nowrap';
    var track = panel.appendChild(document.createElement('div'));
    track.style.cssText = 'width:100%;height:5px;border-radius:4px;background:#ffffff40;overflow:hidden;';
    var fill = track.appendChild(document.createElement('div'));
    fill.style.cssText = 'height:100%;background:#fff;border-radius:inherit;';
    var label = panel.appendChild(document.createElement('span'));
    label.style.cssText = 'color:#e1e4ec;white-space:nowrap;';
    if (panel.showPopover) {
      panel.popover = 'manual';
      document.body.appendChild(panel);
      panel.showPopover();
    } else {
      (document.fullscreenElement || document.body).appendChild(panel);
    }
    return { panel, speaker, value, track, fill, label };
  }

  /** @returns {void} 取消淡出並移除提示。 */
  function removeVolumeOsd() {
    if (!volumeOsd) return;
    clearTimeout(volumeOsd.timer);
    volumeOsd.panel.remove();
    volumeOsd = undefined;
  }

  /**
   * @param {boolean} silent 是否顯示靜音圖示。
   * @param {boolean} [notice=false] 靜音通知不顯示音量條，並留較長時間閱讀。
   * @returns {object} 重用同一個提示並重新計時，避免連續操作疊出多個視窗。
   */
  function presentOsd(silent, notice = false) {
    var osd = volumeOsd ??= createVolumeOsd();
    if (silent !== osd.silent) {
      osd.silent = silent;
      osd.speaker.setAttribute('d', 'M11 4 5 9H2v6h3l6 5Z ' +
        (silent ? 'M16 9l6 6m0-6-6 6' : 'M15 8a6 6 0 0 1 0 8M18 5a10 10 0 0 1 0 14'));
    }
    osd.panel.style.width = notice ? 'max-content' : '144px';
    osd.track.style.display = notice ? 'none' : '';
    osd.panel.style.opacity = '1';
    clearTimeout(osd.timer);
    osd.timer = setTimeout(function () {
      osd.panel.style.opacity = '0';
      osd.timer = setTimeout(removeVolumeOsd, 160);
    }, notice ? 2500 : 1000);
    return osd;
  }

  /** @returns {void} 提示腳本的靜音設定，不把平台暫時靜音當成使用者設定。 */
  function showMuteOsd() {
    if (pageHidden || !document.body) return;
    muteReminderShown = true;
    var muted = currentSettings.muted;
    var osd = presentOsd(muted, true);
    osd.panel.style.left = '50%';
    osd.panel.style.top = '8%';
    osd.panel.style.transform = 'translateX(-50%)';
    osd.value.style.fontSize = '18px';
    osd.value.textContent = muted ? '目前已靜音' : '腳本已解除靜音';
    osd.label.textContent = muted ? '按 Shift + M 解除靜音' : '播放音量：' + currentSettings.masterVolume + '%';
  }

  /**
   * @param {DOMRect} rect 游標所在影片的位置。
   * @param {HTMLVideoElement} video 顯示此影片的實際量測狀態。
   * @returns {void} 在影片可見區域中央更新同一個提示，停止一秒後淡出。
   */
  function showVolumeOsd(rect, video) {
    var level = currentSettings.masterVolume;
    var muted = currentSettings.muted || mutDesc.get.call(video);
    var osd = presentOsd(muted || !level);
    var left = Math.max(0, rect.left);
    var top = Math.max(0, rect.top);
    var width = Math.min(browserWindow.innerWidth, rect.right) - left;
    var height = Math.min(browserWindow.innerHeight, rect.bottom) - top;
    osd.panel.style.left = (left + width / 2) + 'px';
    osd.panel.style.top = (top + height / 2) + 'px';
    osd.panel.style.transform = 'translate(-50%,-50%) scale(' + Math.min(1, width / 192, height / 112) + ')';
    osd.value.style.fontSize = '28px';
    osd.value.textContent = level + '%';
    osd.fill.style.width = level + '%';
    var label = '播放音量';
    if (muted) label += ' · 已靜音';
    else if (directGains.has(video)) label += ' · 未套用響度調整';
    else label += meters.get(video)?.lufs === undefined ? ' · 等待量測' : ' · 自動調整中';
    if (osd.label.textContent !== label) osd.label.textContent = label;
  }

  /**
   * @param {WheelEvent} event 頂層文件收到的滾輪事件。
   * @returns {void} 影片上的 Shift 滾輪調整播放音量，停手後合併保存。
   */
  function handleVolumeWheel(event) {
    if (!event.isTrusted || !event.shiftKey || event.altKey || event.ctrlKey || event.metaKey ||
        !event.cancelable || event.defaultPrevented) return;
    var mode = event.deltaMode;
    var delta = event.deltaY || event.deltaX;
    if (!delta) return;

    var video = event.target;
    if (!isVideoElement(video)) {
      // 社群播放器通常在 video 前疊放透明操作層；只檢查游標下的命中堆疊。
      if (event.target.closest('input,textarea,select,[contenteditable="true"],[role="slider"]')) return;
      video = document.elementsFromPoint(event.clientX, event.clientY).find(isVideoElement);
      if (!video) return;
      var dialog = event.target.closest('dialog,[role="dialog"],[popover]');
      if (dialog && !dialog.contains(video)) return;
    }
    var rect = video.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX >= rect.right ||
        event.clientY < rect.top || event.clientY >= rect.bottom) return;
    event.preventDefault();
    event.stopPropagation();

    var step = getWheelStep(video, delta, mode);
    if (!step) return;
    if (volumeSaveTimer === undefined) currentSettings = getSettings();
    var current = currentSettings.masterVolume;
    var next = clampLevel(current + step * 5, false);
    currentSettings.masterVolume = next;
    applyPlaybackVolume(video);
    startMeter(video);
    showVolumeOsd(rect, video);
    if (next === current && volumeSaveTimer === undefined) return;
    clearTimeout(volumeSaveTimer);
    volumeSaveTimer = setTimeout(flushWheelVolume, WHEEL_SAVE_MS);
  }

  /** @returns {void} 快捷鍵與選單共用同一個預設靜音開關，並保留待存的滾輪設定。 */
  function toggleMute() {
    var settings = getSettings();
    settings.muted = !settings.muted;
    saveSettings(settings, true);
    showMuteOsd();
  }

  /**
   * @param {KeyboardEvent} event 頂層頁面的按鍵事件。
   * @returns {void} 僅在非編輯區攔截可信的 Shift + M。
   */
  function handlePlaybackShortcut(event) {
    if (!event.isTrusted || event.code !== 'KeyM' || !event.shiftKey || event.altKey ||
        event.ctrlKey || event.metaKey || event.repeat || event.isComposing ||
        event.defaultPrevented || !event.cancelable) return;
    var target = event.composedPath?.()[0] || event.target;
    if (target?.isContentEditable || target?.closest?.('input,textarea,select,[role="textbox"],[role="searchbox"],[role="combobox"]')) return;
    event.preventDefault();
    event.stopPropagation();
    toggleMute();
  }

  // 即時偵錯；關閉時不掃描影片、不安排更新。
  var DEBUG_KEY = 'vvf_debug_overlay';
  var debugEnabled = GM_getValue(DEBUG_KEY, false) === true;
  var debugPanel;
  var debugTimer;
  var debugMenuId;

  /** @returns {HTMLVideoElement|undefined} 優先顯示播放中、於可視區域面積最大的影片。 */
  function findDebugVideo() {
    var best;
    var bestScore = 0;
    var viewportArea = browserWindow.innerWidth * browserWindow.innerHeight;
    for (var video of document.querySelectorAll('video')) {
      var rect = video.getBoundingClientRect();
      var width = Math.min(browserWindow.innerWidth, rect.right) - Math.max(0, rect.left);
      var height = Math.min(browserWindow.innerHeight, rect.bottom) - Math.max(0, rect.top);
      if (width <= 0 || height <= 0) continue;
      var score = width * height + (video.paused || video.ended ? 0 : viewportArea);
      if (score > bestScore) {
        best = video;
        bestScore = score;
      }
    }
    return best;
  }

  /** @returns {void} 顯示實際媒體音量、響度及量測階段，不改變播放。 */
  function updateDebugOverlay() {
    if (!debugEnabled || pageHidden || !document.body) return;
    if (!debugPanel) {
      debugPanel = document.createElement('pre');
      debugPanel.setAttribute('aria-label', '音量偵錯');
      debugPanel.style.cssText = 'all:initial;position:fixed;inset:auto auto 12px 12px;margin:0;' +
        'z-index:2147483647;pointer-events:none;white-space:pre-wrap;overflow-wrap:anywhere;' +
        'max-width:calc(100vw - 50px);padding:8px 12px;border:0;border-radius:8px;' +
        'background:rgba(16,18,24,.92);color:white;font:12px/1.45 ui-monospace,monospace;';
      document.body.appendChild(debugPanel);
      if (debugPanel.showPopover) {
        debugPanel.popover = 'manual';
        debugPanel.showPopover();
      }
    }
    var text = '音量偵錯\n播放設定：' + currentSettings.masterVolume + '% · 目標：' +
      currentSettings.targetLufs + ' LUFS';
    var video = findDebugVideo();
    if (video) {
      var meter = meters.get(video);
      var gain = currentGain(video);
      var state = video.seeking ? '跳轉中 · 保留增益' : video.ended ? '播放結束' : video.paused ? '暫停' :
        directRamps.has(video) ? '直通淡入中' : directGains.has(video) ? '直通（無法量測）' :
        meter?.lufs === undefined ? (meter?.gain !== undefined ? '重新量測中 · 保留增益' :
          meter?.outputGain < 1 ? '起播淡入中 · 等待量測' : '等待量測') :
        meter.fadeBlocks < NORMALIZE_FADE_BLOCKS ? '自動調整淡入中' : '自動調整中';
      text += '\n狀態：' + state + '\n實際音量：' + (volDesc.get.call(video) * 100).toFixed(1) +
        '% · ' + (mutDesc.get.call(video) ? '已靜音' : '未靜音') +
        '\n增益：' + (gain * 100).toFixed(1) +
        '% · 最近量測：' + (meter?.lufs === undefined ? '—' : meter.lufs.toFixed(1) + ' LUFS');
    } else {
      text += '\n沒有可見影片';
    }
    if (debugPanel.textContent !== text) debugPanel.textContent = text;
    debugTimer = setTimeout(updateDebugOverlay, 100);
  }

  /** @returns {void} 移除面板並停止更新，保留開關設定。 */
  function stopDebugOverlay() {
    clearTimeout(debugTimer);
    debugTimer = undefined;
    debugPanel?.remove();
    debugPanel = undefined;
  }

  /** @returns {void} 更新偵錯選單指令而不新增重複項目。 */
  function registerDebugMenu() {
    var label = (debugEnabled ? '關閉' : '開啟') + '音量偵錯';
    debugMenuId = GM_registerMenuCommand(label, toggleDebugOverlay, debugMenuId != null ? { id: debugMenuId } : undefined);
  }

  /** @returns {void} 保存偵錯開關，並立即顯示或移除面板。 */
  function toggleDebugOverlay() {
    debugEnabled = !debugEnabled;
    GM_setValue(DEBUG_KEY, debugEnabled);
    registerDebugMenu();
    if (debugEnabled) updateDebugOverlay();
    else stopDebugOverlay();
  }

  // Tampermonkey 選單
  var menuRows = [
    {
      key: 'masterVolume',
      label: value => '\uD83D\uDD0A 播放音量：' + value + '%（Shift + 滾輪調整）',
      action: () => promptLevel('masterVolume')
    },
    {
      key: 'targetLufs',
      label: value => '目標響度：' + value + ' LUFS',
      action: () => promptLevel('targetLufs')
    },
    {
      key: 'muted',
      label: muted => (muted ? '\uD83D\uDD07 已靜音' : '\uD83D\uDD0A 未靜音') + '（Shift + M 切換）',
      action: toggleMute
    }
  ];

  /**
   * @param {'masterVolume'|'targetLufs'} key 要編輯的音量設定。
   * @returns {void} 以待存數值為初值，調整任一數值都不改靜音。
   */
  function promptLevel(key) {
    var current = getSettings();
    var isTarget = key === 'targetLufs';
    var message = isTarget ? '請輸入目標響度（-30～-10 LUFS）：' : '請輸入播放音量（0～100%）：';
    var input = prompt(message, current[key]);
    if (input === null || !input.trim() || !Number.isFinite(Number(input))) return;
    current[key] = clampLevel(Math.round(Number(input)), isTarget);
    removeVolumeOsd();
    saveSettings(current);
  }

  /**
   * @param {VolumeSettings} settings 選單顯示的設定。
   * @returns {void} 重用 Tampermonkey ID，只更新數值改變的列。
   */
  function registerMenu(settings) {
    for (var row of menuRows) {
      var value = settings[row.key];
      if (value === row.value) continue;
      row.id = GM_registerMenuCommand(row.label(value), row.action, row.id != null ? { id: row.id } : undefined);
      row.value = value;
    }
  }

  // Map 同時提供根節點 FIFO、去重與下一個兄弟的快照；堆疊讓已展開的子樹優先完成。
  var MAX_VIDEO_NODES_PER_FRAME = 100;
  var scanBudget = MAX_VIDEO_NODES_PER_FRAME;
  /** @type {Map<Element, Element|null>} */
  var queuedNodes = new Map();
  var activeNodes = [];
  var videoScanFrameId;
  var videoScanStopped = false;

  /**
   * @param {Element} node 目前元素。
   * @param {Element|null} [nextSibling] 即使 node 被移除也要繼續的兄弟鏈。
   * @param {boolean} [priority] 是否屬於已開始的 traversal。
   * @returns {void} 重疊的工作只補上缺少的兄弟鏈，不重複排入。
   */
  function enqueueVideoScanNode(node, nextSibling = null, priority = false) {
    var queued = queuedNodes.get(node);
    if (queued === undefined) {
      queuedNodes.set(node, nextSibling);
      if (priority) activeNodes.push(node);
    } else if (!queued && nextSibling) {
      queuedNodes.set(node, nextSibling);
    }
  }

  /** @returns {void} 每批 mutation 最多要求一幀。 */
  function scheduleVideoScan() {
    if (queuedNodes.size && videoScanFrameId === undefined && !videoScanStopped) {
      videoScanFrameId = browserWindow.requestAnimationFrame(processVideoScanQueue);
    }
  }

  /** @returns {void} 限動提早處理的節點與一般逐幀掃描共用同一份額度。 */
  function scanQueuedVideos() {
    var roots = queuedNodes.keys();
    while (scanBudget && queuedNodes.size) {
      scanBudget--;
      var node = activeNodes.pop() || roots.next().value;
      var sibling = queuedNodes.get(node);
      queuedNodes.delete(node);
      if (sibling) enqueueVideoScanNode(sibling, sibling.nextElementSibling, true);
      if (!node.isConnected) continue;
      if (isVideoElement(node)) syncVideo(node);
      var child = node.firstElementChild;
      if (child) enqueueVideoScanNode(child, child.nextElementSibling, true);
    }
  }

  /** @returns {void} 用完本幀剩餘額度，再為下一幀重設預算。 */
  function processVideoScanQueue() {
    videoScanFrameId = undefined;
    if (queuedNodes.size) scanQueuedVideos();
    scanBudget = MAX_VIDEO_NODES_PER_FRAME;
    scheduleVideoScan();
  }

  /**
   * @param {Node} node 新增節點。
   * @returns {void} 空容器後續插入影片會另有通知，不需要預先掃描。
   */
  function queueAddedVideoNode(node) {
    if (node.nodeType !== 1 || !node.isConnected || node === volumeOsd?.panel || node === debugPanel) return;
    if (isVideoElement(node)) {
      if (corsVideos) prepareVideoCors(node);
    } else if (node.firstChild === null) return;
    enqueueVideoScanNode(node);
  }

  /**
   * @param {Node|null} node 移除區段後的第一個兄弟。
   * @returns {void} 從斷鏈處局部續接，不重掃整個父層。
   */
  function queueVideoScanContinuation(node) {
    while (node && node.nodeType !== 1) node = node.nextSibling;
    if (node?.isConnected) enqueueVideoScanNode(node, node.nextElementSibling);
  }

  var videoObserver = new browserWindow.MutationObserver(function (records) {
    var removed = false;
    for (var record of records) {
      if (record.type === 'attributes') {
        // 直接換源必須在瀏覽器選定載入模式前處理。
        if (isVideoElement(record.target)) prepareVideoCors(record.target);
        continue;
      }
      if (record.removedNodes?.length) {
        removed = true;
        if (queuedNodes.size) queueVideoScanContinuation(record.nextSibling);
      }
      record.addedNodes.forEach(queueAddedVideoNode);
    }
    if (removed) {
      for (var video of meters.keys()) if (!video.isConnected) stopMeter(video);
      for (var video of directRamps.keys()) if (!video.isConnected) stopDirectRamp(video);
    }
    scheduleVideoScan();
    // 整個限動播放器一起插入時，子影片沒有獨立的 src 通知，等到 rAF 可能已送出請求。
    if (queuedNodes.size && scanBudget && isFacebookStory()) scanQueuedVideos();
  });

  videoObserver.observe(document, corsVideos
    ? { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] }
    : { childList: true, subtree: true });

  /**
   * @param {PageTransitionEvent} event 頁面離開。
   * @returns {void} 保存設定並停止量測，只有非 bfcache 離頁才釋放監聽器和掃描工作。
   */
  function cleanupVideoScanning(event) {
    pageHidden = true;
    if (!event.persisted) videoScanStopped = true;
    flushWheelVolume();
    removeVolumeOsd();
    stopDebugOverlay();
    for (var video of meters.keys()) stopMeter(video, event.persisted);
    for (var video of directRamps.keys()) stopDirectRamp(video);
    if (event.persisted) return;
    videoObserver.disconnect();
    if (videoScanFrameId !== undefined) browserWindow.cancelAnimationFrame(videoScanFrameId);
    queuedNodes.clear();
    activeNodes.length = 0;
    for (var type of mediaEvents) document.removeEventListener(type, handleMediaStateChange, true);
    document.removeEventListener('wheel', handleVolumeWheel, true);
    document.removeEventListener('keydown', handlePlaybackShortcut, true);
    document.removeEventListener('fullscreenchange', removeVolumeOsd);
    browserWindow.removeEventListener('pagehide', cleanupVideoScanning);
    browserWindow.removeEventListener('pageshow', restoreAnalysis);
  }

  /**
   * @param {PageTransitionEvent} event 從 bfcache 返回。
   * @returns {void} 只為恢復後正在播放的影片重新量測，不重設 X 的解除靜音額度。
   */
  function restoreAnalysis(event) {
    if (!event.persisted) return;
    pageHidden = false;
    document.querySelectorAll('video').forEach(startMeter);
    updateDebugOverlay();
  }

  for (var type of mediaEvents) document.addEventListener(type, handleMediaStateChange, true);
  document.addEventListener('wheel', handleVolumeWheel, { capture: true, passive: false });
  document.addEventListener('keydown', handlePlaybackShortcut, true);
  document.addEventListener('fullscreenchange', removeVolumeOsd);
  browserWindow.addEventListener('pagehide', cleanupVideoScanning);
  browserWindow.addEventListener('pageshow', restoreAnalysis);

  registerMenu(currentSettings);
  registerDebugMenu();

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', () => {
      syncToPage(getSettings());
      if (!debugPanel) updateDebugOverlay();
    }, { once: true });
  } else {
    syncToPage(currentSettings);
    updateDebugOverlay();
  }
})();
