
import { AutomationPoint, Clip, Track, ProjectState, TanpuraState, TablaState } from '../types';
import { audioBufferToWav } from './utils';
import { SynthVoice } from './SynthVoice';
import { AudioRecorder } from './AudioRecorder';
import { makeDistortionCurve, EQ_FREQS, shallowEqual, getAutomationValueAtTime, getClipNotes, noteToFreq } from './utils';

const MAX_LATE = 0.1; // notes later than this (a tab back from the background) are dropped, not played in a burst
const SCHEDULE_AHEAD_TIME = 0.15; // 150ms

const NOTE_FREQS: Record<string, number> = {
  'C': 261.63, 'C#': 277.18, 'D': 293.66, 'D#': 311.13, 'E': 329.63, 'F': 349.23,
  'F#': 369.99, 'G': 392.00, 'G#': 415.30, 'A': 440.00, 'A#': 466.16, 'B': 493.88
};

const NO_PRE_SENDS: Track['sendConfig'] = { reverbPre: false, delayPre: false, chorusPre: false };

export class TrackChannel {
    public input: GainNode;
    public distortion: WaveShaperNode;
    public eqLow: BiquadFilterNode;
    public eqMid: BiquadFilterNode;
    public eqHigh: BiquadFilterNode;
    public compressor: DynamicsCompressorNode;
    public preFaderTap: GainNode;
    public gain: GainNode;
    public panner: StereoPannerNode;
    public analyser: AnalyserNode;
    
    public reverbSendPre: GainNode;
    public reverbSendPost: GainNode;
    public delaySendPre: GainNode;
    public delaySendPost: GainNode;
    public chorusSendPre: GainNode;
    public chorusSendPost: GainNode;

    private cache = {
        mix: { 
            volume: -1, 
            pan: -100, 
            effectiveMute: false 
        },
        processing: {
            distortion: -1,
            eq: { low: -100, mid: -100, high: -100 },
            compressor: undefined as Track['compressor']
        },
        routing: {
            sends: { reverb: -1, delay: -1, chorus: -1 },
            sendConfig: { reverbPre: false, delayPre: false, chorusPre: false }
        }
    };

    public activeVoices: Map<number, SynthVoice> = new Map();

    constructor(private ctx: BaseAudioContext, destination: AudioNode, private busNodes: { reverb: AudioNode, delay: AudioNode, chorus: AudioNode }) {
        this.input = ctx.createGain();
        this.distortion = ctx.createWaveShaper();
        this.eqLow = ctx.createBiquadFilter();
        this.eqMid = ctx.createBiquadFilter();
        this.eqHigh = ctx.createBiquadFilter();
        this.compressor = ctx.createDynamicsCompressor();
        this.preFaderTap = ctx.createGain();
        this.gain = ctx.createGain();
        this.panner = ctx.createStereoPanner();
        this.analyser = ctx.createAnalyser();

        this.reverbSendPre = ctx.createGain();
        this.reverbSendPost = ctx.createGain();
        this.delaySendPre = ctx.createGain();
        this.delaySendPost = ctx.createGain();
        this.chorusSendPre = ctx.createGain();
        this.chorusSendPost = ctx.createGain();

        this.eqLow.type = 'lowshelf'; this.eqLow.frequency.value = EQ_FREQS.low;
        this.eqMid.type = 'peaking'; this.eqMid.frequency.value = EQ_FREQS.mid;
        this.eqHigh.type = 'highshelf'; this.eqHigh.frequency.value = EQ_FREQS.high;
        this.analyser.fftSize = 512;
        this.distortion.curve = null;

        this.input.connect(this.distortion);
        this.distortion.connect(this.eqLow);
        this.eqLow.connect(this.eqMid);
        this.eqMid.connect(this.eqHigh);
        this.eqHigh.connect(this.compressor);
        this.compressor.connect(this.preFaderTap); 
        this.preFaderTap.connect(this.gain);
        this.gain.connect(this.panner);
        this.panner.connect(this.analyser);
        this.panner.connect(destination);

        this.preFaderTap.connect(this.reverbSendPre);
        this.preFaderTap.connect(this.delaySendPre);
        this.preFaderTap.connect(this.chorusSendPre);
        
        this.panner.connect(this.reverbSendPost);
        this.panner.connect(this.delaySendPost);
        this.panner.connect(this.chorusSendPost);

        this.reverbSendPre.connect(busNodes.reverb);
        this.reverbSendPost.connect(busNodes.reverb);
        this.delaySendPre.connect(busNodes.delay);
        this.delaySendPost.connect(busNodes.delay);
        this.chorusSendPre.connect(busNodes.chorus);
        this.chorusSendPost.connect(busNodes.chorus);
    }

    // smooth: false sets every value at once (offline render: nothing is sounding yet)
    update(track: Track, time: number, effectiveMute: boolean, smooth = true) {
        const now = time;
        const rampTime = smooth ? 0.02 : 0;
        const eqRampTime = smooth ? 0.1 : 0;

        if (this.cache.mix.volume !== track.volume || this.cache.mix.effectiveMute !== effectiveMute) {
            const targetVol = effectiveMute ? 0 : track.volume;
            this.gain.gain.cancelScheduledValues(now); // automation scheduled ahead would undo a mute
            this.gain.gain.setTargetAtTime(targetVol, now, rampTime);
            this.cache.mix.volume = track.volume;
            this.cache.mix.effectiveMute = effectiveMute;
        }

        if (this.cache.mix.pan !== track.pan) {
            this.panner.pan.setTargetAtTime(track.pan, now, rampTime);
            this.cache.mix.pan = track.pan;
        }

        if (!shallowEqual(this.cache.processing.eq, track.eq)) {
            this.eqLow.gain.setTargetAtTime(track.eq.low, now, eqRampTime);
            this.eqMid.gain.setTargetAtTime(track.eq.mid, now, eqRampTime);
            this.eqHigh.gain.setTargetAtTime(track.eq.high, now, eqRampTime);
            this.cache.processing.eq = { ...track.eq };
        }

        if (!shallowEqual(this.cache.processing.compressor, track.compressor)) {
            if (track.compressor?.enabled) {
                this.compressor.threshold.value = track.compressor.threshold;
                this.compressor.ratio.value = track.compressor.ratio;
                this.compressor.attack.value = track.compressor.attack;
                this.compressor.release.value = track.compressor.release;
            } else {
                this.compressor.threshold.value = 0;
                this.compressor.ratio.value = 1;
            }
            this.cache.processing.compressor = track.compressor ? { ...track.compressor } : undefined;
        }

        if (this.cache.processing.distortion !== track.distortion) {
            this.distortion.curve = makeDistortionCurve(track.distortion || 0);
            this.cache.processing.distortion = track.distortion || 0;
        }

        const sendConfig = track.sendConfig ?? NO_PRE_SENDS; // projects saved before it existed
        if (!shallowEqual(this.cache.routing.sends, track.sends) || !shallowEqual(this.cache.routing.sendConfig, sendConfig)) {
            const updateSendNode = (preNode: GainNode, postNode: GainNode, val: number, isPre: boolean) => {
                const targetPre = isPre ? val : 0;
                const targetPost = isPre ? 0 : val;
                preNode.gain.setTargetAtTime(targetPre, now, rampTime);
                postNode.gain.setTargetAtTime(targetPost, now, rampTime);
            };

            updateSendNode(this.reverbSendPre, this.reverbSendPost, track.sends.reverb, sendConfig.reverbPre);
            updateSendNode(this.delaySendPre, this.delaySendPost, track.sends.delay, sendConfig.delayPre);
            updateSendNode(this.chorusSendPre, this.chorusSendPost, track.sends.chorus, sendConfig.chorusPre);

            this.cache.routing.sends = { ...track.sends };
            this.cache.routing.sendConfig = { ...sendConfig };
        }
    }

    disconnect() {
        this.input.disconnect();
        this.panner.disconnect();
        this.reverbSendPre.disconnect();
        this.reverbSendPost.disconnect();
        this.delaySendPre.disconnect();
        this.delaySendPost.disconnect();
        this.chorusSendPre.disconnect();
        this.chorusSendPost.disconnect();
        
        this.activeVoices.forEach(v => v.disconnect());
        this.activeVoices.clear();
    }
}

function createImpulseResponse(ctx: BaseAudioContext): AudioBuffer {
    const rate = ctx.sampleRate;
    const length = rate * 2.0; 
    const impulse = ctx.createBuffer(2, length, rate);
    const L = impulse.getChannelData(0);
    const R = impulse.getChannelData(1);
    for (let i = 0; i < length; i++) {
        const decay = Math.pow(1 - i / length, 3);
        L[i] = (Math.random() * 2 - 1) * decay;
        R[i] = (Math.random() * 2 - 1) * decay;
    }
    return impulse;
}

// Master chain and FX buses, for playback and for export. The caller connects masterLimiter to its output.
function createMixBus(ctx: BaseAudioContext) {
    const masterGain = ctx.createGain();
    const masterCompressor = ctx.createDynamicsCompressor();
    const masterLimiter = ctx.createDynamicsCompressor();
    const masterLow = ctx.createBiquadFilter();
    const masterMid = ctx.createBiquadFilter();
    const masterHigh = ctx.createBiquadFilter();

    masterLow.type = 'lowshelf';
    masterLow.frequency.value = EQ_FREQS.low;
    masterMid.type = 'peaking';
    masterMid.frequency.value = EQ_FREQS.mid;
    masterHigh.type = 'highshelf';
    masterHigh.frequency.value = EQ_FREQS.high;

    masterLimiter.threshold.value = -0.5;
    masterLimiter.knee.value = 0;
    masterLimiter.ratio.value = 20;
    masterLimiter.attack.value = 0.001;
    masterLimiter.release.value = 0.1;

    masterGain.connect(masterLow);
    masterLow.connect(masterMid);
    masterMid.connect(masterHigh);
    masterHigh.connect(masterCompressor);
    masterCompressor.connect(masterLimiter);

    const reverbInput = ctx.createGain();
    const reverbNode = ctx.createConvolver();
    const reverbReturn = ctx.createGain();
    reverbNode.buffer = createImpulseResponse(ctx);
    reverbInput.connect(reverbNode);
    reverbNode.connect(reverbReturn);
    reverbReturn.connect(masterGain);

    const delayInput = ctx.createGain();
    const delayNode = ctx.createDelay(1.0);
    const delayFeedback = ctx.createGain();
    const delayReturn = ctx.createGain();
    delayNode.delayTime.value = 0.3;
    delayFeedback.gain.value = 0.4;
    delayInput.connect(delayNode);
    delayNode.connect(delayFeedback);
    delayFeedback.connect(delayNode);
    delayNode.connect(delayReturn);
    delayReturn.connect(masterGain);

    const chorusInput = ctx.createGain();
    const chorusReturn = ctx.createGain();
    const chorusDelay = ctx.createDelay(0.1);
    const chorusOsc = ctx.createOscillator();
    const chorusGain = ctx.createGain();
    chorusDelay.delayTime.value = 0.03;
    chorusOsc.frequency.value = 1.5;
    chorusGain.gain.value = 0.002;
    chorusOsc.connect(chorusGain);
    chorusGain.connect(chorusDelay.delayTime);
    chorusOsc.start();
    chorusInput.connect(chorusDelay);
    chorusDelay.connect(chorusReturn);
    chorusReturn.connect(masterGain);

    return {
        masterGain, masterLow, masterMid, masterHigh, masterCompressor, masterLimiter,
        reverbInput, reverbNode, reverbReturn,
        delayInput, delayNode, delayFeedback, delayReturn,
        chorusInput, chorusReturn, chorusOsc, chorusGain
    };
}

// Plays an audio clip from `elapsed` seconds into it. Clip times are timeline seconds, clip.offset is buffer seconds.
function startClipSource(ctx: BaseAudioContext, buffer: AudioBuffer, clip: Clip, destination: AudioNode, clipStart: number, elapsed: number) {
    const source = ctx.createBufferSource();
    const speed = clip.speed || 1;
    const detune = clip.detune || 0;
    const rate = speed * Math.pow(2, detune / 1200);
    source.buffer = buffer;
    source.playbackRate.value = speed;
    source.detune.value = detune;

    const gain = ctx.createGain();
    source.connect(gain);
    gain.connect(destination);

    const level = clip.gain ?? 1;
    const start = Math.max(0, clipStart + elapsed); // a negative time throws, and rounding can give one at context time 0
    const end = clipStart + clip.duration;
    const fadeOutStart = clip.duration - clip.fadeOut;
    let startLevel = level;
    if (elapsed < clip.fadeIn) startLevel = level * (elapsed / clip.fadeIn);
    else if (elapsed > fadeOutStart) startLevel = level * ((clip.duration - elapsed) / clip.fadeOut);
    gain.gain.setValueAtTime(startLevel, start);
    if (elapsed < clip.fadeIn) gain.gain.linearRampToValueAtTime(level, clipStart + clip.fadeIn);
    if (clip.fadeOut > 0) {
        if (elapsed < fadeOutStart) gain.gain.setValueAtTime(level, clipStart + fadeOutStart);
        gain.gain.linearRampToValueAtTime(0, end);
    }

    const bufferOffset = ((clip.offset || 0) + elapsed * rate) % buffer.duration;
    source.loop = bufferOffset + (end - start) * rate > buffer.duration + 0.001;
    source.start(start, bufferOffset);
    source.stop(end);
    return { source, gain };
}

// Volume automation between two timeline times; `at` turns a timeline time into a context time.
function scheduleAutomation(param: AudioParam, points: AutomationPoint[], from: number, to: number, at: (time: number) => number) {
    const sorted = [...points].sort((a, b) => a.time - b.time);
    param.setValueAtTime(getAutomationValueAtTime(sorted, from, 1), at(from));
    let previous = sorted.findLast(p => p.time <= from);
    for (const point of sorted) {
        if (point.time <= from || point.time >= to) continue;
        if (previous?.curve === 'step') param.setValueAtTime(point.value, at(point.time));
        else param.linearRampToValueAtTime(point.value, at(point.time));
        previous = point;
    }
    param.linearRampToValueAtTime(getAutomationValueAtTime(sorted, to, 1), at(to));
}

export class AudioEngine {
  ctx: AudioContext;
  
  // Master Chain
  masterGain: GainNode;
  masterCompressor: DynamicsCompressorNode;
  masterLimiter: DynamicsCompressorNode;
  masterLow: BiquadFilterNode;
  masterMid: BiquadFilterNode;
  masterHigh: BiquadFilterNode;
  masterAnalyser: AnalyserNode;
  
  // FX Buses
  reverbNode: ConvolverNode;
  reverbInput: GainNode;
  reverbReturn: GainNode;
  
  delayNode: DelayNode;
  delayInput: GainNode;
  delayReturn: GainNode;
  delayFeedback: GainNode;
  
  chorusInput: GainNode;
  chorusReturn: GainNode;
  chorusOsc: OscillatorNode;
  chorusGain: GainNode;
  
  // Input Monitoring
  inputAnalyser: AnalyserNode;
  monitorGain: GainNode;
  
  // Metronome
  metronomeGain: GainNode;
  metronomeBuffers: Map<string, AudioBuffer> = new Map();
  
  // State
  buffers: Map<string, AudioBuffer> = new Map();
  trackChannels: Map<string, TrackChannel> = new Map();
  activeSources: Map<string, { source: AudioBufferSourceNode; gain: GainNode }> = new Map();
  scheduledSynthVoices: Set<SynthVoice> = new Set();
  
  recorder: AudioRecorder;
  
  isPlaying: boolean = false;
  isInitialized: boolean = false;
  
  // Timing
  bpm: number = 120;
  timeSignature: [number, number] = [4, 4];
  metronomeEnabled: boolean = false;
  metronomeSound: 'beep' | 'click' | 'hihat' = 'beep';
  
  private _startTime: number = 0;
  private _pauseTime: number = 0;
  private _scheduledTime: number = 0;
  
  // Sequencer State
  currentStep: number = 0;
  private _nextNoteTime: number = 0;

  // Tanpura & Tabla State
  private tanpuraGain: GainNode;
  private tablaGain: GainNode;
  
  // Tanpura Procedural State
  private nextTanpuraNoteTime: number = 0;
  private currentTanpuraString: number = 0; // 0-3
  private tanpuraConfig: TanpuraState | null = null;

  // Tabla File State
  private tablaConfig: TablaState | null = null;
  private activeTablaSource: AudioBufferSourceNode | null = null;
  private tablaBufferCache: Map<string, AudioBuffer> = new Map();
  private currentTablaUrl: string | null = null;
  
  public get selectedInputDeviceId() { return this.recorder.selectedInputDeviceId; }
  public set selectedInputDeviceId(id: string | undefined) { this.recorder.selectedInputDeviceId = id; }

  constructor() {
    const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
    this.ctx = new AudioContextClass({ latencyHint: 'interactive' });
    
    const mix = createMixBus(this.ctx);
    this.masterGain = mix.masterGain;
    this.masterCompressor = mix.masterCompressor;
    this.masterLimiter = mix.masterLimiter;
    this.masterLow = mix.masterLow;
    this.masterMid = mix.masterMid;
    this.masterHigh = mix.masterHigh;
    this.reverbNode = mix.reverbNode;
    this.reverbInput = mix.reverbInput;
    this.reverbReturn = mix.reverbReturn;
    this.delayNode = mix.delayNode;
    this.delayInput = mix.delayInput;
    this.delayReturn = mix.delayReturn;
    this.delayFeedback = mix.delayFeedback;
    this.chorusInput = mix.chorusInput;
    this.chorusReturn = mix.chorusReturn;
    this.chorusOsc = mix.chorusOsc;
    this.chorusGain = mix.chorusGain;

    this.masterAnalyser = this.ctx.createAnalyser();
    this.masterAnalyser.fftSize = 2048;
    this.masterLimiter.connect(this.masterAnalyser);
    this.masterAnalyser.connect(this.ctx.destination);

    // --- Input Monitoring ---
    this.inputAnalyser = this.ctx.createAnalyser();
    this.inputAnalyser.fftSize = 1024;
    this.monitorGain = this.ctx.createGain();
    this.monitorGain.gain.value = 0; 
    this.monitorGain.connect(this.masterGain);

    // --- Metronome ---
    this.metronomeGain = this.ctx.createGain();
    this.metronomeGain.connect(this.masterGain);
    this.generateMetronomeSounds();

    // --- Instruments ---
    this.tanpuraGain = this.ctx.createGain();
    this.tanpuraGain.connect(this.reverbInput);
    this.tanpuraGain.connect(this.masterGain);

    this.tablaGain = this.ctx.createGain();
    this.tablaGain.connect(this.masterGain);

    // --- Recorder ---
    this.recorder = new AudioRecorder(this.ctx, this.inputAnalyser, this.monitorGain);
    
    this.isInitialized = true;
  }

  init() {
      if (this.ctx.state === 'suspended') {
          this.ctx.resume();
      }
  }

  async resumeContext() {
      if (this.ctx.state === 'suspended') {
          await this.ctx.resume();
      }
  }

  dispose() {
      this.stop();
      this.trackChannels.forEach(c => c.disconnect());
      this.trackChannels.clear();
      this.buffers.clear();
      this.tablaBufferCache.clear();
      
      try { this.chorusOsc.stop(); } catch(e) {}
      if (this.ctx.state !== 'closed') {
          this.ctx.close();
      }
      this.isInitialized = false;
  }

  // Test helper
  reset() {
      this.stop();
      this.trackChannels.forEach(c => c.disconnect());
      this.trackChannels.clear();
      this.buffers.clear();
      this.scheduledSynthVoices.clear();
      this.activeSources.clear();
      this.loadPromises.clear();
      this.isPlaying = false;
      this._pauseTime = 0;
      this._startTime = 0;
  }

  private loadPromises = new Map<string, Promise<AudioBuffer>>();

  loadAudio(key: string, blob: Blob): Promise<AudioBuffer> {
      if (this.buffers.has(key)) return Promise.resolve(this.buffers.get(key)!);
      if (this.loadPromises.has(key)) return this.loadPromises.get(key)!;

      const promise = (async () => {
          const arrayBuffer = await blob.arrayBuffer();
          const audioBuffer = await this.ctx.decodeAudioData(arrayBuffer);
          this.buffers.set(key, audioBuffer);
          return audioBuffer;
      })().finally(() => this.loadPromises.delete(key));

      this.loadPromises.set(key, promise);
      return promise;
  }

  clearBuffers() {
      this.buffers.clear();
      this.loadPromises.clear();
  }

  // --- Track Management ---
  getTrackChannel(trackId: string): TrackChannel {
      if (!this.trackChannels.has(trackId)) {
          const channel = new TrackChannel(
              this.ctx, 
              this.masterGain, 
              { reverb: this.reverbInput, delay: this.delayInput, chorus: this.chorusInput }
          );
          this.trackChannels.set(trackId, channel);
      }
      return this.trackChannels.get(trackId)!;
  }

  syncTracks(tracks: Track[]) {
      const activeIds = new Set(tracks.map(t => t.id));
      const isAnySolo = tracks.some(t => t.solo);

      for (const [id, channel] of this.trackChannels) {
          if (!activeIds.has(id)) {
              channel.disconnect();
              this.trackChannels.delete(id);
          }
      }

      tracks.forEach(track => {
          const channel = this.getTrackChannel(track.id);
          const effectiveMute = track.muted || (isAnySolo && !track.solo);
          channel.update(track, this.ctx.currentTime, effectiveMute);
      });
  }

  setTrackVolume(trackId: string, volume: number) {
      const channel = this.trackChannels.get(trackId);
      if (channel) {
          channel.gain.gain.cancelScheduledValues(this.ctx.currentTime);
          channel.gain.gain.setTargetAtTime(volume, this.ctx.currentTime, 0.02);
      }
  }

  setTrackPan(trackId: string, pan: number) {
      const channel = this.trackChannels.get(trackId);
      if (channel) {
          channel.panner.pan.cancelScheduledValues(this.ctx.currentTime);
          channel.panner.pan.setTargetAtTime(pan, this.ctx.currentTime, 0.02);
      }
  }

  setClipGain(clipId: string, gain: number) {
      const active = this.activeSources.get(clipId);
      if (active && this.ctx) {
          active.gain.gain.setTargetAtTime(gain, this.ctx.currentTime, 0.05);
      }
  }

  setMasterVolume(val: number) {
      this.masterGain.gain.setTargetAtTime(val, this.ctx.currentTime, 0.05);
  }

  setMetronomeVolume(val: number) {
      this.metronomeGain.gain.setTargetAtTime(val, this.ctx.currentTime, 0.1);
  }

  // --- Playback Control ---

  play(clips: Clip[], tracks: Track[], startTime: number = 0) {
      if (this.ctx.state === 'suspended') this.ctx.resume();
      
      this.stopSources();

      this.isPlaying = true;
      
      this._startTime = this.ctx.currentTime - startTime;
      this._scheduledTime = this.ctx.currentTime - 1e-6; // so that rounding doesn't drop a note right at startTime
      tracks.forEach(t => {
          if (t.automation?.volume?.length) this.getTrackChannel(t.id).gain.gain.cancelScheduledValues(this.ctx.currentTime);
      });
      
      const secondsPerStep = 60 / this.bpm / 4;
      this.currentStep = Math.ceil(startTime / secondsPerStep - 1e-6);
      this._nextNoteTime = this._startTime + this.currentStep * secondsPerStep;

      // Start Tanpura
      this.nextTanpuraNoteTime = this.ctx.currentTime + 0.1;
      this.currentTanpuraString = 0;

      // Start Tabla if enabled
      this.syncTablaPlayback();
  }

  pause() {
      this.isPlaying = false;
      this._pauseTime = this.ctx.currentTime - this._startTime;
      this.stopSources();
      this.stopTabla();
  }

  stop() {
      this.isPlaying = false;
      this._pauseTime = 0;
      this.stopSources();
      this.stopTabla();
  }

  private stopSources() {
      this.activeSources.forEach(({ source }) => {
          try { source.stop(); } catch(e) {}
          try { source.disconnect(); } catch(e) {}
      });
      this.activeSources.clear();
      
      this.scheduledSynthVoices.forEach(v => v.disconnect());
      this.scheduledSynthVoices.clear();
  }

  getCurrentTime(): number {
      if (!this.isPlaying) return this._pauseTime; 
      return this.ctx.currentTime - this._startTime;
  }

  getProjectTime(contextTime: number): number {
      return contextTime - this._startTime;
  }

  // --- Instrument Logic ---

  sequencerState: any = null;
  droneState: any = null;

  syncInstruments(sequencer: any, drone: any) {
      this.sequencerState = sequencer;
      this.droneState = drone;
  }

  // Call this separately from component to update config
  // New method for unified backing track handling
  syncBacking(tanpura: TanpuraState, tabla: TablaState) {
      this.tanpuraConfig = tanpura;
      
      const currentTime = this.ctx.currentTime;
      const tanpuraVol = tanpura.enabled ? tanpura.volume : 0;
      this.tanpuraGain.gain.setTargetAtTime(tanpuraVol, currentTime, 0.1);

      // Tabla Logic
      const tablaChanged = !shallowEqual(this.tablaConfig, tabla);
      this.tablaConfig = tabla;
      
      const tablaVol = tabla.enabled ? tabla.volume : 0;
      this.tablaGain.gain.setTargetAtTime(tablaVol, currentTime, 0.1);

      if (tablaChanged && tabla.enabled) {
          // If playing, we might need to swap the loop
          this.syncTablaPlayback();
      } else if (!tabla.enabled) {
          this.stopTabla();
      }

      if ((tanpura.enabled || tabla.enabled) && this.ctx.state === 'suspended') {
          this.ctx.resume();
      }
  }

  // --- Tabla Playback Logic ---

  private async syncTablaPlayback() {
      if (!this.tablaConfig || !this.tablaConfig.enabled) {
          this.stopTabla();
          return;
      }

      const { taal, key, bpm } = this.tablaConfig;
      const url = `https://audio.spardhaschoolofmusic.com/music/tabla/${taal}/${key}/${bpm}bpm.mp3`;

      if (url !== this.currentTablaUrl || !this.activeTablaSource) {
          this.currentTablaUrl = url;
          
          let buffer = this.tablaBufferCache.get(url);
          if (!buffer) {
              try {
                  const response = await fetch(url);
                  if (!response.ok) throw new Error("Failed to fetch tabla loop");
                  const arrayBuffer = await response.arrayBuffer();
                  buffer = await this.ctx.decodeAudioData(arrayBuffer);
                  this.tablaBufferCache.set(url, buffer);
              } catch (e) {
                  console.error("Tabla load error:", e);
                  return;
              }
          }

          // If still enabled and URL matches (race condition check), play
          if (this.tablaConfig.enabled && this.currentTablaUrl === url) {
              if (this.isPlaying) {
                  this.startTablaLoop(buffer);
              }
          }
      } else if (this.isPlaying && !this.activeTablaSource) {
          // URL match, buffer likely cached, just needs starting (e.g. play pressed)
          const buffer = this.tablaBufferCache.get(url);
          if (buffer) this.startTablaLoop(buffer);
      }
  }

  private startTablaLoop(buffer: AudioBuffer) {
      this.stopTabla(false); // Stop previous but don't clear URL tracking
      
      const source = this.ctx.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      source.connect(this.tablaGain);
      
      // From the top, not in phase with the project: tabla has its own BPM
      source.start(this.ctx.currentTime);
      this.activeTablaSource = source;
  }

  private stopTabla(clearUrl = true) {
      if (this.activeTablaSource) {
          try { this.activeTablaSource.stop(); } catch(e) {}
          try { this.activeTablaSource.disconnect(); } catch(e) {}
          this.activeTablaSource = null;
      }
      if (clearUrl) {
          this.currentTablaUrl = null;
      }
  }

  // --- Scheduler ---

  processSchedule(tracks: Track[], clips: Clip[]) {
      if (!this.isPlaying) return;

      const currentTime = this.ctx.currentTime;
      const schedulerWindowEnd = currentTime + SCHEDULE_AHEAD_TIME;
      const projectTimeEnd = schedulerWindowEnd - this._startTime;
      const projectTimeStart = currentTime - this._startTime;

      // 1. Schedule Clips
      clips.forEach(clip => {
          if (this.activeSources.has(clip.id)) return;
          if (clip.muted) return;

          if (clip.start >= projectTimeStart && clip.start < projectTimeEnd) {
              this.scheduleClip(clip, tracks);
          }
          else if (clip.start < projectTimeStart && (clip.start + clip.duration) > projectTimeStart) {
              const offset = projectTimeStart - clip.start;
              this.scheduleClip(clip, tracks, offset);
          }
      });

      // 2. Automation and MIDI notes: each moment of the timeline is scheduled once
      const from = Math.max(this._scheduledTime, currentTime - MAX_LATE) - this._startTime;
      this._scheduledTime = schedulerWindowEnd;
      const isAnySolo = tracks.some(t => t.solo);

      tracks.forEach(track => {
          if (track.muted || (isAnySolo && !track.solo)) return;
          if (track.automation?.volume?.length) {
              const param = this.getTrackChannel(track.id).gain.gain;
              scheduleAutomation(param, track.automation.volume, from, projectTimeEnd, time => Math.max(0, this._startTime + time));
          }
          if (track.type !== 'instrument' || !track.instrument) return;
          clips.forEach(clip => {
              if (clip.trackId !== track.id || clip.muted) return;
              for (const n of getClipNotes(clip, from, projectTimeEnd)) {
                  this.scheduleNote(track.id, n.note, n.start, n.duration, track.instrument, n.velocity);
              }
          });
      });

      // 3. Sequencer & Metronome
      while (this._nextNoteTime < schedulerWindowEnd) {
          const stepTime = this._nextNoteTime;
          const stepIndex = this.currentStep % 16;
          
          if (this.metronomeEnabled) {
              this.scheduleMetronome(stepTime, this.currentStep);
          }
          
          this.scheduleSequencer(stepIndex, stepTime);
          
          const secondsPerBeat = 60 / this.bpm;
          this._nextNoteTime += secondsPerBeat / 4; 
          this.currentStep++;
      }

      // 4. Procedural Tanpura (Legacy)
      if (this.tanpuraConfig?.enabled) {
          while (this.nextTanpuraNoteTime < schedulerWindowEnd) {
              const freqs = this.getTanpuraFreqs(this.tanpuraConfig);
              const freq = freqs[this.currentTanpuraString];
              this.playTanpuraNote(this.ctx, this.tanpuraGain, freq, this.nextTanpuraNoteTime, 2.0);
              
              const interval = 60 / this.tanpuraConfig.tempo;
              this.nextTanpuraNoteTime += interval;
              this.currentTanpuraString = (this.currentTanpuraString + 1) % 4;
          }
      }
  }

  // --- Helper Scheduling Methods ---

  private scheduleClip(clip: Clip, tracks: Track[], startOffset: number = 0) {
      if (clip.notes) return; 
      
      const buffer = this.buffers.get(clip.bufferKey!);
      if (!buffer) return;

      const track = tracks.find(t => t.id === clip.trackId);
      if (!track || track.muted) return;

      const channel = this.getTrackChannel(track.id);
      const { source, gain } = startClipSource(this.ctx, buffer, clip, channel.input, this._startTime + clip.start, startOffset);

      this.activeSources.set(clip.id, { source, gain });
      
      source.onended = () => {
          // After a seek the same clip already has a new source: leave that one tracked
          if (this.activeSources.get(clip.id)?.source === source) this.activeSources.delete(clip.id);
          try { gain.disconnect(); } catch(e) {}
      };
  }

  private scheduleMetronome(time: number, step: number) {
      const isBeat = step % 4 === 0;
      const soundKey = this.metronomeSound;
      const buffer = this.metronomeBuffers.get(soundKey) || this.metronomeBuffers.get('beep');
      
      if (!buffer) return;
      if (!isBeat && soundKey !== 'hihat' && soundKey !== 'click') return; 

      const source = this.ctx.createBufferSource();
      source.buffer = buffer;
      
      if (soundKey === 'beep') {
          source.playbackRate.value = isBeat ? 1.0 : 0.8;
      }
      
      const gain = this.ctx.createGain();
      gain.gain.value = isBeat ? 1.0 : 0.6;
      
      source.connect(gain);
      gain.connect(this.metronomeGain);
      source.start(time);
      source.stop(time + buffer.duration + 0.1);
  }

  private scheduleSequencer(stepIndex: number, time: number) {
      if (!this.sequencerState || !this.sequencerState.enabled) return;
      
      this.sequencerState.tracks.forEach((track: any) => {
          if (!track.muted && track.steps[stepIndex]) {
              this.playSample(track.sample, time, this.sequencerState!.volume * track.volume);
          }
      });
  }

  playSample(name: string, time: number, volume: number) {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.connect(gain);
      gain.connect(this.masterGain);
      
      if (name === 'kick') {
          osc.frequency.setValueAtTime(150, time);
          osc.frequency.exponentialRampToValueAtTime(0.01, time + 0.5);
          gain.gain.setValueAtTime(volume, time);
          gain.gain.exponentialRampToValueAtTime(0.01, time + 0.5);
          osc.start(time);
          osc.stop(time + 0.5);
      } else if (name === 'snare') {
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(100, time);
          gain.gain.setValueAtTime(volume, time);
          gain.gain.exponentialRampToValueAtTime(0.01, time + 0.2);
          osc.start(time);
          osc.stop(time + 0.2);
      } else if (name === 'hihat') {
          osc.type = 'square';
          osc.frequency.setValueAtTime(8000, time);
          gain.gain.setValueAtTime(volume * 0.3, time);
          gain.gain.exponentialRampToValueAtTime(0.01, time + 0.05);
          osc.start(time);
          osc.stop(time + 0.05);
      }
  }

  // --- Synthesis for Tanpura ---

  playTanpuraNote(ctx: BaseAudioContext, destination: AudioNode, freq: number, time: number, duration: number) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const filter = ctx.createBiquadFilter();

      osc.type = 'sawtooth';
      osc.frequency.value = freq;

      filter.type = 'lowpass';
      filter.frequency.value = 2000;
      filter.Q.value = 1;

      gain.gain.setValueAtTime(0, time);
      gain.gain.linearRampToValueAtTime(0.3, time + 0.5); 
      gain.gain.exponentialRampToValueAtTime(0.001, time + duration);

      osc.connect(filter);
      filter.connect(gain);
      gain.connect(destination);

      osc.start(time);
      osc.stop(time + duration);
  }

  getTanpuraFreqs(config: TanpuraState): number[] {
      const sa = NOTE_FREQS[config.key] || 261.63;
      const lowerSa = sa / 2;
      let firstStringFreq = sa * 0.75; 
      if (config.tuning === 'Ma') firstStringFreq = sa * (4/3) / 2; 
      if (config.tuning === 'Ni') firstStringFreq = sa * (15/8) / 2; 
      if (config.tuning === 'Pa') firstStringFreq = sa * 0.75; 
      return [firstStringFreq, sa, sa, lowerSa];
  }

  // --- MIDI Triggers ---

  triggerNoteAttack(trackId: string, note: number, config: any, velocity: number) {
      const channel = this.getTrackChannel(trackId);
      const voice = new SynthVoice(this.ctx, channel.input, config);
      
      this.triggerNoteRelease(trackId, note);
      voice.play(noteToFreq(note), velocity, this.ctx.currentTime, config);
      this.scheduledSynthVoices.add(voice);
      channel.activeVoices.set(note, voice);
  }

  triggerNoteRelease(trackId: string, note: number) {
      const channel = this.getTrackChannel(trackId);
      if (channel && channel.activeVoices) {
          const voice = channel.activeVoices.get(note);
          if (voice) {
              voice.triggerRelease();
              channel.activeVoices.delete(note);
              setTimeout(() => {
                  this.scheduledSynthVoices.delete(voice);
              }, (voice.config.release * 1000) + 200);
          }
      }
  }

  scheduleNote(trackId: string, note: number, time: number, duration: number, config: any, velocity: number) {
      const channel = this.getTrackChannel(trackId);
      const voice = new SynthVoice(this.ctx, channel.input, config);
      const startTime = Math.max(0, this._startTime + time);
      
      voice.play(noteToFreq(note), velocity, startTime, config);
      voice.triggerRelease(startTime + duration);
      this.scheduledSynthVoices.add(voice);
      voice.osc!.onended = () => {
          voice.disconnect();
          this.scheduledSynthVoices.delete(voice);
      };
  }

  // --- Misc ---

  async initInput(deviceId?: string) { await this.recorder.initInput(deviceId); }
  closeInput() { this.recorder.closeInput(); }
  async getAudioDevices() { return this.recorder.getAudioDevices(); }
  async startRecording(monitoring: boolean) { return this.recorder.start(monitoring); }
  async stopRecording() { return this.recorder.stop(); }
  setOutputDevice(deviceId: string) { if ((this.ctx as any).setSinkId) (this.ctx as any).setSinkId(deviceId).catch((e:any) => console.warn(e)); }

  async playCountIn(bars: number, bpm: number) {
      if (bars <= 0) return;
      const secondsPerBeat = 60 / bpm;
      const totalTime = bars * 4 * secondsPerBeat;
      
      const now = this.ctx.currentTime;
      for (let i = 0; i < bars * 4; i++) {
          this.scheduleMetronome(now + (i * secondsPerBeat), i * 4); // it counts in 16th steps
      }
      return new Promise<void>(resolve => setTimeout(resolve, totalTime * 1000));
  }

  private generateMetronomeSounds() {
      const rate = this.ctx.sampleRate;
      const beepLen = Math.floor(0.1 * rate);
      const beepBuf = this.ctx.createBuffer(1, beepLen, rate);
      const beepData = beepBuf.getChannelData(0);
      for(let i=0; i<beepLen; i++) beepData[i] = Math.sin(i * 0.1) * Math.exp(-i/(rate*0.015));
      this.metronomeBuffers.set('beep', beepBuf);

      const clickLen = Math.floor(0.05 * rate);
      const clickBuf = this.ctx.createBuffer(1, clickLen, rate);
      const clickData = clickBuf.getChannelData(0);
      for(let i=0; i<clickLen; i++) clickData[i] = (Math.random() * 0.2 + Math.sin(i * 0.3)) * Math.exp(-i/(rate*0.005));
      this.metronomeBuffers.set('click', clickBuf);

      const hatLen = Math.floor(0.05 * rate);
      const hatBuf = this.ctx.createBuffer(1, hatLen, rate);
      const hatData = hatBuf.getChannelData(0);
      for(let i=0; i<hatLen; i++) hatData[i] = (Math.random() * 2 - 1 - (i > 0 ? hatData[i-1] : 0) * 0.5) * Math.exp(-i/(rate*0.01));
      this.metronomeBuffers.set('hihat', hatBuf);
  }

  setMasterCompressor(threshold: number, ratio: number, knee: number, attack: number, release: number) {
      this.masterCompressor.threshold.value = threshold;
      this.masterCompressor.ratio.value = ratio;
      this.masterCompressor.knee.value = knee;
      this.masterCompressor.attack.value = attack;
      this.masterCompressor.release.value = release;
  }

  setMasterEq(low: number, mid: number, high: number) {
      this.masterLow.gain.setTargetAtTime(low, this.ctx.currentTime, 0.1);
      this.masterMid.gain.setTargetAtTime(mid, this.ctx.currentTime, 0.1);
      this.masterHigh.gain.setTargetAtTime(high, this.ctx.currentTime, 0.1);
  }

  setReverbLevel(val: number) { this.reverbReturn.gain.setTargetAtTime(val, this.ctx.currentTime, 0.1); }
  setDelayLevel(val: number) { this.delayReturn.gain.setTargetAtTime(val, this.ctx.currentTime, 0.1); }
  setChorusLevel(val: number) { this.chorusReturn.gain.setTargetAtTime(val, this.ctx.currentTime, 0.1); }

  measureInputLevel() {
      const array = new Uint8Array(this.inputAnalyser.frequencyBinCount);
      this.inputAnalyser.getByteTimeDomainData(array);
      let sum = 0;
      for (let i = 0; i < array.length; i++) {
          const val = (array[i] - 128) / 128;
          sum += val * val;
      }
      return Math.sqrt(sum / array.length);
  }

  measureTrackLevel(trackId: string) {
      const ch = this.trackChannels.get(trackId);
      if (!ch) return 0;
      const array = new Uint8Array(ch.analyser.frequencyBinCount);
      ch.analyser.getByteTimeDomainData(array);
      let sum = 0;
      for (let i = 0; i < array.length; i++) {
          const val = (array[i] - 128) / 128;
          sum += val * val;
      }
      return Math.sqrt(sum / array.length);
  }

  measureMasterLevel() {
      const array = new Uint8Array(this.masterAnalyser.frequencyBinCount);
      this.masterAnalyser.getByteTimeDomainData(array);
      let sum = 0;
      for (let i = 0; i < array.length; i++) {
          const val = (array[i] - 128) / 128;
          sum += val * val;
      }
      return Math.sqrt(sum / array.length);
  }

  processAudioBuffer(key: string, type: 'reverse' | 'normalize'): AudioBuffer {
      const source = this.buffers.get(key);
      if (!source) throw new Error("Buffer not found");
      
      const newBuffer = this.ctx.createBuffer(source.numberOfChannels, source.length, source.sampleRate);
      
      for (let i = 0; i < source.numberOfChannels; i++) {
          const data = source.getChannelData(i);
          const newData = new Float32Array(data);
          
          if (type === 'reverse') {
              newData.reverse();
          } else if (type === 'normalize') {
              let max = 0;
              for(let j=0; j<newData.length; j++) if(Math.abs(newData[j]) > max) max = Math.abs(newData[j]);
              if (max > 0) {
                  const gain = 1 / max;
                  for(let j=0; j<newData.length; j++) newData[j] *= gain;
              }
          }
          newBuffer.copyToChannel(newData, i);
      }
      return newBuffer;
  }

  // The playback graph and scheduling on an offline context. Sequencer, drone, tanpura and tabla are not exported.
  async renderProject(project: ProjectState): Promise<Blob | null> {
      const duration = Math.max(0, ...project.clips.map(c => c.start + c.duration)) + 2;
      const OfflineContext = window.OfflineAudioContext || (window as any).webkitOfflineAudioContext;
      const offlineCtx: OfflineAudioContext = new OfflineContext(2, Math.ceil(duration * 44100), 44100);

      const mix = createMixBus(offlineCtx);
      const { masterEq, masterCompressor, effects } = project;
      mix.masterLimiter.connect(offlineCtx.destination);
      mix.masterGain.gain.value = project.masterVolume;
      mix.masterLow.gain.value = masterEq.low;
      mix.masterMid.gain.value = masterEq.mid;
      mix.masterHigh.gain.value = masterEq.high;
      mix.masterCompressor.threshold.value = masterCompressor.threshold;
      mix.masterCompressor.ratio.value = masterCompressor.ratio;
      mix.masterCompressor.knee.value = masterCompressor.knee ?? 30;
      mix.masterCompressor.attack.value = masterCompressor.attack ?? 0.003;
      mix.masterCompressor.release.value = masterCompressor.release ?? 0.25;
      mix.reverbReturn.gain.value = effects.reverb;
      mix.delayReturn.gain.value = effects.delay;
      mix.chorusReturn.gain.value = effects.chorus;

      const isAnySolo = project.tracks.some(t => t.solo);
      for (const track of project.tracks) {
          if (track.muted || (isAnySolo && !track.solo)) continue;
          const channel = new TrackChannel(offlineCtx, mix.masterGain, { reverb: mix.reverbInput, delay: mix.delayInput, chorus: mix.chorusInput });
          channel.update(track, 0, false, false);
          if (track.automation?.volume?.length) {
              scheduleAutomation(channel.gain.gain, track.automation.volume, 0, duration, time => time);
          }

          for (const clip of project.clips) {
              if (clip.trackId !== track.id || clip.muted) continue;
              if (clip.notes) {
                  if (track.type !== 'instrument' || !track.instrument) continue;
                  for (const n of getClipNotes(clip, 0, duration)) {
                      const voice = new SynthVoice(offlineCtx, channel.input, track.instrument);
                      voice.play(noteToFreq(n.note), n.velocity, n.start, track.instrument);
                      voice.triggerRelease(n.start + n.duration);
                  }
              } else {
                  const buffer = clip.bufferKey && this.buffers.get(clip.bufferKey);
                  if (buffer) startClipSource(offlineCtx, buffer, clip, channel.input, clip.start, 0);
              }
          }
      }

      return audioBufferToWav(await offlineCtx.startRendering());
  }
}

export const audio = new AudioEngine();
