import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { audio } from '../../services/audio';
import { Clip, ProjectState, Track } from '../../types';

const makeTrack = (updates: Partial<Track> = {}): Track => ({
    id: 't1', type: 'audio', name: 'T1', volume: 0.8, pan: 0, muted: false, solo: false, color: '#000',
    eq: { low: 0, mid: 0, high: 0 },
    sends: { reverb: 0, delay: 0, chorus: 0 },
    sendConfig: { reverbPre: false, delayPre: false, chorusPre: false },
    ...updates
});
const synth = makeTrack({
    type: 'instrument',
    instrument: { type: 'synth', preset: 'sine', attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2 }
});
const audioClip = (updates: Partial<Clip> = {}): Clip => ({
    id: 'c1', trackId: 't1', name: 'Loop', start: 0, offset: 0, duration: 4, bufferKey: 'k1', fadeIn: 0, fadeOut: 0, ...updates
});
const midiClip = (updates: Partial<Clip> = {}): Clip => ({
    id: 'm1', trackId: 't1', name: 'Midi', start: 0, offset: 0, duration: 2, fadeIn: 0, fadeOut: 0,
    notes: [{ note: 60, velocity: 100, start: 0, duration: 0.5 }, { note: 64, velocity: 100, start: 1, duration: 3 }],
    ...updates
});

const ctx = audio.ctx as any;
const tickTo = (time: number, tracks: Track[], clips: Clip[]) => {
    while (ctx.currentTime < time) {
        ctx.currentTime += 0.016;
        audio.processSchedule(tracks, clips);
    }
};

describe('Clip playback', () => {
    let sources: any[];

    beforeEach(() => {
        vi.clearAllMocks();
        audio.reset();
        ctx.currentTime = 10.3;
        audio.bpm = 120;
        audio.metronomeEnabled = false;
        audio.buffers.set('k1', { duration: 8 } as any);
        sources = [];
        const create = Object.getPrototypeOf(ctx).createBufferSource;
        ctx.createBufferSource = () => {
            const source = { ...create.call(ctx), disconnect: vi.fn() };
            sources.push(source);
            return source;
        };
    });

    afterEach(() => {
        delete ctx.createBufferSource;
        vi.useRealTimers();
    });

    it('plays every note of a MIDI clip once, cut at the end of the clip', () => {
        const scheduleNote = vi.spyOn(audio, 'scheduleNote');
        audio.play([midiClip()], [synth], 0);
        tickTo(13, [synth], [midiClip()]);
        expect(scheduleNote.mock.calls.map((c: any[]) => c.slice(0, 4))).toEqual([
            ['t1', 60, 0, 0.5],
            ['t1', 64, 1, 1]
        ]);
        scheduleNote.mockRestore();
    });

    it('plays a sped-up clip for its whole length on the timeline', () => {
        const clip = audioClip({ speed: 2 });
        audio.play([clip], [makeTrack()], 0);
        audio.processSchedule([makeTrack()], [clip]);
        expect(sources[0].start.mock.calls[0][2]).toBe(undefined);
        expect(sources[0].stop).toHaveBeenCalledWith(expect.closeTo(14.3, 5));
        expect(sources[0].loop).toBe(false);
    });

    it('never asks for a time before the context started', () => {
        ctx.currentTime = 0;
        const track = { ...synth, automation: { volume: [{ id: 'a', time: 1, value: 0.5 }] } };
        const scheduled: number[] = [];
        const param = audio.getTrackChannel('t1').gain.gain as any;
        audio.play([midiClip()], [track], 0);
        audio.processSchedule([track], [midiClip()]);
        for (const [, time] of param.setValueAtTime.mock.calls) scheduled.push(time);
        for (const voice of audio.scheduledSynthVoices) scheduled.push((voice.osc as any).start.mock.calls[0][0]);
        expect(scheduled).toEqual([0, 0]);
    });

    it('repeats the audio when the clip is longer than it', () => {
        const clip = audioClip({ duration: 20 });
        audio.play([clip], [makeTrack()], 0);
        audio.processSchedule([makeTrack()], [clip]);
        expect(sources[0].loop).toBe(true);
    });

    it('starts inside a clip at the right place and fade level', () => {
        const clip = audioClip({ speed: 0.5, offset: 1, fadeIn: 2 });
        audio.play([clip], [makeTrack()], 1);
        audio.processSchedule([makeTrack()], [clip]);
        const [when, offset] = sources[0].start.mock.calls[0];
        expect(when).toBeCloseTo(10.3, 5);
        expect(offset).toBeCloseTo(1.5, 5);
        const { gain } = audio.activeSources.get('c1')!.gain as any;
        expect(gain.setValueAtTime.mock.calls[0][0]).toBeCloseTo(0.5, 5);
        expect(gain.linearRampToValueAtTime.mock.calls[0][1]).toBeCloseTo(11.3, 5);
    });

    it('keeps the new source of a clip when the one from before a seek ends', () => {
        const clip = audioClip();
        const tracks = [makeTrack()];
        audio.play([clip], tracks, 0);
        audio.processSchedule(tracks, [clip]);
        audio.play([clip], tracks, 2);
        audio.processSchedule(tracks, [clip]);
        sources[0].onended();
        audio.processSchedule(tracks, [clip]);
        expect(sources).toHaveLength(2);
        audio.stop();
        expect(sources[1].stop).toHaveBeenCalledTimes(2); // its end, then now
    });

    it('keeps metronome and sequencer on the grid when playback starts between steps', () => {
        const metronome = vi.spyOn(audio as any, 'scheduleMetronome');
        audio.metronomeEnabled = true;
        audio.play([], [], 0.05);
        tickTo(11, [], []);
        const calls = metronome.mock.calls as any[];
        expect(calls[0][1]).toBe(1);
        for (const [time, step] of calls) expect(audio.getProjectTime(time)).toBeCloseTo(step * 0.125, 5);
        metronome.mockRestore();
    });

    it('counts in on every beat and leaves the metronome setting alone', () => {
        vi.useFakeTimers();
        audio.playCountIn(1, 120);
        expect(sources.map(s => s.start.mock.calls[0][0])).toEqual([10.3, 10.8, 11.3, 11.8].map(t => expect.closeTo(t, 5)));
        expect(audio.metronomeEnabled).toBe(false);
    });

    it('does not let automation open a muted track', () => {
        const track = makeTrack({ automation: { volume: [{ id: 'a', time: 0, value: 1 }, { id: 'b', time: 4, value: 0 }] } });
        audio.play([], [track], 0);
        tickTo(10.4, [track], []);
        const param = audio.getTrackChannel('t1').gain.gain as any;
        expect(param.linearRampToValueAtTime.mock.calls.at(-1)[0]).toBeLessThan(1); // on its way down, not a jump at 4 s
        const muted = { ...track, muted: true };
        audio.syncTracks([muted]);
        expect(param.cancelScheduledValues).toHaveBeenCalledWith(ctx.currentTime);
        const before = param.linearRampToValueAtTime.mock.calls.length;
        tickTo(10.6, [muted], []);
        expect(param.linearRampToValueAtTime).toHaveBeenCalledTimes(before);
    });

    it('does not cut a scheduled note longer than its release', () => {
        vi.useFakeTimers();
        audio.play([], [], 0);
        audio.scheduleNote('t1', 60, 0, 5, synth.instrument, 100);
        const voice = [...audio.scheduledSynthVoices][0];
        vi.advanceTimersByTime(2000);
        expect(voice.isBusy).toBe(true);
    });

    it('releases a note that is played again before it was let go', () => {
        audio.triggerNoteAttack('t1', 60, synth.instrument, 100);
        const first = [...audio.scheduledSynthVoices][0];
        audio.triggerNoteAttack('t1', 60, synth.instrument, 100);
        expect(first.osc!.stop).toHaveBeenCalled();
    });

    it('loads tracks saved before pre-fader sends existed', () => {
        const { sendConfig, ...old } = makeTrack({ sends: { reverb: 0.4, delay: 0, chorus: 0 } });
        audio.syncTracks([old as Track]);
        expect(audio.getTrackChannel('t1').reverbSendPost.gain.setTargetAtTime).toHaveBeenCalledWith(0.4, expect.any(Number), expect.any(Number));
    });
});

describe('Export', () => {
    const Offline = window.OfflineAudioContext as any;
    let nodes: Record<string, any[]>;

    beforeEach(() => {
        nodes = {};
        (window as any).OfflineAudioContext = class extends Offline {
            constructor() {
                super();
                for (const kind of ['Oscillator', 'BufferSource', 'StereoPanner', 'BiquadFilter']) {
                    nodes[kind] = [];
                    const create = Offline.prototype[`create${kind}`];
                    (this as any)[`create${kind}`] = () => {
                        const node = create.call(this);
                        nodes[kind].push(node);
                        return node;
                    };
                }
            }
        };
        (globalThis as any).Worker = class {
            onmessage = (_: any) => {};
            postMessage() { queueMicrotask(() => this.onmessage({ data: new Blob(['wav']) })); }
            terminate() {}
        };
        audio.buffers.set('k1', { duration: 8 } as any);
    });

    afterEach(() => {
        (window as any).OfflineAudioContext = Offline;
        delete (globalThis as any).Worker;
    });

    const project = (tracks: Track[], clips: Clip[]) => ({
        tracks, clips, masterVolume: 1,
        masterEq: { low: 0, mid: 0, high: 0 },
        masterCompressor: { threshold: -24, ratio: 12 },
        effects: { reverb: 0.2, delay: 0, chorus: 0 }
    }) as unknown as ProjectState;

    it('renders pan, EQ, clip speed and fades as in playback', async () => {
        const track = makeTrack({ pan: -0.5, eq: { low: 6, mid: 0, high: 0 } });
        expect(await audio.renderProject(project([track], [audioClip({ speed: 2, start: 1 })]))).toBeInstanceOf(Blob);
        expect(nodes.StereoPanner[0].pan.setTargetAtTime).toHaveBeenCalledWith(-0.5, 0, 0);
        expect(nodes.BiquadFilter.filter(f => f.gain.setTargetAtTime.mock.calls.some((c: any[]) => c[0] === 6))).toHaveLength(1);
        expect(nodes.BufferSource[0].playbackRate.value).toBe(2);
        expect(nodes.BufferSource[0].stop).toHaveBeenCalledWith(5);
    });

    it('renders MIDI clips and only the soloed tracks', async () => {
        const solo = { ...synth, id: 't2', solo: true };
        await audio.renderProject(project([makeTrack(), solo], [audioClip(), midiClip({ trackId: 't2' })]));
        expect(nodes.BufferSource).toHaveLength(0);
        expect(nodes.Oscillator).toHaveLength(3); // the chorus LFO and two notes
    });
});
