import { GoogleGenAI } from '@google/genai';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import type { WordTimestamp } from '../types';

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
});

const audioAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
});

const transcriptCache = new Map<string, { mtimeMs: number; words: WordTimestamp[]; source: 'gemini' | 'instrumental' }>();

function extractAudioSliceMp3(filePath: string, startSec: number, durationSec: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const tmpOut = path.join(os.tmpdir(), `kc_asr_${crypto.randomBytes(4).toString('hex')}.mp3`);
    const proc = spawn('ffmpeg', [
      '-y',
      '-loglevel', 'error',
      '-ss', Math.max(0, startSec).toFixed(2),
      '-t', Math.max(4, Math.min(62, durationSec)).toFixed(2),
      '-i', filePath,
      '-ac', '1',
      '-ar', '16000',
      '-b:a', '48k',
      tmpOut,
    ]);
    let stderr = '';
    proc.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
    proc.on('close', (code) => {
      if (code === 0 && fs.existsSync(tmpOut)) {
        const buf = fs.readFileSync(tmpOut);
        try { fs.unlinkSync(tmpOut); } catch { /* ignore */ }
        resolve(buf);
      } else {
        try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch { /* ignore */ }
        reject(new Error(stderr.trim() || `Audio slice extraction failed (${code})`));
      }
    });
    proc.on('error', reject);
  });
}

/**
 * Server-side verbatim word-level audio transcription using Gemini Interactions API.
 * Preserves exact heard lyrics/dialogue — never paraphrases or invents words.
 */
export async function transcribeAudioWindowWords(opts: {
  filePath: string;
  startOffsetSec: number;
  durationSec: number;
  fps?: number;
}): Promise<{ words: WordTimestamp[]; source: 'gemini' | 'instrumental'; rawTranscript?: string }> {
  const fps = opts.fps || 30;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return { words: [], source: 'instrumental' };
  }

  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(opts.filePath).mtimeMs; } catch { mtimeMs = 0; }
  const cacheKey = `${opts.filePath}:${opts.startOffsetSec.toFixed(2)}:${opts.durationSec.toFixed(1)}:${fps}`;
  const cached = transcriptCache.get(cacheKey);
  if (cached && cached.mtimeMs === mtimeMs) {
    return { words: cached.words, source: cached.source };
  }

  try {
    const mp3Buf = await extractAudioSliceMp3(opts.filePath, opts.startOffsetSec, opts.durationSec);
    const b64 = mp3Buf.toString('base64');

    // Step 1: Verbatim transcription using gemini-3.5-transcribe (v1beta audioAi)
    let verbatimText = '';
    try {
      const tr = await audioAi.interactions.create({
        model: 'gemini-3.5-transcribe',
        input: [
          { type: 'audio', data: b64, mime_type: 'audio/mp3' },
          { type: 'text', text: 'Transcribe the exact spoken words or sung lyrics verbatim. If instrumental with no vocals, return empty text.' },
        ],
        store: false,
      });
      verbatimText = (tr.output_text || '').trim();
    } catch {
      verbatimText = '';
    }

    // Step 2: Word-level timestamps aligned to the exact audio clip via gemini-helium structured JSON
    const prompt = [
      `Listen carefully to this ${opts.durationSec.toFixed(1)}-second audio clip.`,
      verbatimText
        ? `Reference verbatim transcript: "${verbatimText.slice(0, 600)}".`
        : 'Transcribe every clearly audible spoken word or sung lyric verbatim.',
      'Return exact word-level timestamps in seconds relative to 0.00s (the start of THIS audio clip).',
      'Preserve exact lyrics — NEVER paraphrase, summarize, or invent words.',
      'Mark is_impact=true only on shouted, emphasized, or beat-drop anchor words.',
      'If the clip is purely instrumental with no clear vocals, return an empty words array.',
    ].join(' ');

    const interaction = await ai.interactions.create({
      model: 'gemini-helium',
      input: [
        { type: 'audio', mime_type: 'audio/mp3', data: b64 },
        { type: 'text', text: prompt },
      ],
      generation_config: { thinking_level: 'low' },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            words: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  word: { type: 'string' },
                  start_sec: { type: 'number' },
                  end_sec: { type: 'number' },
                  is_impact: { type: 'boolean' },
                },
                required: ['word', 'start_sec', 'end_sec'],
              },
            },
          },
          required: ['words'],
        },
      },
      store: false,
    });

    const parsed = JSON.parse((interaction.output_text || '{"words":[]}').trim()) as {
      words?: Array<{ word: string; start_sec: number; end_sec: number; is_impact?: boolean }>;
    };

    const rawWords = Array.isArray(parsed.words) ? parsed.words : [];
    const words: WordTimestamp[] = [];
    for (const w of rawWords) {
      const clean = String(w.word || '').trim();
      if (!clean) continue;
      const sSec = Math.max(0, Math.min(opts.durationSec - 0.1, Number(w.start_sec) || 0));
      const eSec = Math.max(sSec + 0.14, Math.min(opts.durationSec, Number(w.end_sec) || sSec + 0.35));
      words.push({
        word: clean,
        start_sec: Number(sSec.toFixed(3)),
        end_sec: Number(eSec.toFixed(3)),
        start_frame: Math.round(sSec * fps),
        end_frame: Math.round(eSec * fps),
        is_impact: Boolean(w.is_impact),
      });
    }

    words.sort((a, b) => a.start_sec - b.start_sec);
    const source: 'gemini' | 'instrumental' = words.length > 0 ? 'gemini' : 'instrumental';
    transcriptCache.set(cacheKey, { mtimeMs, words, source });
    return { words, source, rawTranscript: verbatimText || undefined };
  } catch {
    return { words: [], source: 'instrumental' };
  }
}
