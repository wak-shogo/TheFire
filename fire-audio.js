/**
 * TheFire — Procedural Web Audio Campfire Synthesizer & Microphone Breath Detector
 *
 * Audio layers (100% Web Audio API synthesis, zero external audio assets):
 *   1. Deep thermal flame rumble (low-passed brown noise modulated by live 1/f flame energy)
 *   2. Dancing flame mid-band flutter / whoosh (band-passed pink noise)
 *   3. Charcoal & ember delicate high-frequency sizzle (lingers softly as coals cool)
 *   4. Stochastic wood & charcoal crackles/pops (3 distinct physical transient types:
 *      spark ticks, crisp pops, and clustered charcoal snaps) synced with visual sparks
 *   5. Oxygen draft flare whoosh when blowing breath into the microphone
 *
 * Microphone Breath Detection:
 *   - Disables browser noiseSuppression/AGC/echoCancellation so breath wind isn't filtered out
 *   - Analyzes low-band mic wind-buffeting (40-280 Hz) + airy broadband hiss (1.4-5.2 kHz)
 *     against an adaptive ambient floor so the campfire's own speaker sound won't self-trigger
 */
(function (global) {
  'use strict';

  class FireAudioEngine {
    constructor(options = {}) {
      this.onCrackle = typeof options.onCrackle === 'function' ? options.onCrackle : null;

      this.ctx = null;
      this.initialized = false;
      this.enabled = true;
      this.volume = 0.72; // 0 .. 1

      // Audio nodes
      this.masterGain = null;
      this.masterFilter = null;
      this.rumbleGain = null;
      this.rumbleFilter = null;
      this.flutterGain = null;
      this.flutterFilter = null;
      this.sizzleGain = null;
      this.breathWhooshGain = null;
      this.breathWhooshFilter = null;
      this.crackleBus = null;
      this.crackleBuf = null;

      // Crackle scheduler accumulator
      this.crackleAccum = 0;
      this.nextCrackleThreshold = 0.3 + Math.random() * 0.7;

      // Microphone breath detection state
      this.micEnabled = false;
      this.micStream = null;
      this.micSource = null;
      this.micAnalyser = null;
      this.micFreqData = null;
      this.micTimeData = null;
      this.ambientLowFloor = 0.015;
      this.ambientHighFloor = 0.012;
      this.breathLevel = 0; // smoothed 0..1
      this.breathPeak = 0;  // fast gust 0..1
    }

    _ensureContext() {
      if (this.ctx) return this.ctx;
      const AudioCtx = global.AudioContext || global.webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
      return this.ctx;
    }

    _createBrownBuffer(ctx, seconds) {
      const len = Math.floor(ctx.sampleRate * seconds);
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const data = buf.getChannelData(0);
      let last = 0;
      let peak = 0;
      for (let i = 0; i < len; i++) {
        const white = Math.random() * 2 - 1;
        last = (last + 0.022 * white) / 1.022;
        data[i] = last;
        const a = Math.abs(last);
        if (a > peak) peak = a;
      }
      // Seamless loop crossfade over last 2048 samples
      const fade = Math.min(2048, Math.floor(len / 8));
      for (let i = 0; i < fade; i++) {
        const t = i / fade;
        data[len - fade + i] = data[len - fade + i] * (1 - t) + data[i] * t;
      }
      const scale = peak > 0 ? 0.85 / peak : 1;
      for (let i = 0; i < len; i++) data[i] *= scale;
      return buf;
    }

    _createPinkBuffer(ctx, seconds) {
      const len = Math.floor(ctx.sampleRate * seconds);
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const data = buf.getChannelData(0);
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
      let peak = 0;
      for (let i = 0; i < len; i++) {
        const white = Math.random() * 2 - 1;
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.96900 * b2 + white * 0.1538520;
        b3 = 0.86650 * b3 + white * 0.3104856;
        b4 = 0.55000 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.0168980;
        const val = b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362;
        b6 = white * 0.115926;
        data[i] = val;
        const a = Math.abs(val);
        if (a > peak) peak = a;
      }
      const fade = Math.min(2048, Math.floor(len / 8));
      for (let i = 0; i < fade; i++) {
        const t = i / fade;
        data[len - fade + i] = data[len - fade + i] * (1 - t) + data[i] * t;
      }
      const scale = peak > 0 ? 0.82 / peak : 1;
      for (let i = 0; i < len; i++) data[i] *= scale;
      return buf;
    }

    _createCrackleBuffer(ctx, seconds) {
      const len = Math.floor(ctx.sampleRate * seconds);
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const data = buf.getChannelData(0);
      let prev = 0;
      for (let i = 0; i < len; i++) {
        const w = Math.random() * 2 - 1;
        // Slight crisp pre-emphasis (high-pass differential)
        data[i] = (w - prev * 0.65) * 0.72;
        prev = w;
      }
      return buf;
    }

    _initGraph() {
      if (this.initialized) return true;
      const ctx = this._ensureContext();
      if (!ctx) return false;

      const brownBuf = this._createBrownBuffer(ctx, 4.0);
      const pinkBuf = this._createPinkBuffer(ctx, 4.0);
      this.crackleBuf = this._createCrackleBuffer(ctx, 2.0);

      // Master air-absorption filter + master volume
      this.masterFilter = ctx.createBiquadFilter();
      this.masterFilter.type = 'lowpass';
      this.masterFilter.frequency.value = 9500;
      this.masterFilter.Q.value = 0.5;

      this.masterGain = ctx.createGain();
      this.masterGain.gain.value = 0.0001; // fades in smoothly

      this.masterFilter.connect(this.masterGain);
      this.masterGain.connect(ctx.destination);

      // 1. Deep Flame Rumble (Brown Noise -> Warm Lowpass)
      const rumbleSrc = ctx.createBufferSource();
      rumbleSrc.buffer = brownBuf;
      rumbleSrc.loop = true;

      this.rumbleFilter = ctx.createBiquadFilter();
      this.rumbleFilter.type = 'lowpass';
      this.rumbleFilter.frequency.value = 150;
      this.rumbleFilter.Q.value = 0.9;

      const rumbleHP = ctx.createBiquadFilter();
      rumbleHP.type = 'highpass';
      rumbleHP.frequency.value = 34;

      this.rumbleGain = ctx.createGain();
      this.rumbleGain.gain.value = 0.0;

      rumbleSrc.connect(rumbleHP);
      rumbleHP.connect(this.rumbleFilter);
      this.rumbleFilter.connect(this.rumbleGain);
      this.rumbleGain.connect(this.masterFilter);
      rumbleSrc.start();

      // 2. Dancing Flame Mid Flutter (Pink Noise -> Bandpass -> Soft Lowpass)
      const flutterSrc = ctx.createBufferSource();
      flutterSrc.buffer = pinkBuf;
      flutterSrc.loop = true;

      this.flutterFilter = ctx.createBiquadFilter();
      this.flutterFilter.type = 'bandpass';
      this.flutterFilter.frequency.value = 340;
      this.flutterFilter.Q.value = 0.85;

      const flutterSmooth = ctx.createBiquadFilter();
      flutterSmooth.type = 'lowpass';
      flutterSmooth.frequency.value = 1200;

      this.flutterGain = ctx.createGain();
      this.flutterGain.gain.value = 0.0;

      flutterSrc.connect(this.flutterFilter);
      this.flutterFilter.connect(flutterSmooth);
      flutterSmooth.connect(this.flutterGain);
      this.flutterGain.connect(this.masterFilter);
      flutterSrc.start();

      // 3. Glowing Charcoal / Ember Delicate Sizzle (Pink Noise -> High Bandpass)
      const sizzleSrc = ctx.createBufferSource();
      sizzleSrc.buffer = pinkBuf;
      sizzleSrc.loop = true;

      const sizzleFilter = ctx.createBiquadFilter();
      sizzleFilter.type = 'bandpass';
      sizzleFilter.frequency.value = 3800;
      sizzleFilter.Q.value = 1.1;

      this.sizzleGain = ctx.createGain();
      this.sizzleGain.gain.value = 0.0;

      sizzleSrc.connect(sizzleFilter);
      sizzleFilter.connect(this.sizzleGain);
      this.sizzleGain.connect(this.masterFilter);
      sizzleSrc.start(0, 1.37);

      // 4. Breath Oxygen Draft Whoosh (activates when blowing on the fire)
      const breathSrc = ctx.createBufferSource();
      breathSrc.buffer = pinkBuf;
      breathSrc.loop = true;

      this.breathWhooshFilter = ctx.createBiquadFilter();
      this.breathWhooshFilter.type = 'bandpass';
      this.breathWhooshFilter.frequency.value = 520;
      this.breathWhooshFilter.Q.value = 0.65;

      this.breathWhooshGain = ctx.createGain();
      this.breathWhooshGain.gain.value = 0.0;

      breathSrc.connect(this.breathWhooshFilter);
      this.breathWhooshFilter.connect(this.breathWhooshGain);
      this.breathWhooshGain.connect(this.masterFilter);
      breathSrc.start(0, 2.51);

      // 5. Charcoal Crackle & Pop Bus
      this.crackleBus = ctx.createGain();
      this.crackleBus.gain.value = 0.92;
      this.crackleBus.connect(this.masterFilter);

      this.initialized = true;
      return true;
    }

    async unlock() {
      if (!this.enabled && !this.micEnabled) return false;
      const ctx = this._ensureContext();
      if (!ctx) return false;
      if (this.enabled) this._initGraph();
      if (ctx.state === 'suspended') {
        try {
          await ctx.resume();
        } catch {
          return false;
        }
      }
      return ctx.state === 'running';
    }

    setEnabled(enabled) {
      this.enabled = Boolean(enabled);
      if (!this.enabled && this.initialized && this.ctx && this.masterGain) {
        this.masterGain.gain.setTargetAtTime(0.0, this.ctx.currentTime, 0.08);
      }
    }

    setVolume(vol01) {
      this.volume = Math.max(0, Math.min(1, vol01));
    }

    // --- Charcoal & Wood Crackle Synthesis ---

    _triggerCrackleGrain(timeOffset, type, strength, distanceAtten) {
      const ctx = this.ctx;
      if (!ctx || !this.crackleBuf || !this.crackleBus) return;

      const start = ctx.currentTime + timeOffset;
      const src = ctx.createBufferSource();
      src.buffer = this.crackleBuf;

      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';

      const env = ctx.createGain();

      let dur = 0.006;
      let peakGain = 0.25;

      if (type === 'tick') {
        // Tiny crisp ember spark ("ピチッ")
        filter.frequency.value = 3800 + Math.random() * 4400;
        filter.Q.value = 1.8 + Math.random() * 2.0;
        dur = 0.0025 + Math.random() * 0.0045;
        peakGain = (0.12 + Math.random() * 0.22) * strength;
      } else if (type === 'pop') {
        // Classic bright charcoal pop ("パチッ")
        const f0 = 1500 + Math.random() * 2400;
        filter.frequency.setValueAtTime(f0 * 1.25, start);
        filter.frequency.exponentialRampToValueAtTime(Math.max(400, f0 * 0.62), start + 0.012);
        filter.Q.value = 2.4 + Math.random() * 2.2;
        dur = 0.005 + Math.random() * 0.009;
        peakGain = (0.28 + Math.random() * 0.36) * strength;
      } else {
        // Rich oak charcoal split ("バチッ")
        const f0 = 800 + Math.random() * 1400;
        filter.frequency.setValueAtTime(f0 * 1.3, start);
        filter.frequency.exponentialRampToValueAtTime(Math.max(280, f0 * 0.5), start + 0.018);
        filter.Q.value = 2.8 + Math.random() * 2.5;
        dur = 0.010 + Math.random() * 0.014;
        peakGain = (0.40 + Math.random() * 0.42) * strength;
      }

      peakGain *= distanceAtten;

      env.gain.setValueAtTime(0.0001, start);
      env.gain.linearRampToValueAtTime(Math.max(0.0002, peakGain), start + 0.0007);
      env.gain.exponentialRampToValueAtTime(0.0001, start + dur);

      src.connect(filter);
      filter.connect(env);

      if (typeof ctx.createStereoPanner === 'function') {
        const pan = ctx.createStereoPanner();
        pan.pan.value = (Math.random() - 0.5) * 1.1;
        env.connect(pan);
        pan.connect(this.crackleBus);
      } else {
        env.connect(this.crackleBus);
      }

      const maxOffset = Math.max(0.05, this.crackleBuf.duration - dur - 0.05);
      src.start(start, Math.random() * maxOffset, dur + 0.004);
    }

    _spawnCrackleEvent(emberStrength, distanceAtten) {
      const roll = Math.random();
      if (roll < 0.54) {
        // Crisp tiny ember tick
        this._triggerCrackleGrain(0, 'tick', emberStrength, distanceAtten);
        if (Math.random() < 0.25 && this.onCrackle) this.onCrackle(0.35);
      } else if (roll < 0.87) {
        // Distinct charcoal pop
        this._triggerCrackleGrain(0, 'pop', emberStrength, distanceAtten);
        if (Math.random() < 0.42) {
          this._triggerCrackleGrain(0.006 + Math.random() * 0.014, 'tick', emberStrength * 0.7, distanceAtten);
        }
        if (this.onCrackle) this.onCrackle(0.65);
      } else {
        // Multi-snap wood/charcoal burst ("バチパチッ")
        this._triggerCrackleGrain(0, 'snap', emberStrength, distanceAtten);
        this._triggerCrackleGrain(0.004 + Math.random() * 0.009, 'pop', emberStrength * 0.85, distanceAtten);
        if (Math.random() < 0.6) {
          this._triggerCrackleGrain(0.014 + Math.random() * 0.018, 'tick', emberStrength * 0.65, distanceAtten);
        }
        if (this.onCrackle) this.onCrackle(1.0);
      }
    }

    // --- Microphone Breath Input ---

    async enableMicrophone() {
      if (this.micEnabled) return { ok: true };
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        return { ok: false, reason: 'このブラウザはマイク入力に対応していません' };
      }

      const ctx = this._ensureContext();
      if (!ctx) return { ok: false, reason: 'オーディオを初期化できませんでした' };
      if (ctx.state === 'suspended') {
        try { await ctx.resume(); } catch { /* ignore */ }
      }

      let stream = null;
      try {
        // Disable wind/noise suppression so blowing breath hits the analyser cleanly!
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          },
          video: false,
        });
      } catch {
        // Fallback to default constraints if browser rejects detailed constraints
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        } catch (err) {
          const msg = err && err.name === 'NotAllowedError'
            ? 'マイクの使用許可が必要です'
            : 'マイクに接続できませんでした';
          return { ok: false, reason: msg };
        }
      }

      this.micStream = stream;
      this.micSource = ctx.createMediaStreamSource(stream);
      this.micAnalyser = ctx.createAnalyser();
      this.micAnalyser.fftSize = 1024;
      this.micAnalyser.smoothingTimeConstant = 0.52;

      // Connect ONLY to analyser (NEVER to destination -> zero audio feedback!)
      this.micSource.connect(this.micAnalyser);

      this.micFreqData = new Uint8Array(this.micAnalyser.frequencyBinCount);
      this.micTimeData = new Uint8Array(this.micAnalyser.fftSize);
      this.ambientLowFloor = 0.03;
      this.ambientHighFloor = 0.025;
      this.breathLevel = 0;
      this.breathPeak = 0;
      this.micEnabled = true;
      return { ok: true };
    }

    disableMicrophone() {
      this.micEnabled = false;
      this.breathLevel = 0;
      this.breathPeak = 0;
      if (this.micSource) {
        try { this.micSource.disconnect(); } catch { /* ignore */ }
        this.micSource = null;
      }
      if (this.micStream) {
        for (const track of this.micStream.getTracks()) {
          try { track.stop(); } catch { /* ignore */ }
        }
        this.micStream = null;
      }
      this.micAnalyser = null;
      this.micFreqData = null;
      this.micTimeData = null;
    }

    _sampleBreath(dt) {
      if (!this.micEnabled || !this.micAnalyser || !this.ctx) {
        this.breathLevel *= Math.exp(-dt * 8.0);
        this.breathPeak *= Math.exp(-dt * 12.0);
        return { level: this.breathLevel, peak: this.breathPeak };
      }

      this.micAnalyser.getByteFrequencyData(this.micFreqData);
      const binHz = this.ctx.sampleRate / this.micAnalyser.fftSize;
      const n = this.micFreqData.length;

      let lowSum = 0, lowCnt = 0, lowActive = 0;
      let midSum = 0, midCnt = 0;
      let highSum = 0, highCnt = 0, highActive = 0;

      for (let i = 1; i < n; i++) {
        const hz = i * binHz;
        const v = this.micFreqData[i] / 255.0;
        if (hz >= 35 && hz <= 290) {
          // Low wind buffeting directly on phone microphone diaphragm
          lowSum += v;
          lowCnt++;
          if (v > 0.10) lowActive++;
        } else if (hz > 340 && hz <= 1150) {
          // Voice / room mid band
          midSum += v;
          midCnt++;
        } else if (hz >= 1450 && hz <= 5400) {
          // Airy blowing hiss ("ふーっ")
          highSum += v;
          highCnt++;
          if (v > 0.08) highActive++;
        }
      }

      const lowE = lowCnt > 0 ? lowSum / lowCnt : 0;
      const midE = midCnt > 0 ? midSum / midCnt : 0;
      const highE = highCnt > 0 ? highSum / highCnt : 0;

      // Broadband coverage: real blowing breath fills many bins across the band (unlike narrow beeps/tones)
      const lowBroad = lowCnt > 0 ? Math.min(1.0, (lowActive / lowCnt) * 2.2) : 0;
      const highBroad = highCnt > 0 ? Math.min(1.0, (highActive / highCnt) * 2.5) : 0;

      // Adaptive ambient noise floor: drops fast in quiet, rises slowly so sustained blowing isn't cancelled
      const adaptLow = lowE < this.ambientLowFloor ? 2.5 : 0.12;
      const adaptHigh = highE < this.ambientHighFloor ? 2.5 : 0.12;
      this.ambientLowFloor += (lowE - this.ambientLowFloor) * Math.min(1.0, dt * adaptLow);
      this.ambientHighFloor += (highE - this.ambientHighFloor) * Math.min(1.0, dt * adaptHigh);

      // Excess above ambient floor (speaker bleed is tracked into ambient floor cleanly)
      const lowExcess = Math.max(0, lowE - this.ambientLowFloor * 1.45 - 0.05) * lowBroad;
      const highExcess = Math.max(0, highE - this.ambientHighFloor * 1.55 - 0.036) * highBroad;

      // Speech / tonal rejection: human voices concentrate strongly in 350-1150 Hz
      const speechRatio = midE / Math.max(0.04, lowE + highE);
      const breathPurity = speechRatio > 1.25 ? 0.18 : 1.0;

      // Combine wind-buffet (close strong blow) + airy hiss (gentle blow from 10-25cm)
      const rawBreath = Math.min(1.0, (lowExcess * 3.8 + highExcess * 4.6) * breathPurity);

      // Smooth fast attack, natural decay
      const attack = rawBreath > this.breathLevel ? 14.0 : 5.5;
      this.breathLevel += (rawBreath - this.breathLevel) * Math.min(1.0, dt * attack);

      const peakRate = rawBreath > this.breathPeak ? 22.0 : 9.0;
      this.breathPeak += (rawBreath - this.breathPeak) * Math.min(1.0, dt * peakRate);

      return { level: this.breathLevel, peak: this.breathPeak };
    }

    // --- Per-Frame Synchronization with Fire Physics ---

    update(dt, state) {
      const breath = this._sampleBreath(dt);

      if (!this.enabled || !this.initialized || !this.ctx || this.ctx.state !== 'running') {
        return breath;
      }

      const now = this.ctx.currentTime;
      const {
        intensity = 0.55,
        emberHeat = 0.6,
        surge = 0.5,
        breeze = 0.0,
        timeScale = 1.0,
        cameraDist = 1.25,
        fadeMul = 1.0,
        breathBoost = 0.0,
      } = state;

      // Physical inverse-distance loudness attenuation & atmospheric high-frequency air absorption
      const distGain = Math.min(1.35, 1.05 / Math.pow(Math.max(0.25, cameraDist), 0.72));
      const airCutoff = Math.max(1900, Math.min(15000, 11500 / Math.pow(Math.max(0.35, cameraDist), 0.75)));
      this.masterFilter.frequency.setTargetAtTime(airCutoff, now, 0.08);

      const masterTarget = this.volume * fadeMul * distGain * 0.92;
      this.masterGain.gain.setTargetAtTime(masterTarget, now, 0.06);

      // Effective fire acoustic energy (intensity + real-time 1/f surge + oxygen breath boost)
      const normInt = Math.min(1.5, intensity);
      const liveFire = Math.min(1.6, normInt * (0.72 + 0.56 * surge) + breathBoost * 0.75);

      // 1. Deep warm flame rumble
      const rumbleAmt = Math.pow(Math.max(0, liveFire), 0.9) * 0.56;
      const rumbleFreq = 95 + 145 * Math.min(1.4, liveFire) + Math.abs(breeze) * 28 + breathBoost * 90;
      this.rumbleGain.gain.setTargetAtTime(rumbleAmt, now, 0.06);
      this.rumbleFilter.frequency.setTargetAtTime(Math.min(420, rumbleFreq), now, 0.06);

      // 2. Dancing mid-band flame flutter / whoosh
      const flutterAmt = Math.pow(Math.max(0, liveFire), 1.05) * (0.14 + 0.14 * Math.abs(breeze) + 0.16 * surge);
      const flutterFreq = 260 + 240 * surge + Math.abs(breeze) * 140 + breathBoost * 210;
      this.flutterGain.gain.setTargetAtTime(flutterAmt, now, 0.05);
      this.flutterFilter.frequency.setTargetAtTime(Math.min(980, flutterFreq), now, 0.05);

      // 3. Delicate charcoal & ember sizzle (lingers warmly even when flames are tiny!)
      const sizzleAmt = Math.pow(Math.max(0, emberHeat), 0.85) * (0.022 + 0.030 * breathBoost);
      this.sizzleGain.gain.setTargetAtTime(sizzleAmt, now, 0.08);

      // 4. Airy oxygen draft whoosh when blowing on the fire
      const whooshAmt = Math.pow(breath.level, 0.85) * 0.34 * (0.35 + 0.65 * Math.min(1, emberHeat + 0.3));
      const whooshFreq = 380 + breath.level * 580;
      this.breathWhooshGain.gain.setTargetAtTime(whooshAmt, now, 0.04);
      this.breathWhooshFilter.frequency.setTargetAtTime(whooshFreq, now, 0.04);

      // 5. Stochastic charcoal & wood crackle scheduler
      // Rate scales with ember heat, timeScale (clamped gently so 8x doesn't clip), and breath oxygen boost!
      if (fadeMul > 0.02 && emberHeat > 0.05 && this.volume > 0.01) {
        const speedFactor = Math.pow(Math.max(0.15, Math.min(4.0, timeScale)), 0.65);
        const cracklesPerSec = (1.6 + 5.8 * Math.min(1.4, emberHeat) + 9.5 * breathBoost) * speedFactor;
        this.crackleAccum += dt * cracklesPerSec;

        let fired = 0;
        while (this.crackleAccum >= this.nextCrackleThreshold && fired < 3) {
          this.crackleAccum -= this.nextCrackleThreshold;
          // Exponential-like inter-arrival time for authentic random campfire snapping
          this.nextCrackleThreshold = 0.22 + (-Math.log(Math.max(0.05, Math.random()))) * 0.85;
          const strength = (0.55 + 0.45 * Math.min(1.3, emberHeat)) * (1.0 + 0.55 * breathBoost);
          this._spawnCrackleEvent(strength, Math.min(1.2, distGain));
          fired++;
        }
        if (this.crackleAccum > 3.0) this.crackleAccum = 0;
      }

      return breath;
    }
  }

  global.FireAudioEngine = FireAudioEngine;
})(window);
