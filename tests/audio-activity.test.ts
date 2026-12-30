import { describe, it, expect } from 'vitest';
import { computeAudioActivity, isQuietActivity } from '../src/services/audio-activity';
describe('audio activity UI gate', () => {
  it('computes RMS, peak and active fraction, including empty/short input', () => {
    expect(computeAudioActivity(new Float32Array())).toEqual({rms:0,peak:0,activeRatio:0});
    const a=computeAudioActivity(new Float32Array([0,.02,-.02,0]));
    expect(a.rms).toBeCloseTo(Math.sqrt(.0002));expect(a.peak).toBeCloseTo(.02);expect(a.activeRatio).toBe(.5);
    expect(computeAudioActivity(new Float32Array([.5])).rms).toBe(.5);
  });
  it('suppresses silence/noise but preserves short peaks and quiet speech', () => {
    expect(isQuietActivity(computeAudioActivity(new Float32Array(16000).fill(.001)))).toBe(true);
    const pop=new Float32Array(16000);pop[5]=.1;expect(isQuietActivity(computeAudioActivity(pop))).toBe(false);
    expect(isQuietActivity({rms:.004,peak:.01,activeRatio:0})).toBe(false);
    expect(isQuietActivity(computeAudioActivity(new Float32Array([NaN])))).toBe(false);
  });
});
