import type { TransitionSfxSpec } from '../types';

let sharedAudioCtx: AudioContext | null = null;
let cachedNoiseBuf: AudioBuffer | null = null;

function getAudioCtx(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  if (!sharedAudioCtx) {
    sharedAudioCtx = new Ctx();
  }
  if (sharedAudioCtx.state === 'suspended') {
    sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

function getWhiteNoiseBuffer(ctx: AudioContext): AudioBuffer {
  if (cachedNoiseBuf && cachedNoiseBuf.sampleRate === ctx.sampleRate) {
    return cachedNoiseBuf;
  }
  const len = Math.floor(ctx.sampleRate * 1.2);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) {
    data[i] = Math.random() * 2 - 1;
  }
  cachedNoiseBuf = buf;
  return buf;
}

/**
 * Plays a lightweight, procedurally synthesized anime AMV transition SFX in live preview
 * via Web Audio API without altering or ducking the original soundtrack.
 */
export function playTransitionSfx(sfx: TransitionSfxSpec | undefined, masterMuted = false): void {
  if (!sfx || sfx.kind === 'none' || masterMuted || sfx.volume <= 0.02) return;
  const ctx = getAudioCtx();
  if (!ctx) return;

  const now = ctx.currentTime + 0.005;
  const vol = Math.max(0.02, Math.min(0.85, sfx.volume * 0.55));
  const pitch = Math.max(0.55, Math.min(1.65, sfx.pitch || 1));

  try {
    if (sfx.kind === 'whoosh' || sfx.kind === 'swish') {
      const dur = sfx.kind === 'whoosh' ? 0.36 : 0.22;
      const src = ctx.createBufferSource();
      src.buffer = getWhiteNoiseBuffer(ctx);

      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.Q.setValueAtTime(sfx.kind === 'whoosh' ? 2.6 : 4.2, now);
      filter.frequency.setValueAtTime((sfx.kind === 'whoosh' ? 260 : 540) * pitch, now);
      filter.frequency.exponentialRampToValueAtTime((sfx.kind === 'whoosh' ? 2100 : 3400) * pitch, now + dur * 0.48);
      filter.frequency.exponentialRampToValueAtTime(320 * pitch, now + dur);

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(vol, now + dur * 0.42);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);

      src.connect(filter);
      filter.connect(gain);
      gain.connect(ctx.destination);
      src.start(now);
      src.stop(now + dur + 0.02);
    } else if (sfx.kind === 'impact' || sfx.kind === 'bass_hit') {
      const dur = sfx.kind === 'bass_hit' ? 0.42 : 0.3;
      // Sub-bass punch oscillator
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime((sfx.kind === 'bass_hit' ? 125 : 175) * pitch, now);
      osc.frequency.exponentialRampToValueAtTime(34 * pitch, now + dur);

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(vol * 1.15, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + dur + 0.02);

      // Crisp transient crack on impact
      if (sfx.kind === 'impact') {
        const noise = ctx.createBufferSource();
        noise.buffer = getWhiteNoiseBuffer(ctx);
        const hp = ctx.createBiquadFilter();
        hp.type = 'highpass';
        hp.frequency.setValueAtTime(1200 * pitch, now);
        const ng = ctx.createGain();
        ng.gain.setValueAtTime(vol * 0.6, now);
        ng.gain.exponentialRampToValueAtTime(0.0001, now + 0.09);
        noise.connect(hp);
        hp.connect(ng);
        ng.connect(ctx.destination);
        noise.start(now);
        noise.stop(now + 0.11);
      }
    } else if (sfx.kind === 'riser') {
      const dur = 0.44;
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(160 * pitch, now);
      osc.frequency.exponentialRampToValueAtTime(980 * pitch, now + dur);

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(420 * pitch, now);
      lp.frequency.exponentialRampToValueAtTime(3200 * pitch, now + dur);

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(vol * 0.65, now + dur * 0.86);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);

      osc.connect(lp);
      lp.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + dur + 0.02);
    } else if (sfx.kind === 'glitch') {
      const bursts = 4;
      for (let i = 0; i < bursts; i++) {
        const startT = now + i * 0.038;
        const osc = ctx.createOscillator();
        osc.type = i % 2 === 0 ? 'square' : 'sawtooth';
        osc.frequency.setValueAtTime((420 + ((i * 397) % 1300)) * pitch, startT);
        const g = ctx.createGain();
        g.gain.setValueAtTime(vol * 0.45, startT);
        g.gain.exponentialRampToValueAtTime(0.0001, startT + 0.032);
        osc.connect(g);
        g.connect(ctx.destination);
        osc.start(startT);
        osc.stop(startT + 0.036);
      }
    }
  } catch {
    // ignore Web Audio autoplay restrictions cleanly
  }
}
