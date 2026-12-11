// Pure local self-test: no DSH profile, no native helper and no model needed.
// Run with `npm run selftest`.

import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PcmTo16k, VadSegmenter, encodeWav16 } from '../lib/audio.mjs';
import {
  agendaParticipants,
  formatAgendaEditorText,
  parseAgenda,
  currentAgenda,
  agendaSpeakers,
  normalizeOcrText,
  singleParticipantName,
  singleParticipantOrg
} from '../lib/agenda.mjs';
import { EchoGate, correlation, textSimilarity } from '../lib/aec.mjs';
import { MeetingService, normalizeSettings } from '../lib/meeting.mjs';
import { sentenceCut, splitCorrectedLine } from '../lib/turns.mjs';
import { extractOfficeText } from '../lib/office.mjs';
import { SpeakerClusterer } from '../lib/speaker.mjs';
import {
  DEFAULT_SCRIPT_PROMPT,
  buildCueSystemPrompt,
  buildCueUserPrompt,
  buildScriptSystemPrompt,
  buildScriptUserPrompt,
  dueCues,
  formatScriptAgenda,
  markAgendaEntries,
  nameMatches,
  normalizePersonName
} from '../lib/script.mjs';

// --- agenda ---------------------------------------------------------------
const agendaText = [
  '14:00-14:30 张医生（市医院） 创面修复病例分享',
  '14:30-15:00 李主任（省医院）：糖尿病足多学科协作',
  '15:00-15:20 讨论'
].join('\n');
const parsed = parseAgenda(agendaText, 'agenda.txt');
assert.equal(parsed.entries.length, 3);
assert.equal(parsed.entries[0].speaker, '张医生');
assert.equal(parsed.entries[0].org, '市医院');
assert.equal(parsed.entries[2].speaker, '');
assert.equal(parsed.entries[2].topic, '讨论');
assert.deepEqual(agendaSpeakers(parsed.entries).map((item) => item.name), ['张医生', '李主任']);
const at = new Date(2026, 10, 9, 14, 10, 0);
const current = currentAgenda(parsed.entries, at);
assert.equal(current.status, 'current');
assert.equal(current.entry.speaker, '张医生');

const csv = 'start,end,speaker,org,topic\n14:00,14:30,张医生,市医院,病例分享';
const parsedCsv = parseAgenda(csv, 'agenda.csv');
assert.equal(parsedCsv.entries.length, 1);
assert.equal(parsedCsv.entries[0].topic, '病例分享');

const fullScriptPrompt = (options) => `${buildScriptSystemPrompt(options)}\n${buildScriptUserPrompt(options)}`;
const fullCuePrompt = (options) => `${buildCueSystemPrompt(options)}\n${buildCueUserPrompt(options)}`;

// --- user-only speech drafts (讲词) ---------------------------------------
assert.equal(normalizePersonName(' 张 医 生 '), '张医生');
assert.equal(nameMatches('张医生（市医院）', '张医生'), true);
assert.equal(nameMatches('Zhang Wei', 'zhang wei'), true);
assert.equal(nameMatches('张医生', '李主任'), false);
assert.equal(nameMatches('', '张医生'), false);
const marked = markAgendaEntries(parsed.entries, '张医生');
assert.deepEqual(marked.map((item) => item.mine), [true, false, false]);
const scriptPrompt = fullScriptPrompt({
  entries: parsed.entries,
  userName: '张医生',
  userOrg: '市医院',
  title: '创面修复研讨会',
  topic: '创面修复',
  domainLabel: '医学',
  prompt: ''
});
assert.match(scriptPrompt, /userName.*张医生.*市医院/);
assert.match(scriptPrompt, /［我的环节］/);
assert.match(scriptPrompt, /只输出我的讲词/);
assert.match(scriptPrompt, /14:00-14:30 张医生（市医院）：创面修复病例分享/);
assert.ok(scriptPrompt.includes(DEFAULT_SCRIPT_PROMPT));
const customPrompt = fullScriptPrompt({
  entries: parsed.entries,
  userName: '张医生',
  prompt: '每段讲词不超过 80 字，语气更轻松'
});
assert.match(customPrompt, /每段讲词不超过 80 字，语气更轻松/);
assert.doesNotMatch(customPrompt, /每段讲词 120–300 字/);
// A slot's own duration decides the draft length (5 min ≈ 950–1200 chars).
const fiveMinuteSlot = {
  startMin: 600,
  endMin: 605,
  speaker: '张医生',
  org: '市医院',
  topic: '开场致辞',
  participants: [{ name: '张医生', org: '市医院' }]
};
const sizedScript = fullScriptPrompt({
  entries: [fiveMinuteSlot],
  userName: '张医生',
  prompt: ''
});
assert.match(sizedScript, /"duration":5/);
assert.match(sizedScript, /应写约 950–1200 字/);
const liAgenda = formatScriptAgenda(parsed.entries, '李主任').split('\n');
assert.ok(!liAgenda[0].includes('［我的环节］'));
assert.ok(liAgenda[1].includes('［我的环节］'));
assert.ok(!liAgenda[2].includes('［我的环节］'));

// --- 串词 cue scheduling (role-aware, just in time) -------------------------
const cueAgenda = [
  { startMin: 840, endMin: 870, speaker: '张医生', org: '市医院', topic: '病例分享' },
  { startMin: 900, endMin: 920, speaker: '李主任', org: '省医院', topic: '手术演示' },
  { startMin: 960, endMin: 990, speaker: '我', org: '本院', topic: '总结' }
];
const hostOpening = dueCues({ entries: cueAgenda, role: 'host', userName: '我', minutes: 838 });
assert.deepEqual(hostOpening.map((item) => item.kind), ['opening']);
const hostTransition = dueCues({ entries: cueAgenda, role: 'host', userName: '我', minutes: 899 });
assert.deepEqual(hostTransition.map((item) => item.kind), ['transition']);
assert.equal(hostTransition[0].index, 1);
const hostClosing = dueCues({ entries: cueAgenda, role: 'host', userName: '我', minutes: 989 });
assert.deepEqual(hostClosing.map((item) => item.kind), ['closing']);
const speakerDue = dueCues({ entries: cueAgenda, role: 'speaker', userName: '我', minutes: 958 });
assert.deepEqual(speakerDue.map((item) => item.kind), ['thanks']);
assert.equal(dueCues({ entries: cueAgenda, role: 'speaker', userName: '我', minutes: 898 }).length, 0);
const hostCuePrompt = fullCuePrompt({
  kind: 'transition',
  role: 'host',
  entry: cueAgenda[1],
  prevEntry: cueAgenda[0],
  nextEntry: cueAgenda[2],
  entries: cueAgenda,
  userName: '我',
  domainLabel: '医学',
  transcript: '张医生：我们做了 32 例……',
  nowClock: '14:58'
});
assert.match(hostCuePrompt, /总结刚刚结束环节/);
assert.match(hostCuePrompt, /张医生：我们做了 32 例/);
const thanksCuePrompt = fullCuePrompt({ kind: 'thanks', role: 'speaker', entry: cueAgenda[2], entries: cueAgenda, userName: '我' });
assert.match(thanksCuePrompt, /感谢主持人的介绍/);
const chairEntries = [
  { startMin: 540, endMin: 550, speaker: '李主席', topic: '开幕致辞' },
  { startMin: 550, endMin: 590, speaker: '王讲者', topic: '专题演讲' },
  { startMin: 590, endMin: 600, speaker: '李主席', topic: '大会总结' }
];
const chairCues = (minutes) => dueCues({ entries: chairEntries, role: 'chair', userName: '李主席', minutes });
assert.deepEqual(chairCues(540).map((cue) => cue.kind), ['opening']);
assert.deepEqual(chairCues(570), []);
assert.deepEqual(chairCues(590).map((cue) => cue.kind), ['closing']);
assert.match(buildScriptSystemPrompt({ role: 'chair' }), /## 大会致辞、## 大会总结/);

assert.doesNotMatch(thanksCuePrompt, /总结刚刚结束环节/);

// A five-minute opening address must be sized like a five-minute speech, not
// a two-sentence greeting: the agenda duration decides the character budget.
const fiveMinuteOpening = {
  startMin: 1140,
  endMin: 1145,
  speaker: '我',
  org: '本院',
  topic: '开场致辞',
  participants: [{ name: '我', org: '本院' }]
};
const openingWithDuration = fullCuePrompt({
  kind: 'opening',
  role: 'host',
  entry: fiveMinuteOpening,
  entries: [fiveMinuteOpening],
  userName: '我',
  domainLabel: '医学',
  nowClock: '19:00'
});
assert.match(openingWithDuration, /"durationMinutes":5/);
assert.match(openingWithDuration, /950–1200 字/);
const fifteenSecondThanks = fullCuePrompt({
  kind: 'thanks',
  role: 'speaker',
  entry: fiveMinuteOpening,
  entries: [fiveMinuteOpening],
  userName: '我'
});
assert.match(fifteenSecondThanks, /30–60 字/);

// --- OCR spacing and OOXML text extraction --------------------------------
// A line that is only a time range (or only a dash) must not throw: every
// splitSpeakerOrg branch has to return the same shape.
const bareTime = parseAgenda('14:00-14:30\n15:00-15:20 茶歇\n16:00-', 'bare.txt');
assert.ok(Array.isArray(bareTime.entries));
assert.equal(bareTime.entries.some((entry) => entry.startMin === 840), true);

const ocrText = normalizeOcrText('会 议 日 程 14 ： 00 · 14 ： 30 张 医 生 （ 市 医 院 ） 病 例 14 ： 30 · 15 ： 00 讨 论');
const ocrParsed = parseAgenda(ocrText, 'ocr.txt');
assert.equal(ocrParsed.entries.length, 2);
assert.equal(ocrParsed.entries[0].speaker, '张医生');
assert.equal(ocrParsed.entries[1].topic, '讨论');

// One session can list several participants; speaker/org stay as joined text
// for every prompt and display path.
const multiSession = parseAgenda(JSON.stringify([{
  start: '14:00',
  end: '14:30',
  topic: '圆桌讨论',
  participants: [
    { name: '张医生', org: '市医院' },
    { name: '李主任', org: '省医院' }
  ]
}]), 'multi.json');
assert.equal(multiSession.entries[0].participants.length, 2);
assert.equal(multiSession.entries[0].speaker, '张医生、李主任');
assert.equal(multiSession.entries[0].org, '市医院、省医院');
// A slot with several participants is several people taking turns: it must not
// become one name suggestion for a new voice cluster.
assert.equal(singleParticipantName(multiSession.entries[0]), '');
assert.equal(singleParticipantName(parsed.entries[0]), '张医生');
assert.equal(singleParticipantOrg(parsed.entries[0]), '市医院');
assert.deepEqual(
  agendaParticipants(multiSession.entries).map((item) => item.name),
  ['张医生', '李主任']
);
const structuredAgendaText = formatAgendaEditorText(multiSession.entries);
assert.match(structuredAgendaText, /14:00-14:30 张医生（市医院）、李主任（省医院）：圆桌讨论/);
assert.equal(formatAgendaEditorText([]), '');

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function storedZip(name, content) {
  const nameBytes = Buffer.from(name, 'utf8');
  const data = Buffer.from(content, 'utf8');
  const crc = crc32(data);
  const local = Buffer.alloc(30 + nameBytes.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  nameBytes.copy(local, 30);
  const central = Buffer.alloc(46 + nameBytes.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  nameBytes.copy(central, 46);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(local.length + data.length, 16);
  return Buffer.concat([local, data, central, eocd]);
}

const docx = storedZip(
  'word/document.xml',
  '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>14:00-14:30 张医生（市医院） 病例分享</w:t></w:r></w:p></w:body></w:document>'
);
assert.match(extractOfficeText(docx, 'agenda.docx'), /张医生（市医院）/);

// --- speaker clustering ---------------------------------------------------
function vector(seed) {
  const result = new Float32Array(16);
  for (let index = 0; index < result.length; index += 1) {
    result[index] = Math.cos(seed + index * 0.37);
  }
  let norm = 0;
  for (const value of result) norm += value * value;
  norm = Math.sqrt(norm);
  for (let index = 0; index < result.length; index += 1) result[index] /= norm;
  return result;
}
const clusterer = new SpeakerClusterer({ threshold: 0.66 });
const first = clusterer.assign(vector(0.1), 1800);
const second = clusterer.assign(vector(0.15), 1500);
const other = clusterer.assign(vector(1.7), 1800);
assert.equal(first.created, true);
assert.equal(second.id, first.id);
assert.equal(other.created, true);
assert.notEqual(other.id, first.id);
clusterer.rename(first.id, '张医生', '市医院');
assert.deepEqual(clusterer.list()[0].org, '市医院');
const stable = new SpeakerClusterer({ threshold: 0.66 });
const stableA = stable.assign(vector(0), 1800, 0, 1800);
const stableB = stable.create(vector(0.5));
assert.equal(stable.assign(vector(0.26), 1000, 1900, 2900).id, stableA.id);
assert.equal(stable.find(stableA.id).count, 1, 'ambiguous fragments do not update the centroid');
assert.equal(stable.assign(vector(0.5), 1800, 3100, 4900).id, stableB.id);


// --- audio resampling and VAD --------------------------------------------
const inputRate = 48000;
const frames = inputRate * 3;
const pcm = Buffer.alloc(frames * 8);
for (let frame = 0; frame < frames; frame += 1) {
  const seconds = frame / inputRate;
  const amplitude = seconds >= 0.5 && seconds < 1.8 ? 0.2 : 0.0004;
  const value = Math.sin(2 * Math.PI * 440 * seconds) * amplitude;
  pcm.writeFloatLE(value, frame * 8);
  pcm.writeFloatLE(value, frame * 8 + 4);
}
const converter = new PcmTo16k({ sampleRate: inputRate, channels: 2, format: 'f32', bits: 32, blockAlign: 8 });
const vad = new VadSegmenter({ sensitivity: 0.5 });
const segments = [];
for (let offset = 0; offset < pcm.length; offset += 3840) {
  segments.push(...vad.push(converter.push(pcm.subarray(offset, offset + 3840))));
}
segments.push(...vad.flush());
assert.equal(segments.length, 1);
assert.ok(segments[0].samples.length > 16000);
const wav = encodeWav16(segments[0].samples);
assert.equal(wav.subarray(0, 4).toString(), 'RIFF');
assert.equal(wav.readUInt32LE(24), 16000);

// --- microphone echo gating (loopback as the reference signal) --------------
const SAMPLE_RATE = 16000;
function lcg(seed) {
  let state = seed >>> 0;
  return function () {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}
/** Speech-like noise: white noise inside random 10 ms amplitude envelopes. */
function speechLike(seconds, seed, amplitude) {
  const random = lcg(seed);
  const samples = new Float32Array(Math.round(seconds * SAMPLE_RATE));
  const frame = Math.round(SAMPLE_RATE * 0.01);
  let level = amplitude;
  for (let index = 0; index < samples.length; index += 1) {
    if (index % frame === 0) level = amplitude * (0.15 + random() * 0.85);
    samples[index] = (random() * 2 - 1) * level;
  }
  return samples;
}
const echoReference = speechLike(1.6, 7, 0.2); // wall clock 1000..2600 ms
const micLength = Math.round(0.8 * SAMPLE_RATE);
const micNoise = speechLike(0.8, 11, 0.0015);
const echoOnly = new Float32Array(micLength);
// Microphone at 1500..2300 ms contains the reference from 1350..2150 ms.
const referenceOffset = Math.round(0.35 * SAMPLE_RATE);
for (let index = 0; index < micLength; index += 1) {
  echoOnly[index] = echoReference[referenceOffset + index] * 0.25 + micNoise[index];
}
const gate = new EchoGate();
gate.pushReference(echoReference, 2600);
const echoDecision = gate.decide(echoOnly, 1500, 2300);
assert.equal(echoDecision.echo, true, JSON.stringify(echoDecision));
assert.equal(echoDecision.action, 'drop');
assert.ok(echoDecision.r >= 0.75, `r=${echoDecision.r}`);
assert.ok(Math.abs(echoDecision.lagMs - 150) <= 30, `lag=${echoDecision.lagMs}`);

// Double talk: the user speaks over the echo, so the segment must be kept.
const nearEndSpeech = speechLike(0.8, 23, 0.9);
const doubleTalk = new Float32Array(micLength);
for (let index = 0; index < micLength; index += 1) doubleTalk[index] = echoOnly[index] + nearEndSpeech[index];
const doubleGate = new EchoGate();
doubleGate.pushReference(echoReference, 2600);
const talkDecision = doubleGate.decide(doubleTalk, 1500, 2300);
assert.equal(talkDecision.echo, false, JSON.stringify(talkDecision));
assert.equal(talkDecision.action, 'keep');

// A silent loopback cannot be the echo source.
const quietGate = new EchoGate();
quietGate.pushReference(speechLike(1.0, 5, 0.00001), 2000);
const quietDecision = quietGate.decide(speechLike(0.6, 9, 0.05), 1600, 2200);
assert.equal(quietDecision.action, 'keep');
assert.equal(quietDecision.reason, 'silent-reference');

// Shadow mode records the echo but leaves the audio untouched.
const shadowGate = new EchoGate({ shadow: true });
shadowGate.pushReference(echoReference, 2600);
const shadowDecision = shadowGate.decide(echoOnly, 1500, 2300);
assert.equal(shadowDecision.echo, true);
assert.equal(shadowDecision.action, 'keep');

// Text-level duplicate backstop.
assert.ok(textSimilarity('对，我们下周再定。', '对我们下周再定') > 0.9);
assert.ok(textSimilarity('我们下周再定', '今天先讨论预算') < 0.3);
assert.equal(correlation([1, 2, 3], [1, 2, 3]), 1);
assert.ok(correlation([1, 2, 3], [1, 2, 0]) < 1);

// --- meeting service: editable records and structured-agenda start ---------
const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'lm-selftest-'));
const quietLogger = { warn() {}, info() {}, error() {} };
const fakeCtx = { logger: quietLogger, get() { return undefined; } };
const service = new MeetingService(fakeCtx, { dataRoot: tmpRoot, logger: quietLogger });
assert.equal(normalizeSettings({ topic: '' }, { topic: '上次主题' }).topic, '');
service.lastSettings = { ...service.lastSettings, topic: '上次主题', title: '上次标题' };
await service.newMeeting();
assert.equal(service.snapshot().settings.topic, '');
assert.equal(service.snapshot().settings.title, '');
const meetingDir = path.join(tmpRoot, '20260101-000000-aaaa');
await fsp.mkdir(meetingDir, { recursive: true });
const serviceAgenda = parseAgenda('14:00-14:30 张医生（市医院） 病例\n14:30-15:00 讨论', 's.txt');
const nowMs = Date.now();
const makeLine = (id, speakerId, speakerName, text, startMs) => ({
  id, at: nowMs, startMs, endMs: startMs + 2000, raw: text, text, translation: '',
  speakerId, speakerName, speakerOrg: '', speakerSuggested: false, source: 'loopback',
  correctionStatus: 'done', translationStatus: 'off', correctionError: null, turnId: null
});
const sl1 = makeLine('l1', 'sp1', '发言人 1', '第一段内容', 0);
const sl2 = makeLine('l2', 'sp1', '发言人 1', '第二段内容', 5000);
const serviceMeeting = {
  id: '20260101-000000-aaaa',
  dir: meetingDir,
  ...normalizeSettings({ micEnabled: false }, {}),
  agenda: { ...serviceAgenda, text: 'raw box text', updatedAt: nowMs },
  status: 'listening', error: null, createdAt: nowMs, startedAt: nowMs, endedAt: 0,
  readOnly: false, capture: null, micHandle: null, micConverter: null, micVad: null,
  micBusy: false, micWallBase: null, micSamples: 0, echoGate: null,
  echoState: { segments: 0, echo: 0, dropped: 0, last: null },
  asrState: {}, speakerState: { phase: 'ready' }, speakerError: null,
  speakersList: [{ id: 'sp1', name: '发言人 1', org: '', source: 'cluster' }],
  clusterer: null, transcript: [sl1, sl2],
  turns: [{
    id: 't1', speakerId: 'sp1', speakerName: '发言人 1', speakerOrg: '', speakerSuggested: false,
    startMs: 0, endMs: 7000, lines: [sl1, sl2], text: '第一段内容 第二段内容', translation: '',
    refinedText: '整段校正：第一段内容；第二段内容', refinedThroughLineId: 'l2', refinedAt: nowMs,
    correctionStatus: 'refined', updatedAt: nowMs
  }],
  turnSeq: 1, newSinceRefine: 0, refineState: { status: 'idle' }, refineBusy: false,
  refineTimer: null, turnsTimer: null, answers: [], summary: { markdown: '', updatedAt: 0, status: 'idle', error: null, version: 0 },
  lineSeq: 2, answerSeq: 0, newSinceSummary: 0, lastSummaryAttempt: 0, summaryBusy: false,
  correctionPending: [], correctionBusy: false, correctionTimer: null, asrQueue: Promise.resolve(),
  asrPending: 0, asrFailures: 0, stopping: false, transcriptTimer: null, answersTimer: null,
  scripts: { status: 'idle', markdown: '', prompt: '', error: null, updatedAt: 0, agendaUpdatedAt: 0, userName: '' },
  cues: [], cueState: { status: 'idle' }, cueBusy: false, cueTimer: null
};
service.active = serviceMeeting;

// Deleting a line must also drop the whole-turn refinement that covered it.
await service.deleteTranscript({ lineId: 'l2' });
assert.equal(serviceMeeting.turns[0].refinedText, '');
assert.doesNotMatch(serviceMeeting.turns[0].text, /整段校正/);

// renaming a speaker after the meeting must reach turns.json (history reload).
await service.renameSpeaker('sp1', '张医生', '市医院');
const storedTurns = JSON.parse(await fsp.readFile(path.join(meetingDir, 'turns.json'), 'utf8'));
assert.equal(storedTurns[0].speakerName, '张医生');

// Names are labels, never evidence that two acoustic clusters are the same.
// Picking the same roster/known speaker for two voices must preserve both ids
// and centroids, including after a history round trip.
const independentVoices = new SpeakerClusterer();
const voiceA = independentVoices.create(vector(0.2));
const voiceB = independentVoices.create(vector(2.1));
const centroidsBefore = independentVoices.speakers.map((speaker) => Array.from(speaker.centroid));
const voiceMeeting = { ...serviceMeeting, id: '20260101-000000-bbbb',
  dir: path.join(tmpRoot, '20260101-000000-bbbb'), clusterer: independentVoices,
  speakersList: independentVoices.list(), transcript: [
    makeLine('v1', voiceA.id, voiceA.name, '第一条声纹。', 0),
    makeLine('v2', voiceB.id, voiceB.name, '第二条声纹。', 4000)
  ], turns: [], turnSeq: 0, summary: { ...serviceMeeting.summary } };
await fsp.mkdir(voiceMeeting.dir, { recursive: true });
service.active = voiceMeeting;
for (const line of voiceMeeting.transcript) service.recomposeTurn(voiceMeeting, service.findOrCreateTurn(voiceMeeting, line));
await service.renameSpeaker(voiceA.id, '同一个误指定姓名', '同一单位');
await service.renameSpeaker(voiceB.id, '同一个误指定姓名', '同一单位');
assert.equal(voiceMeeting.speakersList.filter((speaker) => /^sp\d+$/.test(speaker.id)).length, 2);
assert.equal(voiceMeeting.speakersList.filter((speaker) => speaker.source === 'manual-person' && speaker.name === '同一个误指定姓名').length, 1);
assert.deepEqual(independentVoices.speakers.map((speaker) => Array.from(speaker.centroid)), centroidsBefore);
await service.renameSpeaker(voiceA.id, '更正甲', '甲单位');
assert.equal(voiceMeeting.turns[1].speakerName, '同一个误指定姓名');
assert.equal(voiceMeeting.transcript[1].speakerId, voiceB.id);
await service.setTurnSpeaker(voiceMeeting.turns[0].id, voiceB.id, {}, { sync: true });
assert.equal(voiceMeeting.turns[0].speakerId, voiceA.id);
await service.renameSpeaker(voiceA.id, '再次更正甲', '甲单位');
assert.equal(voiceMeeting.turns[1].speakerName, '同一个误指定姓名');
await service.setTurnSpeaker(voiceMeeting.turns[0].id, null, { name: '仅本段名字', org: '本段单位' }, { sync: false });
assert.equal(voiceMeeting.turns[0].voiceprintId, voiceA.id);
assert.equal(voiceMeeting.turns[0].speakerId, voiceA.id);
assert.equal(independentVoices.find(voiceA.id).name, '再次更正甲');
await service.renameSpeaker(voiceB.id, '更正乙', '乙单位');
assert.equal(voiceMeeting.turns[0].speakerName, '仅本段名字');
assert.deepEqual(independentVoices.speakers.map((speaker) => Array.from(speaker.centroid)), centroidsBefore);
const panel = { agenda: { pinnedIndex: 0, entries: [{ participants: ['甲教授', '乙教授', '丙教授'].map((name) => ({ name })) }] }, turns: [] };
const panelTurn = (id, name, text) => ({
  id, speakerName: name, voiceprintId: id,
  lines: [{ id: id + '-line', text, speakerInference: { slot: 0, similarity: 0.72, threshold: 0.66 } }],
  text
});
assert.equal(service.agendaSpeakerSuggestion(panel, { id: 'sp1', created: true }).person.name, '甲教授');
panel.turns.push(panelTurn('sp1', '甲教授', '第一个主题结束。'));
assert.equal(service.agendaSpeakerSuggestion(panel, { id: 'sp2', created: true }).person.name, '乙教授');
panel.turns.push(panelTurn('sp2', '乙教授', '第二个主题结束。'));
assert.equal(service.agendaSpeakerSuggestion(panel, { id: 'sp3', created: true }).person.name, '丙教授');
panel.turns[1].text = panel.turns[1].lines[0].text = '接下来有请丙教授。';
assert.equal(service.agendaSpeakerSuggestion(panel, { id: 'sp2' }).handoff, true);
const incoming = panelTurn('sp2', '乙教授', '谢谢主持人，我来介绍结果。');
panel.turns.push(incoming);
panel.transcript = panel.turns.flatMap((item) => item.lines);
const context = service.refineSpeakerContext(panel, incoming);
assert.equal(context.previous.length, 2);
assert.equal(context.voiceprint.id, 'sp2');
const guess = { speakerId: 'candidate-3', confidence: 0.97, evidence: '有请丙教授' };
assert.equal(service.applyContextSpeaker(panel, incoming, context, { ...guess, evidence: '虚构的证据' }), false);
assert.equal(service.applyContextSpeaker(panel, incoming, { ...context, speakerLocked: true }, guess), false);
assert.equal(service.applyContextSpeaker(panel, incoming, context, guess), true);
assert.equal(incoming.speakerName, '丙教授');
assert.equal(incoming.voiceprintId, 'sp2');
assert.equal(panel.turns[1].speakerName, '乙教授');

const usageMeeting = { transcriptTimer: null, turnsTimer: null };
const usageLines = [{ id: 'usage-a' }, { id: 'usage-b' }];
service.usageScope.run({ meeting: usageMeeting, lines: usageLines }, () => service.recordModelUsage({ tokens: 101, estimated: false }));
assert.deepEqual(usageMeeting.tokenUsage, { total: 101, estimated: false });
assert.deepEqual(usageLines.map((line) => line.modelTokens), [51, 50]);
assert.ok(usageLines.every((line) => line.tokensEstimated));
clearTimeout(usageMeeting.transcriptTimer);
clearTimeout(usageMeeting.turnsTimer);
const laterVoice = makeLine('v3', voiceA.id, voiceA.name, '同声纹后续发言。', 90000);
voiceMeeting.transcript.push(laterVoice);
const laterTurn = service.findOrCreateTurn(voiceMeeting, laterVoice);
service.recomposeTurn(voiceMeeting, laterTurn);
assert.notEqual(laterTurn.id, voiceMeeting.turns[0].id);
await service.setTurnSpeaker(laterTurn.id, null, { name: '从这段起纠正' }, { sync: true });
assert.equal(laterVoice.speakerName, '从这段起纠正');
assert.equal(voiceMeeting.turns[0].speakerName, '仅本段名字');
assert.equal(voiceMeeting.transcript[0].speakerName, '仅本段名字');
assert.equal(independentVoices.find(voiceA.id).name, '从这段起纠正');
voiceMeeting.status = 'ended';
await service.persistMeta(voiceMeeting);
await service.load(voiceMeeting.id);
await service.renameSpeaker(voiceA.id, '历史更正甲', '甲单位');
assert.equal(service.active.turns[0].voiceprintId, voiceA.id);
assert.equal(service.active.turns[1].speakerName, '更正乙');
assert.equal(service.active.speakersList.filter((speaker) => /^sp\d+$/.test(speaker.id)).length, 2);
assert.equal(service.active.speakersList.find((speaker) => speaker.id === 'staff')?.name, '工作人员');
assert.ok(service.active.speakersList.some((speaker) => speaker.source === 'manual-person' && speaker.name === '仅本段名字' && speaker.org === '本段单位'));
// Pure fillers stay in the raw disk archive, but never return to effective
// transcript/context, even if a crash left an older turns.json behind.
const filler = service.active.transcript[0];
const fillerRaw = filler.raw;
service.omitFillerLine(service.active, filler);
await service.persistTranscript(service.active);
assert.equal(filler.raw, fillerRaw);
assert.equal(service.snapshot().active.transcript.some((line) => line.id === filler.id), false);
assert.ok(!service.cueTranscript(service.active).includes(fillerRaw));
for (const key of ['transcriptTimer', 'turnsTimer']) {
  if (service.active[key]) clearTimeout(service.active[key]);
}
await service.load(voiceMeeting.id);
assert.equal(service.active.transcript.find((line) => line.id === filler.id).omitted, true);
assert.equal(service.snapshot().active.transcript.some((line) => line.id === filler.id), false);
assert.ok(!service.active.turns.some((turn) => turn.lines.some((line) => line.id === filler.id)));
service.active = serviceMeeting;

// Calibration punctuation closes a speaker block at the first sentence end
// at/after 30 s; text, raw ASR and translations survive an internal line cut.
const longLines = [0, 20000, 40000].map((start, index) => ({
  ...makeLine(`l${index + 1}`, 'sp1', '张医生', '前半句。后半句。', start),
  endMs: start + 20000, translation: 'First sentence. Second sentence.'
}));
const originals = Object.fromEntries(['text', 'raw', 'translation'].map((key) => [key, longLines.map((line) => line[key]).join('')]));
serviceMeeting.transcript = longLines;
serviceMeeting.turns = [];
serviceMeeting.turnSeq = 0;
serviceMeeting.lineSeq = 3;
for (const line of longLines) service.findOrCreateTurn(serviceMeeting, line);
service.splitLongTurns(serviceMeeting);
assert.equal(serviceMeeting.turns.length, 2);
assert.equal(serviceMeeting.turns[0].endMs, 30000);
assert.equal(serviceMeeting.turns[1].startMs, 30000);
for (const key of ['text', 'raw', 'translation']) {
  assert.equal(serviceMeeting.transcript.map((line) => line[key]).join(''), originals[key]);
}
assert.equal(new Set(serviceMeeting.transcript.map((line) => line.id)).size, serviceMeeting.transcript.length);
assert.ok(serviceMeeting.turns.every((turn) => turn.lines.every((line) => line.turnId === turn.id)));
const stableIds = serviceMeeting.turns.map((turn) => turn.id);
service.splitLongTurns(serviceMeeting);
assert.deepEqual(serviceMeeting.turns.map((turn) => turn.id), stableIds);
assert.equal(sentenceCut({ text: '没有标点', startMs: 40000, endMs: 60000 }, 0).at, 60000);
assert.equal(sentenceCut({ text: '短句。', startMs: 0, endMs: 5000 }, 0), null);
assert.equal(sentenceCut({ text: '版本3.14仍在使用', startMs: 20000, endMs: 40000 }, 0), null);
assert.equal(sentenceCut({ text: '无标点的长段内容', startMs: 40000, endMs: 80000 }, 0).at, 60000);
assert.equal(splitCorrectedLine(longLines[0], { offset: longLines[0].text.length, at: longLines[0].endMs }, 'unused').length, 1);
for (const turn of serviceMeeting.turns) {
  turn.refinedText = turn.text;
  turn.refinedThroughLineId = turn.lines.at(-1).id;
  turn.refinedSourceKey = service.refineSourceKey(serviceMeeting, turn);
}
assert.equal(service.selectTurnsForRefine(serviceMeeting).length, 0);
serviceMeeting.turns.at(-1).refinedSourceKey = null;
assert.equal(service.selectTurnsForRefine(serviceMeeting).length, 1);
const changingTurn = serviceMeeting.turns.at(-1);
serviceMeeting.newSinceRefine = 2;
service.ai.refineTurns = async (turns) => {
  changingTurn.lines[0].text += '新增事实';
  serviceMeeting.newSinceRefine += 1;
  return new Map(turns.map((turn) => [turn.id, '不应覆盖的新旧冲突结果']));
};
await service.refineConversation(serviceMeeting, { final: true });
assert.notEqual(changingTurn.refinedText, '不应覆盖的新旧冲突结果');
assert.equal(serviceMeeting.newSinceRefine, 1);
assert.equal(service.selectTurnsForRefine(serviceMeeting).length, 1);
service.ai.summarize = async () => {
  changingTurn.text += '生成期间发生的修改';
  return '不应发布的过时纪要';
};
await service.runSummary(serviceMeeting, { final: true });
assert.notEqual(serviceMeeting.summary.markdown, '不应发布的过时纪要');
assert.match(serviceMeeting.summary.error, /SUMMARY_SOURCE_CHANGED/);

// Both batch calibration and its single-line recovery receive the topic,
// structured schedule and actual speaker identity.
let calibrationPrompt;
service.ai.stream = async (input) => {
  calibrationPrompt = input;
  return { text: input.purpose === 'meeting-correct-one' ? '校正内容。' : '<<<l1>>>\n校正内容。\n<<<translation>>>\n\n<<<end>>>' };
};
const calibrationOptions = { domain: 'medical', topic: '测试会议主题', agendaEntries: serviceAgenda.entries, targetLang: 'off' };
await service.ai.correctAndTranslate([{ id: 'l1', raw: '校正内容', speakerName: '李讲者', speakerOrg: '测试单位' }], calibrationOptions);
assert.match(JSON.stringify(calibrationPrompt.messages), /测试会议主题/);
assert.match(JSON.stringify(calibrationPrompt.messages), /病例/);
assert.match(calibrationPrompt.messages[0].content[0].text, /李讲者.*测试单位/);
await service.ai.correctOne({ raw: '校正内容', speakerName: '李讲者' }, calibrationOptions);
assert.match(JSON.stringify(calibrationPrompt.messages), /李讲者/);
assert.match(JSON.stringify(calibrationPrompt.messages), /病例/);

// Following is temporarily disabled in the UI, settings migration and API.
serviceMeeting.status = 'listening';
serviceMeeting.autoMic = true;
serviceMeeting.micEnabled = false;
let micStarts = 0, probes = 0;
service.startMicCapture = async (meeting) => { micStarts += 1; meeting.micHandle = { stop() {} }; };
service.detectMicrophones = async () => { probes += 1; return [{ deviceId: 'mic' }]; };
await service.pollMicActivity(serviceMeeting);
service.startMicMonitor(serviceMeeting);
assert.equal(probes, 0);
assert.ok(!serviceMeeting.micMonitorTimer);
assert.equal(normalizeSettings({ micMode: 'follow' }).micMode, 'off');
assert.equal(normalizeSettings({ autoMic: true, micEnabled: true }).micEnabled, false);
assert.equal(normalizeSettings({}, { micMode: 'follow', autoMic: true }).autoMic, false);
await assert.rejects(service.setMicMode('follow'), { code: 'MIC_FOLLOW_DISABLED' });
await service.setMicMode('on');
assert.equal(micStarts, 1);
assert.equal(serviceMeeting.micEnabled, true);
await service.setMicMode('off');
assert.equal(serviceMeeting.micEnabled, false);
assert.equal(serviceMeeting.micHandle, null);

// A structured (hand-edited) pending agenda must survive start() unchanged:
// re-parsing the rendered text would collapse the two participants into one.
const renderedMulti = formatAgendaEditorText(multiSession.entries);
service.active.status = 'ended';
service.lastSettings.topic = '不应继承的会议主题';
await service.newMeeting();
assert.equal(service.lastSettings.topic, '');
service.runCapturePipeline = async () => {};
service.refineAgendaWithLlm = () => {};
service.pendingAgenda = {
  entries: multiSession.entries,
  warnings: [],
  source: 'manual',
  text: renderedMulti,
  parsedBy: 'manual',
  updatedAt: nowMs
};
const started = await service.start({ micEnabled: false, agendaText: renderedMulti });
assert.equal(started.active.topic, '');
assert.equal(started.active.agenda.entries.length, 1);
assert.equal(started.active.agenda.entries[0].participants.length, 2);
assert.equal(started.active.agenda.parsedBy, 'manual');
// Stop must drain both VAD tails even though ordinary enqueue is disabled.
const tailSources = [];
service.transcribeSegment = async (_meeting, _segment, source) => { tailSources.push(source); };
service.waitForCorrections = async () => {};
service.refineConversation = async () => {};
service.runSummary = async () => {};
const tailSegment = { samples: new Float32Array(16000), startMs: 0, endMs: 1000 };
const fullQueue = { stopping: true, asrPending: 40, asrQueue: Promise.resolve() };
let finalCalls = 0;
const queueProbe = { transcribeSegment: async () => { finalCalls += 1; }, emit() {} };
MeetingService.prototype.enqueueSegment.call(queueProbe, fullQueue, tailSegment);
MeetingService.prototype.enqueueSegment.call(queueProbe, fullQueue, tailSegment, 'loopback', { final: true });
await fullQueue.asrQueue;
assert.equal(finalCalls, 1);
service.active.vad = { flush: () => [tailSegment] };
service.active.micVad = { flush: () => [tailSegment] };
Object.assign(service.active, { topic: '历史主题', domain: 'medical', glossary: '专用术语', role: 'chair',
  organizer: '主办单位', undertaker: '承办单位', sponsor: '赞助单位' });
service.lastSettings = normalizeSettings(service.active);
await service.stop();
assert.equal(service.active.organizer, '主办单位');
assert.equal(service.active.role, 'chair');
assert.equal(service.lastSettings.organizer, '');
assert.equal(service.lastSettings.undertaker, '');
assert.equal(service.lastSettings.sponsor, '');
assert.equal(service.lastSettings.role, '');
assert.equal(service.lastSettings.domain, 'general');
assert.equal(service.lastSettings.glossary, '');
assert.equal(service.pendingAgenda.entries.length, 0);
assert.deepEqual(tailSources, ['loopback', 'mic']);
let stoppedMic = false;
service.active.status = 'listening';
service.active.micHandle = { stop() { stoppedMic = true; } };
service.failMeeting(service.active, new Error('capture disconnected'));
assert.equal(stoppedMic, true);
assert.equal(service.active.micHandle, null);
assert.equal(service.active.micEnabled, false);
// A runtime socket failure retries the same meeting, deduplicates duplicate
// close/error notifications and preserves the meeting's original start time.
service.active.status = 'listening';
service.active.stopping = false;
service.active.startedAt = Date.now() - 60000;
const originalStart = service.active.startedAt;
service.captureRetryDelayMs = 0;
let reconnectAttempts = 0;
service.startCapture = async (meeting) => {
  reconnectAttempts += 1;
  if (reconnectAttempts === 1) throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  meeting.status = 'capturing';
};
service.captureDisconnected(service.active, new Error('read ECONNRESET'));
service.captureDisconnected(service.active, new Error('socket closed'));
await service.active.captureRecovery;
assert.equal(reconnectAttempts, 2);
assert.equal(service.active.status, 'listening');
assert.equal(service.active.startedAt, originalStart);
reconnectAttempts = 0;
service.startCapture = async (meeting) => {
  reconnectAttempts += 1;
  if (reconnectAttempts === 1) service.captureDisconnected(meeting, new Error('reset immediately after reconnect'));
};
service.captureDisconnected(service.active, new Error('reset'));
await service.active.captureRecovery;
assert.equal(reconnectAttempts, 2, 'disconnect during an in-flight reconnect must not be lost');
service.startCapture = async () => { throw new Error('unavailable device'); };
service.captureDisconnected(service.active, new Error('read ECONNRESET'));
await service.active.captureRecovery;
assert.equal(service.active.status, 'error');
assert.match(service.active.error, /CAPTURE_RECONNECT_FAILED/);
const offsetQueue = { stopping: false, asrPending: 0, asrQueue: Promise.resolve(), captureOffsetMs: 42000 };
let resumedStart;
MeetingService.prototype.enqueueSegment.call({ emit() {}, async transcribeSegment(_meeting, segment) { resumedStart = segment.startMs; } }, offsetQueue, tailSegment);
await offsetQueue.asrQueue;
assert.equal(resumedStart, 42000);
service.active.status = 'listening';
service.active.stopping = false;
service.captureRetryDelayMs = 10;
let startsAfterStop = 0;
service.startCapture = async () => { startsAfterStop += 1; };
const cancelledRecovery = service.recoverCapture(service.active, new Error('reset'));
service.active.stopping = true;
await cancelledRecovery;
assert.equal(startsAfterStop, 0);
service.dispose();
// start() fires a few fire-and-forget writes; let them settle before cleanup.
await new Promise((resolve) => setTimeout(resolve, 80));
await fsp.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

// Clusterer ids survive a merge without being reused.
const idClusterer = new SpeakerClusterer({ threshold: 0.66 });
const idA = idClusterer.assign(vector(0.1), 1800);
const idB = idClusterer.assign(vector(1.7), 1800);
const idC = idClusterer.assign(vector(2.9), 1800);
assert.notEqual(idA.id, idB.id);
assert.equal(idClusterer.merge(idA.id, idB.id), true);
const idD = idClusterer.create(vector(4.1));
assert.ok(![idA.id, idB.id, idC.id].includes(idD.id), `reused id ${idD.id}`);
assert.equal(idClusterer.list().filter((speaker) => speaker.id === idD.id).length, 1);

console.log('selftest: agenda, scripts, speakers, audio/VAD, echo gating, editable records, structured start, capture cleanup, sentence splitting, calibration context, independent voice labels, filler archives and microphone detection all passed');
