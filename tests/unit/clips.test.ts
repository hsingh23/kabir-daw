import { describe, expect, it } from 'vitest';
import { getClipNotes, quantizeNotes, splitClip } from '../../services/utils';
import { Clip } from '../../types';

const clip = (updates: Partial<Clip>): Clip => ({
    id: 'c1', trackId: 't1', name: 'Clip', start: 0, offset: 0, duration: 4, fadeIn: 0, fadeOut: 0, ...updates
});
const note = (start: number, duration: number, pitch = 60) => ({ note: pitch, velocity: 100, start, duration });
const spans = (notes: { start: number; duration: number }[]) => notes.map(n => [n.start, n.duration]);

describe('getClipNotes', () => {
    it('repeats the pattern until the clip ends', () => {
        const c = clip({ start: 10, duration: 5, loopLength: 2, notes: [note(0, 1), note(1.5, 1)] });
        expect(spans(getClipNotes(c, 0, 100))).toEqual([[10, 1], [12, 1], [14, 1], [11.5, 1], [13.5, 1]]);
    });

    it('gives each note once over adjoining windows', () => {
        const c = clip({ start: 0.1, duration: 30, loopLength: 0.3, notes: [note(0, 0.1), note(0.15, 0.1)] });
        let seen = 0;
        for (let i = 0; i < 2000; i++) seen += getClipNotes(c, i * 0.016, (i + 1) * 0.016).length;
        expect(seen).toBe(200);
    });

    it('skips what was trimmed off the start', () => {
        const c = clip({ start: 1, offset: 1, duration: 1, loopLength: 2, notes: [note(0, 0.5), note(1, 0.5)] });
        expect(spans(getClipNotes(c, 0, 100))).toEqual([[1, 0.5]]);
    });
});

describe('splitClip', () => {
    it('continues a sped-up clip where the first half stopped', () => {
        const [a, b] = splitClip(clip({ start: 2, offset: 1, speed: 2 }), 3);
        expect([a.start, a.duration, a.offset]).toEqual([2, 1, 1]);
        expect([b.start, b.duration, b.offset]).toEqual([3, 3, 3]);
    });

    it('cuts a note held across the split in two', () => {
        const [a, b] = splitClip(clip({ notes: [note(0, 3), note(3, 1)] }), 1);
        expect(spans(a.notes!)).toEqual([[0, 1]]);
        expect(spans(b.notes!)).toEqual([[0, 2], [2, 1]]);
    });

    it('keeps the repeats of a looped clip on both sides', () => {
        const looped = clip({ duration: 4, loopLength: 1, notes: [note(0, 0.5)] });
        const [a, b] = splitClip(looped, 2);
        const both = [...getClipNotes(a, 0, 100), ...getClipNotes(b, 0, 100)];
        expect(spans(both)).toEqual(spans(getClipNotes(looped, 0, 100)));
    });
});

it('quantizeNotes snaps to the grid it is given', () => {
    const grid = 60 / 100 / 4; // 1/16 at 100 BPM
    const [n] = quantizeNotes([note(0.29, 0.01)], grid);
    expect(n.start).toBeCloseTo(0.3, 5);
    expect(n.duration).toBeCloseTo(0.15, 5);
});
