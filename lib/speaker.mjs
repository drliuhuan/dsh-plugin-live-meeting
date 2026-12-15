// Speaker embedding and online clustering.
//
// SenseVoice transcribes words, not identities.  This module adds a separate
// CAM++ speaker-embedding stage: each VAD utterance becomes a 192-dimensional
// voice vector, and an online cosine clusterer groups similar vectors into
// "发言人 1/2/3".  It is deliberately NOT identity recognition: without an
// enrolled voiceprint it cannot know a person's name.  The panel lets the user
// rename a cluster after the fact, and those names flow into the minutes and
// Q&A context.
//
// sherpa-onnx-node ships with DSH.  It is loaded through the app's asar require
// so the plugin does not duplicate the native runtime or its ~20 MB DLLs.

import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const SPEAKER_MODEL = Object.freeze({
  name: 'campplus_zh_16k.onnx',
  bytes: 28281138,
  sha256: 'f682b514c05d947ee3fa91cd6ec6c5c7543479a128373fa29b1faedccd21fd11',
  urls: [
    'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx',
    'https://hf-mirror.com/csukuangfj/speaker-embedding-models/resolve/main/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx'
  ]
});

function requireCandidates() {
  const candidates = [];
  if (typeof process.resourcesPath === 'string' && process.resourcesPath.length > 0) {
    candidates.push(path.join(process.resourcesPath, 'app.asar', 'dsh', 'package.json'));
  }
  if (typeof process.env.DSH_APP_ASAR === 'string' && process.env.DSH_APP_ASAR.length > 0) {
    candidates.push(path.join(process.env.DSH_APP_ASAR, 'dsh', 'package.json'));
  }
  if (typeof process.execPath === 'string' && process.execPath.length > 0) {
    candidates.push(path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'package.json'));
  }
  return candidates;
}

let cachedSherpa;
let cachedSherpaError;

/** Load the DSH-shipped sherpa-onnx binding once. */
export function loadSherpa() {
  if (cachedSherpa !== undefined) return cachedSherpa;
  if (cachedSherpaError !== undefined) throw cachedSherpaError;
  for (const manifest of requireCandidates()) {
    try {
      const requireFromApp = createRequire(manifest);
      const sherpa = requireFromApp('sherpa-onnx-node');
      cachedSherpa = sherpa;
      return sherpa;
    } catch {
      // try the next location
    }
  }
  cachedSherpaError = Object.assign(new Error(
    '无法加载 DSH 自带的 sherpa-onnx 运行时，发言人区分已关闭（转写、校正和翻译不受影响）。'
  ), { code: 'SPEAKER_RUNTIME_MISSING' });
  throw cachedSherpaError;
}

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const handle = await fsp.open(file, 'r');
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hash.digest('hex');
}

/** Verify a CAM++ model at an arbitrary path (size + SHA-256). */
export async function verifySpeakerModel(file) {
  try {
    const stat = await fsp.stat(file);
    if (stat.size !== SPEAKER_MODEL.bytes) return false;
    return (await sha256File(file)) === SPEAKER_MODEL.sha256;
  } catch {
    return false;
  }
}

/**
 * Ensure the CAM++ Chinese/English speaker embedding model is on disk.
 *
 * @param {string} dataRoot writable meeting data directory.
 * @param {{ onProgress?: Function, signal?: AbortSignal, logger?: object, modelDir?: string }} [options]
 * @returns {Promise<string>} absolute model path.
 */
export async function ensureSpeakerModel(dataRoot, options = {}) {
  const explicit = typeof process.env.DSH_MEETING_SPEAKER_MODEL === 'string'
    ? process.env.DSH_MEETING_SPEAKER_MODEL.trim()
    : '';
  if (explicit.length > 0) {
    if (!(await verifySpeakerModel(explicit))) {
      throw Object.assign(new Error(`DSH_MEETING_SPEAKER_MODEL 指向的模型不可用：${explicit}`), { code: 'SPEAKER_MODEL_INVALID' });
    }
    return explicit;
  }

  const modelDir = options.modelDir || path.join(dataRoot, '.models');
  const target = path.join(modelDir, SPEAKER_MODEL.name);
  if (await verifySpeakerModel(target)) return target;
  // Keep existing installs working after the plugin moved its preferred model
  // directory to <plugin>/models: copy the verified legacy file once.
  const legacy = path.join(dataRoot, '.models', SPEAKER_MODEL.name);
  if (legacy !== target && (await verifySpeakerModel(legacy))) {
    await fsp.mkdir(modelDir, { recursive: true });
    await fsp.copyFile(legacy, target);
    return target;
  }
  await fsp.mkdir(modelDir, { recursive: true });

  let lastError;
  for (const url of SPEAKER_MODEL.urls) {
    const temp = `${target}.${process.pid}.${Date.now()}.part`;
    try {
      options.onProgress?.({ phase: 'downloading', completedBytes: 0, totalBytes: SPEAKER_MODEL.bytes, resource: SPEAKER_MODEL.name });
      const response = await fetch(url, {
        redirect: 'follow',
        signal: options.signal,
        headers: { 'user-agent': 'dsh-plugin-live-meeting/0.3' }
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const total = Number(response.headers.get('content-length')) || SPEAKER_MODEL.bytes;
      const handle = await fsp.open(temp, 'w');
      const hash = crypto.createHash('sha256');
      let written = 0;
      try {
        if (response.body) {
          for await (const chunk of response.body) {
            const buffer = Buffer.from(chunk);
            await handle.write(buffer);
            hash.update(buffer);
            written += buffer.length;
            if (written % (1024 * 1024) < buffer.length) {
              options.onProgress?.({ phase: 'downloading', completedBytes: written, totalBytes: total, resource: SPEAKER_MODEL.name });
            }
          }
        } else {
          const buffer = Buffer.from(await response.arrayBuffer());
          await handle.write(buffer);
          hash.update(buffer);
          written = buffer.length;
        }
      } finally {
        await handle.close();
      }
      const digest = hash.digest('hex');
      if (written !== SPEAKER_MODEL.bytes || digest !== SPEAKER_MODEL.sha256) {
        throw new Error(`模型校验失败（${written} 字节，sha256 ${digest.slice(0, 12)}…）`);
      }
      await fsp.rename(temp, target);
      options.onProgress?.({ phase: 'ready', completedBytes: SPEAKER_MODEL.bytes, totalBytes: SPEAKER_MODEL.bytes, resource: SPEAKER_MODEL.name });
      return target;
    } catch (error) {
      lastError = error;
      await fsp.rm(temp, { force: true }).catch(() => {});
      if (options.signal?.aborted) break;
    }
  }
  throw Object.assign(new Error(`无法下载声纹模型：${String(lastError?.message ?? lastError ?? 'unknown')}`), {
    code: 'SPEAKER_MODEL_DOWNLOAD_FAILED'
  });
}

/** One CAM++ embedding extractor, bound to the local CPU. */
export class SpeakerEncoder {
  constructor(sherpa, modelPath) {
    this.extractor = new sherpa.SpeakerEmbeddingExtractor({
      model: modelPath,
      numThreads: 2,
      provider: 'cpu',
      debug: 0
    });
    this.dim = this.extractor.dim;
  }

  /**
   * Compute an L2-normalized voice vector.  Returns null for clips too short
   * to carry speaker information.
   * @param {Float32Array} samples 16 kHz mono float samples.
   * @returns {Float32Array|null}
   */
  embed(samples) {
    if (!samples || samples.length < 6400) return null; // < 0.4 s
    // Electron's V8 memory cage rejects external buffers; feed a regular copy.
    const copy = new Float32Array(samples.length);
    copy.set(samples);
    const stream = this.extractor.createStream();
    stream.acceptWaveform({ sampleRate: 16000, samples: copy });
    if (!this.extractor.isReady(stream)) return null;
    const raw = this.extractor.compute(stream, false);
    const vector = new Float32Array(raw.length);
    let norm = 0;
    for (let index = 0; index < raw.length; index += 1) {
      vector[index] = raw[index];
      norm += raw[index] * raw[index];
    }
    norm = Math.sqrt(norm);
    if (!Number.isFinite(norm) || norm <= 1e-6) return null;
    for (let index = 0; index < vector.length; index += 1) vector[index] /= norm;
    return vector;
  }
}

function normalize(vector) {
  let norm = 0;
  for (let index = 0; index < vector.length; index += 1) norm += vector[index] * vector[index];
  norm = Math.sqrt(norm);
  if (!Number.isFinite(norm) || norm <= 1e-6) return vector;
  for (let index = 0; index < vector.length; index += 1) vector[index] /= norm;
  return vector;
}

function cosine(a, b) {
  let value = 0;
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) value += a[index] * b[index];
  return value;
}

/**
 * Online cosine clustering for meeting voices.
 *
 * A new utterance joins an existing speaker when its embedding is close to
 * that speaker's running centroid.  Very short utterances may be assigned to
 * the closest speaker but never create or move a centroid: they carry too
 * little voice information to be trustworthy.
 */
export class SpeakerClusterer {
  constructor(options = {}) {
    this.threshold = Math.min(0.95, Math.max(0.4, Number(options.threshold) || 0.66));
    this.maxSpeakers = Math.max(1, Number(options.maxSpeakers) || 8);
    this.speakers = [];
    this.lastSpeakerId = null;
    // Ids are never reused: a merge shrinks the list, but a new voice must not
    // take over the id of a speaker that still has records elsewhere.
    this.nextId = 1;
  }

  newSpeakerId() {
    const id = `sp${this.nextId}`;
    this.nextId += 1;
    return id;
  }

  create(embedding, name, org, source) {
    const speaker = {
      id: this.newSpeakerId(),
      name: name || `发言人 ${this.speakers.length + 1}`,
      org: org || '',
      source: source || 'cluster',
      centroid: normalize(new Float32Array(embedding)),
      count: 1
    };
    this.speakers.push(speaker);
    return speaker;
  }

  assign(embedding, durationMs, startMs, endMs) {
    const duration = Number(durationMs);
    const gap = Number.isFinite(startMs) && Number.isFinite(this.lastEndMs) ? startMs - this.lastEndMs : 0;
    const adjacent = gap >= 0 && gap <= 2200;
    if (Number.isFinite(endMs)) this.lastEndMs = endMs;
    if (!embedding || embedding.length === 0) return null;
    if (this.speakers.length === 0) {
      const speaker = this.create(embedding);
      this.lastSpeakerId = speaker.id;
      return { id: speaker.id, name: speaker.name, org: speaker.org, created: true };
    }
    let best = this.speakers[0];
    let bestScore = -Infinity;
    for (const speaker of this.speakers) {
      const score = cosine(embedding, speaker.centroid);
      if (score > bestScore) {
        best = speaker;
        bestScore = score;
      }
    }
    const longEnough = duration >= 900;
    const update = (speaker) => {
      if (!longEnough || speaker.centroid.length === 0) return;
      const next = new Float32Array(speaker.centroid.length);
      for (let index = 0; index < next.length; index += 1) {
        next[index] = (speaker.centroid[index] * speaker.count + embedding[index]) / (speaker.count + 1);
      }
      speaker.centroid = normalize(next);
      speaker.count += 1;
    };
    const last = this.find(this.lastSpeakerId);
    const lastScore = last ? cosine(embedding, last.centroid) : -Infinity;
    // Adjacent fragments with similar scores should not toggle between two
    // known voices. Uncertain matches must not drift either centroid.
    const switchMargin = duration < 1500 ? 0.10 : 0.06;
    if (adjacent && last && last !== best && lastScore >= this.threshold - 0.06 && bestScore - lastScore < switchMargin) {
      return { id: last.id, name: last.name, org: last.org, created: false, score: lastScore };
    }
    if (bestScore >= this.threshold) {
      if (best === last || !adjacent || bestScore - lastScore >= switchMargin) update(best);
      this.lastSpeakerId = best.id;
      return { id: best.id, name: best.name, org: best.org, created: false, score: bestScore };
    }
    if (adjacent && last && lastScore >= this.threshold - 0.10) {
      return { id: last.id, name: last.name, org: last.org, created: false, score: lastScore };
    }
    if (this.speakers.length < this.maxSpeakers && (duration >= 1500 || (duration >= 900 && bestScore < this.threshold - 0.20))) {
      const speaker = this.create(embedding);
      this.lastSpeakerId = speaker.id;
      return { id: speaker.id, name: speaker.name, org: speaker.org, created: true, score: bestScore };
    }
    // Too many speakers or too little audio: keep the closest label rather
    // than inventing a new one on every short interjection.
    this.lastSpeakerId = best.id;
    return { id: best.id, name: best.name, org: best.org, created: false, score: bestScore };
  }

  rename(id, name, org) {
    const speaker = this.speakers.find((item) => item.id === id);
    if (!speaker) return undefined;
    const trimmed = String(name ?? '').trim().slice(0, 40);
    if (trimmed.length === 0) return undefined;
    speaker.name = trimmed;
    if (org !== undefined) speaker.org = String(org ?? '').trim().slice(0, 60);
    speaker.source = 'manual';
    return { id: speaker.id, name: speaker.name, org: speaker.org };
  }

  /**
   * Fold one voice cluster into another: the records of both are the same
   * person, so the surviving cluster keeps a count-weighted centroid.
   * @returns {boolean} true when `fromId` was merged and removed.
   */
  merge(fromId, intoId) {
    if (fromId === intoId) return false;
    const from = this.speakers.find((item) => item.id === fromId);
    const into = this.speakers.find((item) => item.id === intoId);
    if (!from || !into) return false;
    if (from.centroid.length > 0 && from.centroid.length === into.centroid.length) {
      const total = from.count + into.count;
      const next = new Float32Array(into.centroid.length);
      for (let index = 0; index < next.length; index += 1) {
        next[index] = (into.centroid[index] * into.count + from.centroid[index] * from.count) / total;
      }
      into.centroid = normalize(next);
      into.count = total;
    }
    this.speakers = this.speakers.filter((item) => item.id !== fromId);
    if (this.lastSpeakerId === fromId) this.lastSpeakerId = intoId;
    return true;
  }

  list() {
    return this.speakers.map((speaker) => ({
      id: speaker.id,
      name: speaker.name,
      org: speaker.org || '',
      source: speaker.source || 'cluster'
    }));
  }

  find(id) {
    return this.speakers.find((item) => item.id === id);
  }

  /** Drop one cluster's centroid without touching any other speaker. */
  remove(id) {
    const before = this.speakers.length;
    this.speakers = this.speakers.filter((item) => item.id !== id);
    if (this.lastSpeakerId === id) this.lastSpeakerId = null;
    return this.speakers.length < before;
  }

  hydrate(list) {
    if (!Array.isArray(list)) return;
    this.speakers = list
      .filter((item) => item && typeof item.id === 'string')
      .slice(0, this.maxSpeakers)
      .map((item) => ({
        id: item.id,
        name: typeof item.name === 'string' && item.name.length > 0 ? item.name : item.id,
        org: typeof item.org === 'string' ? item.org : '',
        source: typeof item.source === 'string' ? item.source : 'cluster',
        centroid: new Float32Array(0),
        count: 1
      }));
    // Continue after the highest id ever used, so merged-away ids are not reused.
    let highest = 0;
    for (const speaker of this.speakers) {
      const match = /^sp(\d+)$/.exec(speaker.id);
      if (match) highest = Math.max(highest, Number(match[1]));
    }
    this.nextId = highest + 1;
  }
}

export { cosine };
