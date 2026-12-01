import assert from 'node:assert/strict';
import { createMobileVoiceRuntime } from '../web-ui/src/mobile/mobile-voice-runtime.js';

// Exercise the converter through the same runtime object the Voice page receives.
const { _mobileXaiRealtimeDownsampleFloat32: pcm } = createMobileVoiceRuntime({
  __pmVoice: { room: {} }, window: {}, __pmRealtimeAgent: {}, __pmChat: {},
});
for (const [input, from, to, expected] of [
  [[], 48000, 24000, []],
  [[-2, -.5, NaN, .5, 2], 16000, 16000, [-32768, -16384, 0, 16383, 32767]],
  [[1, -1, .5, 1], 48000, 24000, [0, 24575]],
  [[.5, -1], 8000, 16000, [16383, 16383, -32768, -32768]],
  [[.5], 44100, 16000, [16383]],
]) {
  assert.deepEqual(pcm(new Float32Array(input), from, to), Int16Array.from(expected));
}
console.log('PASS mobile microphone PCM: empty, clipping, equal rates, downsample, upsample, short buffer');
