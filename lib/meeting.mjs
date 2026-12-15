import { AsyncLocalStorage } from 'node:async_hooks';
// The live meeting state machine.
//
// One active meeting owns:
//   - a native WASAPI loopback capture and its VAD segmentation,
//   - a serialized SenseVoice ASR queue,
//   - a debounced LLM correction/translation queue,
//   - a rolling minutes generator,
//   - a Q&A queue whose answers stream to the browser over SSE,
//   - a small on-disk history under ~/.dsh/meetings.
//
// All mutations happen on the Host; the browser is a projection of `snapshot()`
// plus incremental events.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { PcmTo16k, TARGET_RATE, VadSegmenter, encodeWav16 } from './audio.mjs';
import { EchoGate, textSimilarity } from './aec.mjs';
import { isOmittedText } from './prompts.mjs';
import { TURN_MAX_MS, sentenceCut, splitCorrectedLine } from './turns.mjs';
import { activeMicrophones, ensureNativeHelper, listRenderDevices, ocrImage, startLoopback } from './native.mjs';
import { documentPageImages, extractAgendaText, extensionOf } from './office.mjs';
import { SpeechAsr } from './asr.mjs';
import { SpeakerClusterer, SpeakerEncoder, ensureSpeakerModel, loadSherpa, verifySpeakerModel } from './speaker.mjs';
import { importModel as importModelFiles, modelStatus, modelsRoot } from './models.mjs';
import { clockText, currentAgenda, entriesFromLlm, formatAgendaEditorText, formatAgendaEntry, normalizeOcrText, parseAgenda, agendaParticipants } from './agenda.mjs';
import { cueKindFor, dueCues, isRole, minutesOfDay, normalizePersonName, roleLabel } from './script.mjs';
import { DOMAINS, MeetingAi, SUMMARY_LANGUAGES, TARGET_LANGUAGES } from './ai.mjs';
import { DEFAULT_CHAIR_SCRIPT_PROMPT, DEFAULT_HOST_SCRIPT_PROMPT, DEFAULT_SCRIPT_PROMPT, MAX_PROMPT_CHARS, nameMatches } from './script.mjs';
import { clampString, clampText, nowIso, safeError, sleep } from './util.mjs';

const MIC_FOLLOW_ENABLED = false;
const ASR_LANGUAGES = new Set(['auto', 'zh', 'en', 'yue', 'ja', 'ko']);
const CORRECTION_BATCH = 6;
const CORRECTION_BATCH_MAX = 10;
const CORRECTION_DEBOUNCE_MS = 250;
const SUMMARY_INTERVAL_MS = 60000;
const SUMMARY_MIN_NEW_LINES = 4;
const SUMMARY_MIN_GAP_MS = 45000;
const SUMMARY_IDLE_MS = 90000;
const MAX_ASR_QUEUE = 40;
const TURN_GAP_MS = 45000;
const TURN_SPLIT_MS = TURN_MAX_MS;
const REFINE_INTERVAL_MS = 60000;
const REFINE_MAX_CHARS = 14000;
// Echo gating is on by default; DSH_MEETING_AEC=shadow records the decisions
// without dropping anything, DSH_MEETING_AEC=off disables it entirely.
const AEC_MODE = process.env.DSH_MEETING_AEC === 'off'
  ? 'off'
  : (process.env.DSH_MEETING_AEC === 'shadow' ? 'shadow' : 'on');

function newMeetingId() {
  const date = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `${stamp}-${randomUUID().slice(0, 4)}`;
}

/** Local calendar date (the model must not be told the UTC date). */
function localDateText(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const ORGANIZATION_FIELDS = ['organizer', 'undertaker', 'sponsor'];
const EMPTY_MEETING_CONTEXT = {
  title: '', topic: '', role: '', domain: 'general', customDomain: '', glossary: '',
  organizer: '', undertaker: '', sponsor: '', targetLang: 'off', asrLang: 'auto', summaryLang: 'zh'
};

function organizationsOf(settings) {
  return Object.fromEntries(ORGANIZATION_FIELDS.map((key) => [key, settings[key] || '']));
}

function normalizeSettings(input = {}, previous = {}) {
  const domain = typeof input.domain === 'string' && Object.hasOwn(DOMAINS, input.domain)
    ? input.domain
    : (previous.domain ?? 'general');
  let micMode = ['on', 'off', 'follow'].includes(input.micMode) ? input.micMode
    : input.autoMic !== undefined ? (input.autoMic ? 'follow' : (input.micEnabled ? 'on' : 'off'))
    : input.micEnabled !== undefined ? (input.micEnabled ? 'on' : 'off')
    : previous.micMode ?? (previous.autoMic ? 'follow' : previous.micEnabled ? 'on' : 'off');
  if (!MIC_FOLLOW_ENABLED && micMode === 'follow') micMode = 'off'; // Meeting following is temporarily disabled.
  return {
    title: typeof input.title === 'string' ? clampText(input.title, 120) : (previous.title ?? ''),
    ...Object.fromEntries(ORGANIZATION_FIELDS.map((key) => [
      key, typeof input[key] === 'string' ? clampText(input[key].trim(), 300) : (previous[key] ?? '')
    ])),
    // Role is part of the meeting context, not the durable profile: it starts
    // empty and is remembered only for this meeting (and the pending setup).
    role: input.role === '' ? '' : (isRole(input.role) ? input.role : (previous.role ?? '')),
    domain,
    customDomain: typeof input.customDomain === 'string' ? clampText(input.customDomain.trim(), 60) : (previous.customDomain ?? ''),
    topic: typeof input.topic === 'string' ? input.topic.trim().slice(0, 200) : (previous.topic ?? ''),
    glossary: clampText(input.glossary, 2000, previous.glossary ?? ''),
    targetLang: typeof input.targetLang === 'string' && Object.hasOwn(TARGET_LANGUAGES, input.targetLang)
      ? input.targetLang
      : (previous.targetLang ?? 'off'),
    asrLang: typeof input.asrLang === 'string' && ASR_LANGUAGES.has(input.asrLang)
      ? input.asrLang
      : (previous.asrLang ?? 'auto'),
    summaryLang: typeof input.summaryLang === 'string' && Object.hasOwn(SUMMARY_LANGUAGES, input.summaryLang)
      ? input.summaryLang
      : (previous.summaryLang ?? 'zh'),
    webSearch: input.webSearch === undefined ? (previous.webSearch ?? true) : input.webSearch !== false,
    deviceId: clampString(input.deviceId, 400, previous.deviceId ?? ''),
    micMode,
    micEnabled: micMode === 'on',
    autoMic: micMode === 'follow',
    micDeviceId: clampString(input.micDeviceId, 400, previous.micDeviceId ?? ''),
    speakers: input.speakers === undefined ? (previous.speakers ?? true) : input.speakers !== false,
    speakerThreshold: Number.isFinite(Number(input.speakerThreshold))
      ? Math.min(0.95, Math.max(0.4, Number(input.speakerThreshold)))
      : (previous.speakerThreshold ?? 0.66),
    sensitivity: Number.isFinite(Number(input.sensitivity))
      ? Math.min(1, Math.max(0, Number(input.sensitivity)))
      : (previous.sensitivity ?? 0.5)
  };
}

/** The user's own name is a durable local profile, not a per-meeting setting. */
function normalizeProfile(input = {}, previous = {}) {
  const userName = typeof input.userName === 'string'
    ? clampText(input.userName.replace(/\s+/g, ' ').trim(), 40)
    : (previous.userName ?? '');
  const userOrg = typeof input.userOrg === 'string'
    ? clampText(input.userOrg.replace(/\s+/g, ' ').trim(), 60)
    : (previous.userOrg ?? '');
  // The domain is durable too: a clinician should not have to pick 医学/临床
  // again for every meeting.
  const domain = typeof input.domain === 'string' && Object.hasOwn(DOMAINS, input.domain)
    ? input.domain
    : (previous.domain ?? 'general');
  const customDomain = typeof input.customDomain === 'string'
    ? clampText(input.customDomain.replace(/\s+/g, ' ').trim(), 60)
    : (previous.customDomain ?? '');
  // The role is meeting context, not profile data: it is deliberately not
  // stored here, so a new meeting starts with an empty role again.
  return { userName, userOrg, expertise: typeof input.expertise === 'string' ? input.expertise : (previous.expertise || ''), domain, customDomain, updatedAt: Date.now() };
}

/**
 * State of the script draft (讲词 / 串词).  Kept on the service so agenda
 * uploads before a meeting starts can already generate it.
 */
function emptyScript() {
  return { status: 'idle', markdown: '', prompt: '', error: null, updatedAt: 0, agendaUpdatedAt: 0, userName: '' };
}

function normalizeStoredScript(raw) {
  const empty = emptyScript();
  if (raw === null || typeof raw !== 'object') return empty;
  const markdown = typeof raw.markdown === 'string' ? raw.markdown : '';
  const status = raw.status === 'error' ? 'error' : (markdown.length > 0 ? 'done' : 'idle');
  return {
    status,
    markdown,
    prompt: clampText(raw.prompt, MAX_PROMPT_CHARS),
    error: typeof raw.error === 'string' && raw.error.length > 0 ? raw.error : null,
    updatedAt: Number(raw.updatedAt) || 0,
    agendaUpdatedAt: Number(raw.agendaUpdatedAt) || 0,
    userName: clampString(raw.userName, 40, '')
  };
}

async function atomicWrite(file, data) {
  const temp = `${file}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
  await fsp.writeFile(temp, data, 'utf8');
  try {
    await fsp.rename(temp, file);
  } catch {
    await fsp.writeFile(file, data, 'utf8');
    await fsp.rm(temp, { force: true }).catch(() => {});
  }
}

function voiceprintIdOf(record) {
  return record.voiceprintId ?? (/^(?:sp\d+|self)$/.test(String(record.speakerId)) ? record.speakerId : null);
}

const STAFF_SPEAKER = Object.freeze({ id: 'staff', name: '工作人员', org: '', source: 'roster' });

function isSpeakerHandoff(text, name) {
  const normalized = normalizePersonName(text);
  const target = normalizePersonName(name);
  const index = target ? normalized.lastIndexOf(target) : -1;
  return index >= 0 && /(?:有请|接下来请|下面请|下一位(?:是|请)?|把时间交给|交给)[^。！？；.!?]{0,18}$/u
    .test(normalized.slice(0, index));
}

function publicLine(line) {
  return {
    id: line.id,
    at: line.at,
    startMs: line.startMs,
    endMs: line.endMs,
    raw: line.raw,
    text: line.text,
    translation: line.translation,
    speakerId: line.speakerId ?? null,
    voiceprintId: voiceprintIdOf(line),
    speakerName: line.speakerName ?? null,
    speakerOrg: line.speakerOrg ?? null,
    speakerSuggested: line.speakerSuggested === true,
    speakerManual: line.speakerManual === true,
    speakerInference: line.speakerInference ?? null,
    modelTokens: line.modelTokens ?? 0,
    tokensEstimated: line.tokensEstimated === true,
    correctionStatus: line.correctionStatus,
    translationStatus: line.translationStatus,
    correctionError: line.correctionError ?? null,
    omitted: line.omitted === true
  };
}

function publicTurn(turn) {
  return {
    id: turn.id,
    speakerId: turn.speakerId ?? null,
    voiceprintId: voiceprintIdOf(turn),
    speakerName: turn.speakerName ?? null,
    speakerOrg: turn.speakerOrg ?? null,
    speakerSuggested: turn.speakerSuggested === true,
    startMs: turn.startMs,
    endMs: turn.endMs,
    text: turn.text,
    translation: turn.translation,
    correctionStatus: turn.correctionStatus,
    refinedAt: turn.refinedAt ?? 0,
    refinedSourceKey: turn.refinedSourceKey ?? null,
    updatedAt: turn.updatedAt ?? 0,
    closed: turn.closed === true,
    segments: Array.isArray(turn.lines) ? turn.lines.map(publicLine) : []
  };
}

function buildTurnsFromLines(lines) {
  const turns = [];
  let sequence = 0;
  for (const line of Array.isArray(lines) ? lines : []) {
    if (line.omitted) continue;
    const last = turns[turns.length - 1];
    const canJoin = last
      && last.speakerId
      && line.speakerId
      && (last.voiceprintId ?? last.speakerId) === (line.voiceprintId ?? line.speakerId)
      && !line.speakerInference?.handoff
      && last.lines[0]?.speakerInference?.slot === line.speakerInference?.slot
      && last.speakerName === line.speakerName && (last.speakerOrg || '') === (line.speakerOrg || '')
      && Number(line.startMs) - Number(last.endMs) <= TURN_GAP_MS
      && Number(line.startMs) - Number(last.startMs) < TURN_SPLIT_MS;
    if (canJoin) {
      last.lines.push(line);
      last.endMs = line.endMs;
      line.turnId = last.id;
      continue;
    }
    const turn = {
      id: `t${sequence += 1}`,
      speakerId: line.speakerId ?? null,
      voiceprintId: voiceprintIdOf(line),
      speakerName: line.speakerName ?? null,
      speakerOrg: line.speakerOrg ?? null,
      speakerSuggested: line.speakerSuggested === true,
      startMs: line.startMs,
      endMs: line.endMs,
      lines: [line],
      text: '',
      translation: '',
      refinedText: '',
      refinedThroughLineId: null,
      refinedAt: 0,
      correctionStatus: 'done',
      updatedAt: Date.now()
    };
    line.turnId = turn.id;
    turns.push(turn);
  }
  for (const turn of turns) {
    turn.text = turn.lines.map((line) => line.text || line.raw).filter(Boolean).join(' ');
    turn.translation = turn.lines.map((line) => line.translation || '').filter(Boolean).join(' ');
    const pending = turn.lines.some((line) => line.correctionStatus === 'pending' || line.correctionStatus === 'correcting');
    const failed = turn.lines.some((line) => line.correctionStatus === 'error');
    turn.correctionStatus = pending ? 'pending' : failed ? 'partial' : 'done';
  }
  return turns;
}

function publicCue(cue) {
  return {
    key: cue.key,
    index: cue.index,
    kind: cue.kind,
    role: cue.role,
    entryText: cue.entryText,
    markdown: cue.markdown,
    status: cue.status,
    error: cue.error ?? null,
    at: cue.at,
    auto: cue.auto === true
  };
}

function publicAnswer(answer) {
  return {
    id: answer.id,
    at: answer.at,
    question: answer.question,
    text: answer.text,
    status: answer.status,
    sources: answer.sources,
    searchError: answer.searchError ?? null,
    error: answer.error ?? null
  };
}

export class MeetingService {
  constructor(ctx, options = {}) {
    this.ctx = ctx;
    this.dataRoot = options.dataRoot;
    this.logger = options.logger ?? ctx.logger;
    this.ai = new MeetingAi(ctx);
    this.ai.personalContext = () => this.profile;
    this.answerJobs = new Map();
    this.usageScope = new AsyncLocalStorage();
    this.ai.onUsage = (usage) => this.recordModelUsage(usage);
    this.refineFailures = new WeakMap();
    this.asr = new SpeechAsr(ctx);
    this.subscribers = new Set();
    this.active = null;
    this.seq = 0;
    this.disposed = false;
    this.abort = new AbortController();
    this.summaryTimer = null;
    this.prepareTask = null;
    this.speakerModelPath = null;
    this.devicesCache = { loopback: { at: 0, devices: [] }, mic: { at: 0, devices: [] } };
    this.lastSettings = normalizeSettings({});
    this.pendingAgenda = { text: '', entries: [], warnings: [], updatedAt: 0, source: 'text' };
    this.profileFile = path.join(this.dataRoot, 'profile.json');
    this.scriptDraftFile = path.join(this.dataRoot, 'script-draft.json');
    this.profile = { userName: '', userOrg: '', expertise: '', domain: 'general', customDomain: '', updatedAt: 0 };
    this.script = emptyScript();
    this.scriptToken = 0;
    this.lastClientError = null;
    this.pendingCues = [];
    this.pendingDocument = null;
    this.pendingCueState = { status: 'idle', key: null, updatedAt: 0, error: null };
    this.pendingCueBusy = false;
    this.cleanupStarted = false;
    this.loadLocalState();
  }

  /** Restore the durable profile and the pending script draft (sync, tiny files). */
  loadLocalState() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.profileFile, 'utf8'));
      this.profile = {
        userName: clampString(raw?.userName, 40, ''),
        userOrg: clampString(raw?.userOrg, 60, ''),
        expertise: typeof raw?.expertise === 'string' ? raw.expertise : '',
        domain: typeof raw?.domain === 'string' && Object.hasOwn(DOMAINS, raw.domain) ? raw.domain : 'general',
        customDomain: clampString(raw?.customDomain, 60, ''),
        updatedAt: Number(raw?.updatedAt) || 0
      };
    } catch {
      // first run: no profile yet
    }
    try {
      this.script = normalizeStoredScript(JSON.parse(fs.readFileSync(this.scriptDraftFile, 'utf8')));
    } catch {
      // first run: no script draft yet
    }
  }

  /* ------------------------------------------------------------------ */
  /* events                                                             */
  /* ------------------------------------------------------------------ */

  emit(type, payload) {
    if (this.disposed) return;
    this.seq += 1;
    const event = { seq: this.seq, type, payload, at: nowIso() };
    for (const subscriber of this.subscribers) {
      try {
        subscriber(event);
      } catch {
        // one dead browser connection must not break the meeting
      }
    }
  }

  subscribe(subscriber) {
    this.subscribers.add(subscriber);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  /* ------------------------------------------------------------------ */
  /* snapshots                                                          */
  /* ------------------------------------------------------------------ */

  snapshot() {
    const asr = this.asr.snapshot();
    return {
      ok: true,
      seq: this.seq,
      now: nowIso(),
      active: this.active === null ? null : this.serializeMeeting(this.active),
      settings: this.lastSettings,
      profile: {
        userName: this.profile.userName,
        userOrg: this.profile.userOrg,
        expertise: this.profile.expertise,
        domain: this.profile.domain,
        customDomain: this.profile.customDomain
      },
      script: this.publicScript(),
      agenda: this.publicAgenda(this.agendaInUse()),
      pendingAgenda: this.publicAgenda(this.pendingAgenda),
      agendaNow: this.agendaNow(this.active ? this.active.agenda : this.pendingAgenda),
      cues: this.active ? (this.active.cues ?? []).map(publicCue) : this.pendingCues.map(publicCue),
      cueState: this.active ? (this.active.cueState ?? { status: 'idle' }) : this.pendingCueState,
      hasTodayMeeting: this.hasTodayMeeting(),
      todayMeetings: this.todayMeetings().length,
      asr,
      services: {
        llm: Boolean(this.ai.llm()),
        model: this.ai.selection() ?? null,
        speech: asr.available,
        web: (() => {
          try {
            return Boolean(this.ctx.get('web')?.search);
          } catch {
            return false;
          }
        })()
      }
    };
  }

  /** Diagnostics for support: client-module registration and native paths. */
  debug() {
    let client = { error: 'clientModules unavailable' };
    try {
      const registry = this.ctx.get('clientModules');
      const graph = registry?.graph?.();
      const entries = Array.isArray(graph?.entries) ? graph.entries : [];
      client = {
        total: entries.length,
        meeting: entries.filter((entry) => entry.id === 'dsh-plugin-live-meeting'),
        clientPath: registry?.clientPath?.('dsh-plugin-live-meeting') ?? null
      };
    } catch (error) {
      client = { error: safeError(error) };
    }
    return {
      ok: true,
      now: nowIso(),
      client,
      dataRoot: this.dataRoot,
      activeId: this.active?.id ?? null,
      modelDiagnostics: this.active?.modelDiagnostics?.slice(-100) ?? [],
      lastClientError: this.lastClientError,
      vision: this.ai.lastVision ?? null,
      lastServerError: this.lastServerError ?? null,
      pendingDocument: this.pendingDocument
        ? { fileName: this.pendingDocument.fileName, images: this.pendingDocument.images?.length ?? 0 }
        : null,
      speakerModel: path.join(this.dataRoot, '.models', 'campplus_zh_16k.onnx'),
      native: path.join(this.dataRoot, '.native', 'LoopbackCapture.exe'),
      aec: {
        mode: AEC_MODE,
        gate: this.active?.echoGate
          ? { stats: this.active.echoGate.stats, last: this.active.echoGate.last }
          : null,
        state: this.active?.echoState ?? null
      }
    };
  }

  /* ------------------------------------------------------------------ */
  /* personal profile and speech drafts                                 */
  /* ------------------------------------------------------------------ */

  /** The browser-facing shape of the script draft. */
  publicScript() {
    return {
      status: this.script.status,
      markdown: this.script.markdown,
      prompt: this.script.prompt,
      defaultPrompt: this.roleInUse() === 'chair' ? DEFAULT_CHAIR_SCRIPT_PROMPT
        : this.isHost() ? DEFAULT_HOST_SCRIPT_PROMPT : DEFAULT_SCRIPT_PROMPT,
      error: this.script.error,
      updatedAt: this.script.updatedAt,
      agendaUpdatedAt: this.script.agendaUpdatedAt,
      userName: this.script.userName
    };
  }

  agendaInUse() {
    return this.active && !['ended', 'error'].includes(this.active.status) ? this.active.agenda : this.pendingAgenda;
  }

  /**
   * The browser-facing agenda: the stored object plus the structured entries
   * rendered as editable text.  The panel puts this back into the agenda box
   * after an AI parse so the box never keeps the OCR/extracted source text.
   */
  publicAgenda(agenda) {
    if (!agenda || typeof agenda !== 'object') return agenda;
    const entries = Array.isArray(agenda.entries) ? agenda.entries : [];
    return { ...agenda, structuredText: formatAgendaEditorText(entries) };
  }

  /** Role for the meeting in progress, or the pending setup's choice. */
  roleInUse() {
    const active = this.active;
    if (active && typeof active.role === 'string') return active.role;
    return this.lastSettings.role ?? '';
  }

  /** A host speaks for the whole meeting, not only for their own slots. */
  isHost() {
    return ['host', 'chair'].includes(this.roleInUse());
  }

  /**
   * Which agenda slot is "now".  A pinned index — the user clicked a row —
   * wins over the clock, so a meeting that starts late or skips an item still
   * shows the item that is actually being discussed.
   */
  agendaNow(agenda) {
    const entries = Array.isArray(agenda?.entries) ? agenda.entries : [];
    const raw = agenda?.pinnedIndex;
    const pinned = raw === null || raw === undefined ? null : Number(raw);
    if (Number.isInteger(pinned) && pinned >= 0 && pinned < entries.length) {
      const now = new Date();
      const minutes = now.getHours() * 60 + now.getMinutes();
      return { status: 'pinned', entry: entries[pinned], minutes, clock: clockText(minutes) };
    }
    return currentAgenda(entries, new Date());
  }

  llmAgendaContext(meeting) {
    if (meeting.readOnly || !['listening', 'capturing'].includes(meeting.status)) return '';
    const now = this.agendaNow(meeting.agenda);
    return ['current', 'pinned'].includes(now.status) && now.entry ? formatAgendaEntry(now.entry) : '';
  }

  /** Agenda entries whose speaker matches the user's durable name. */
  ownAgendaEntries() {
    const agenda = this.active?.agenda ?? this.agendaInUse();
    const entries = agenda && Array.isArray(agenda.entries) ? agenda.entries : [];
    if (this.profile.userName.length === 0) return [];
    return entries.filter((entry) => nameMatches(entry?.speaker, this.profile.userName));
  }

  /**
   * Save the user's own name.  It is a durable local profile, independent of
   * any single meeting, and it decides which agenda slots count as "mine".
   */
  async updateProfile(input = {}) {
    const previousName = this.profile.userName;
    const previousExpertise = this.profile.expertise;
    this.profile = normalizeProfile(input, this.profile);
    try {
      await fsp.mkdir(this.dataRoot, { recursive: true });
      await atomicWrite(this.profileFile, `${JSON.stringify(this.profile, null, 2)}\n`);
    } catch (error) {
      this.logger?.warn?.(`meeting: could not write profile: ${safeError(error)}`);
    }
    this.emit('profile', { ...this.profile });
    this.emit('state', this.snapshot());
    // A changed specialty affects the draft's perspective, too. Saving an
    // unchanged profile does not spend another model call.
    if (previousName !== this.profile.userName || previousExpertise !== this.profile.expertise) this.maybeAutoScripts();
    return this.snapshot();
  }

  /**
   * Start (or restart) the 讲词/串词 draft.  Validation is synchronous; the
   * model call runs in the background and progress travels on 'script'.
   *
   * Deliberately refuses to write anything unless the user's name appears in
   * the agenda: the draft is only for the user, never a generic host script.
   */
  startScriptWrite(input = {}) {
    if (this.disposed) throw Object.assign(new Error('会议插件已卸载'), { code: 'DISPOSED' });
    const agenda = this.active?.agenda ?? this.agendaInUse();
    const entries = agenda && Array.isArray(agenda.entries) ? agenda.entries : [];
    if (entries.length === 0) {
      throw Object.assign(new Error('请先上传或粘贴会议日程，再生成讲词与串词'), { code: 'NO_AGENDA', status: 400 });
    }
    if (this.profile.userName.length === 0) {
      throw Object.assign(new Error('请先在设置里填写「我的姓名」；只有日程里出现你的名字时才会生成讲词'), {
        code: 'NO_USER_NAME',
        status: 400
      });
    }
    if (this.ownAgendaEntries().length === 0 && !this.isHost()) {
      throw Object.assign(new Error(`日程里没有出现“${this.profile.userName}”，不生成讲词与串词`), {
        code: 'NO_AGENDA_MATCH',
        status: 400
      });
    }
    if (this.active !== null && this.active.readOnly) {
      throw Object.assign(new Error('历史会议是只读的，不能重新生成讲词'), { code: 'READONLY', status: 403 });
    }
    const prompt = typeof input.prompt === 'string'
      ? clampText(input.prompt.trim(), MAX_PROMPT_CHARS)
      : this.script.prompt;
    const token = this.scriptToken + 1;
    this.scriptToken = token;
    this.script = {
      status: 'writing',
      markdown: this.script.markdown,
      prompt,
      error: null,
      updatedAt: Date.now(),
      agendaUpdatedAt: Number(agenda.updatedAt) || 0,
      userName: this.profile.userName
    };
    this.emit('script', this.publicScript());
    this.emit('state', this.snapshot());
    void this.runScriptWrite(token).catch((error) => {
      this.logger?.warn?.(`meeting: script generation failed: ${safeError(error)}`);
    });
    return this.publicScript();
  }

  async runScriptWrite(token) {
    const meeting = this.active;
    const prompt = this.script.prompt;
    let next;
    try {
      const markdown = await this.usageScope.run({ meeting, lines: [] }, () => this.ai.writeScripts({
        entries: (meeting?.agenda ?? this.pendingAgenda)?.entries ?? [],
        userName: this.profile.userName,
        userOrg: this.profile.userOrg,
        role: this.roleInUse(),
        title: meeting ? meeting.title : this.lastSettings.title,
        topic: meeting ? meeting.topic : this.lastSettings.topic,
        domain: meeting ? meeting.domain : this.lastSettings.domain,
        customDomain: meeting ? meeting.customDomain : this.lastSettings.customDomain,
        organizations: organizationsOf(meeting ?? this.lastSettings),
        glossary: meeting ? meeting.glossary : this.lastSettings.glossary,
        // A host's draft is written with what was actually said: the running
        // transcript and minutes feed the transitions between sessions.
        transcript: meeting ? this.cueTranscript(meeting, 16000) : '',
        speakerReview: meeting ? this.speakerReview(meeting) : [],
        summary: meeting?.summary?.markdown ?? '',
        date: localDateText(new Date(meeting?.createdAt || Date.now())),
        nowClock: meeting && (meeting.readOnly || ['ended', 'error'].includes(meeting.status)) ? '' : clockText(minutesOfDay(new Date())),
        prompt,
        signal: this.abort.signal
      }));
      next = { status: 'done', markdown, error: null };
    } catch (error) {
      if (token !== this.scriptToken) return;
      if (error?.code === 'ABORTED') return;
      next = { status: 'error', error: safeError(error) };
    }
    if (token !== this.scriptToken) return;
    this.script = { ...this.script, ...next, updatedAt: Date.now() };
    await this.persistScript();
    this.emit('script', this.publicScript());
    this.emit('state', this.snapshot());
  }

  /**
   * Auto generation after an agenda/profile change.  Skips silently unless the
   * user's name is set and present in the agenda; never throws.
   */
  maybeAutoScripts() {
    try {
      if (this.disposed) return;
      const entries = this.agendaInUse()?.entries ?? [];
      if (entries.length === 0) return;
      if (this.profile.userName.length === 0) return;
      if (this.active && (this.active.readOnly || ['ended', 'error'].includes(this.active.status))) return;
      if (this.ownAgendaEntries().length === 0 && !this.isHost()) {
        // No slot in this agenda belongs to the user: discard any in-flight
        // draft and keep what was already generated for another agenda.
        this.scriptToken += 1;
        if (this.script.status === 'writing') {
          this.script = {
            ...this.script,
            status: this.script.markdown.length > 0 ? 'done' : 'idle',
            updatedAt: Date.now()
          };
          this.emit('script', this.publicScript());
          this.emit('state', this.snapshot());
        }
        return;
      }
      this.startScriptWrite({ prompt: this.script.prompt });
    } catch {
      // A missing model or an aborted call must not break "应用日程".
    }
  }

  /** Persist the draft with the active meeting, or as a pending draft otherwise. */
  async persistScript() {
    const active = this.active;
    const state = {
      status: this.script.status,
      markdown: this.script.markdown,
      prompt: this.script.prompt,
      error: this.script.error,
      updatedAt: this.script.updatedAt,
      agendaUpdatedAt: this.script.agendaUpdatedAt,
      userName: this.script.userName
    };
    try {
      if (active !== null && !active.readOnly) {
        active.scripts = state;
        await atomicWrite(path.join(active.dir, 'scripts.md'), `${this.script.markdown}\n`);
        await this.persistMeta(active);
        return;
      }
      await fsp.mkdir(this.dataRoot, { recursive: true });
      await atomicWrite(this.scriptDraftFile, `${JSON.stringify(state, null, 2)}\n`);
    } catch (error) {
      this.logger?.warn?.(`meeting: could not write script draft: ${safeError(error)}`);
    }
  }

  serializeMeeting(meeting) {
    return {
      id: meeting.id,
      title: meeting.title,
      domain: meeting.domain,
      role: meeting.role ?? '',
      ...organizationsOf(meeting),
      customDomain: meeting.customDomain,
      topic: meeting.topic,
      glossary: meeting.glossary,
      targetLang: meeting.targetLang,
      asrLang: meeting.asrLang,
      summaryLang: meeting.summaryLang,
      webSearch: meeting.webSearch,
      deviceId: meeting.deviceId,
      micEnabled: meeting.micEnabled === true,
      autoMic: meeting.autoMic === true,
      micMode: meeting.micMode || (meeting.autoMic ? 'follow' : meeting.micEnabled ? 'on' : 'off'),
      micActivity: meeting.micActivity ?? null,
      micDeviceId: meeting.micDeviceId ?? '',
      sensitivity: meeting.sensitivity,
      speakersEnabled: meeting.speakers,
      speakerThreshold: meeting.speakerThreshold,
      speakers: meeting.speakersList,
      speakerState: meeting.speakerState,
      speakerError: meeting.speakerError,
      echoState: meeting.echoState ?? null,
      status: meeting.status,
      error: meeting.error,
      createdAt: meeting.createdAt,
      startedAt: meeting.startedAt,
      endedAt: meeting.endedAt,
      readOnly: meeting.readOnly === true,
      agenda: this.publicAgenda(meeting.agenda),
      agendaNow: this.agendaNow(meeting.agenda),
      capture: meeting.capture,
      asrState: meeting.asrState,
      counts: {
        lines: meeting.transcript.filter((line) => !line.omitted).length,
        turns: meeting.turns.length,
        corrected: meeting.transcript.filter((line) => !line.omitted && line.correctionStatus === 'done').length,
        answers: meeting.answers.length
      },
      tokenUsage: meeting.tokenUsage ?? null,
      refineState: meeting.refineState ?? { status: 'idle' },
      cues: Array.isArray(meeting.cues) ? meeting.cues.map(publicCue) : [],
      cueState: meeting.cueState ?? { status: 'idle' },
      summary: {
        markdown: meeting.summary.markdown,
        updatedAt: meeting.summary.updatedAt,
        status: meeting.summary.status,
        error: meeting.summary.error,
        version: meeting.summary.version
      },
      transcript: meeting.transcript.filter((line) => !line.omitted).map(publicLine),
      turns: meeting.turns.map(publicTurn),
      answers: meeting.answers.map(publicAnswer)
    };
  }

  /* ------------------------------------------------------------------ */
  /* lifecycle                                                          */
  /* ------------------------------------------------------------------ */

  async start(input = {}) {
    if (this.disposed) throw Object.assign(new Error('会议插件已卸载'), { code: 'DISPOSED' });
    if (this.active !== null && !this.active.readOnly
      && !['ended', 'error'].includes(this.active.status)) {
      throw Object.assign(new Error('已有一场会议正在进行，请先结束当前会议'), { code: 'MEETING_ACTIVE' });
    }
    const settings = normalizeSettings(input, this.lastSettings);
    this.lastSettings = settings;
    const agendaText = typeof input.agendaText === 'string' && input.agendaText.trim().length > 0
      ? input.agendaText
      : this.pendingAgenda.text;
    // The panel shows the AI-structured agenda in the box after a parse, so the
    // start payload may be that rendered text instead of the source document.
    // Either form means "use the pending structured agenda".
    const pendingStructured = formatAgendaEditorText(this.pendingAgenda.entries ?? []);
    const usesPendingAgenda = agendaText === this.pendingAgenda.text
      || (Array.isArray(this.pendingAgenda.entries) && this.pendingAgenda.entries.length > 0
        && (agendaText === pendingStructured || agendaText.trim() === pendingStructured.trim()));
    // A pending structured agenda (parsed by the model, or hand-edited in the
    // structured table) is reused as-is instead of being flattened by the line
    // parser again at "start".  Re-parsing a rendered multi-person row would
    // lose its participants and turn the slot back into one name.
    const refined = usesPendingAgenda
      && Array.isArray(this.pendingAgenda.entries)
      && this.pendingAgenda.entries.length > 0
      ? this.pendingAgenda
      : null;
    const agenda = {
      ...parseAgenda(agendaText, input.agendaFilename || ''),
      ...(refined
        ? {
          entries: refined.entries,
          warnings: refined.warnings,
          parsedBy: refined.parsedBy === 'manual' ? 'manual' : 'llm'
        }
        : {}),
      text: agendaText,
      updatedAt: usesPendingAgenda ? (Number(this.pendingAgenda.updatedAt) || 0) : Date.now()
    };
    // A pin chosen during setup stays the current session when listening starts.
    if (usesPendingAgenda && Number.isInteger(this.pendingAgenda.pinnedIndex)
      && this.pendingAgenda.pinnedIndex < (agenda.entries?.length ?? 0)) {
      agenda.pinnedIndex = this.pendingAgenda.pinnedIndex;
    }
    const id = newMeetingId();
    const dir = path.join(this.dataRoot, id);
    await fsp.mkdir(dir, { recursive: true });

    const meeting = {
      id,
      dir,
      ...settings,
      agenda,
      status: 'preparing',
      error: null,
      createdAt: Date.now(),
      startedAt: 0,
      endedAt: 0,
      readOnly: false,
      capture: null,
      micHandle: null,
      micConverter: null,
      micVad: null,
      micBusy: false,
      micWallBase: null,
      micSamples: 0,
      // The loopback stream is the reference signal for microphone echo gating.
      echoGate: AEC_MODE === 'off' ? null : new EchoGate({
        shadow: AEC_MODE === 'shadow',
        threshold: Number.isFinite(Number(process.env.DSH_MEETING_AEC_THRESHOLD))
          ? Number(process.env.DSH_MEETING_AEC_THRESHOLD)
          : undefined
      }),
      echoState: { segments: 0, echo: 0, dropped: 0, last: null },
      asrState: this.asr.snapshot(),
      speakerState: { phase: settings.speakers ? 'idle' : 'off' },
      speakerError: null,
      speakersList: [{ ...STAFF_SPEAKER }],
      clusterer: null,
      transcript: [],
      turns: [],
      turnSeq: 0,
      newSinceRefine: 0,
      tokenUsage: { total: 0, estimated: false },
      refineState: { status: 'idle', updatedAt: 0, error: null },
      refineBusy: false,
      refineTimer: null,
      turnsTimer: null,
      answers: [],
      summary: { markdown: '', updatedAt: 0, status: 'idle', error: null, version: 0 },
      lineSeq: 0,
      answerSeq: 0,
      newSinceSummary: 0,
      lastSummaryAttempt: 0,
      summaryBusy: false,
      correctionPending: [],
      correctionBusy: false,
      correctionTimer: null,
      asrQueue: Promise.resolve(),
      asrPending: 0,
      asrFailures: 0,
      stopping: false,
      transcriptTimer: null,
      answersTimer: null,
      scripts: emptyScript(),
      cues: [],
      cueState: { status: 'idle', key: null, updatedAt: 0, error: null },
      cueBusy: false,
      cueTimer: null
    };
    // Cue cards written during initialization (opening / thanks) belong to this
    // meeting, so the user does not have to regenerate them after starting.
    if (this.pendingCues.length > 0) {
      meeting.cues = this.pendingCues.map((cue) => ({ ...cue }));
      this.pendingCues = [];
    this.pendingDocument = null;
      this.pendingCueState = { status: 'idle', key: null, updatedAt: 0, error: null };
    }
    // A draft generated for the pending agenda before "开始听会" stays visible
    // in the new meeting instead of being silently dropped.
    const carriedScript = usesPendingAgenda
      && this.script.markdown.length > 0
      && Number(this.script.agendaUpdatedAt) > 0
      && Number(this.script.agendaUpdatedAt) === Number(this.pendingAgenda.updatedAt)
      ? { ...this.script }
      : emptyScript();
    meeting.scripts = carriedScript;
    this.scriptToken += 1;
    this.script = carriedScript;
    this.active = meeting;
    await this.persistMeta(meeting);
    if (meeting.scripts.markdown.length > 0) {
      await atomicWrite(path.join(meeting.dir, 'scripts.md'), `${meeting.scripts.markdown}\n`).catch(() => {});
    }
    this.emit('state', this.snapshot());
    this.refineAgendaWithLlm(meeting.agenda, agenda.entries.length);
    if (meeting.scripts.markdown.length === 0) this.maybeAutoScripts();
    void this.runCapturePipeline(meeting).catch((error) => {
      this.failMeeting(meeting, error);
    });
    return this.snapshot();
  }

  async runCapturePipeline(meeting) {
    this.emit('status', { status: 'preparing', message: '正在准备本地语音识别' });
    await this.asr.ensureReady((state) => {
      meeting.asrState = state;
      this.emit('asr', state);
    }, this.abort.signal);
    if (meeting.stopping || this.active !== meeting) return;

    await this.prepareSpeaker(meeting);
    if (meeting.stopping || this.active !== meeting) return;

    await this.startCapture(meeting);
    if (meeting.stopping || ['ended', 'error'].includes(meeting.status) || this.active !== meeting) return;
    if (meeting.micEnabled && !meeting.micHandle && !meeting.micBusy) {
      meeting.micBusy = true;
      void this.startMicCapture(meeting)
        .catch((error) => {
          this.emit('warning', { message: `麦克风采集不可用：${safeError(error)}` });
        })
        .finally(() => {
          meeting.micBusy = false;
          if (!meeting.micEnabled && meeting.micHandle) {
            try {
              meeting.micHandle.stop?.();
            } catch {
              // already stopped
            }
            meeting.micHandle = null;
            meeting.micConverter = null;
            meeting.micVad = null;
          }
        });
    }

    meeting.status = 'listening';
    meeting.startedAt = Date.now();
    this.emit('status', { status: 'listening', startedAt: meeting.startedAt });
    await this.persistMeta(meeting);
    this.startRefineTimer(meeting);
    this.startCueTimer(meeting);
    this.startMicMonitor(meeting);
  }

  /**
   * Load CAM++ and prepare the online clusterer.  Speaker labels are an
   * enhancement: a missing runtime or a failed 28 MB model download must not
   * stop the meeting itself.
   */
  async prepareSpeaker(meeting) {
    if (!meeting.speakers) {
      meeting.speakerState = { phase: 'off' };
      this.emit('speaker', { phase: 'off', speakers: [] });
      return;
    }
    meeting.speakerState = { phase: 'preparing' };
    this.emit('speaker', { phase: 'preparing', speakers: [] });
    try {
      const root = await modelsRoot(this.dataRoot);
      const model = await ensureSpeakerModel(this.dataRoot, {
        modelDir: path.join(root, 'speaker'),
        signal: this.abort.signal,
        logger: this.logger,
        onProgress: (state) => {
          meeting.speakerState = { ...state };
          this.emit('speaker', { ...state, speakers: meeting.speakersList });
        }
      });
      this.speakerModelPath = model;
      const sherpa = loadSherpa();
      this.speakerEncoder = new SpeakerEncoder(sherpa, model);
      meeting.clusterer = new SpeakerClusterer({ threshold: meeting.speakerThreshold });
      meeting.speakerState = { phase: 'ready' };
      this.emit('speaker', { phase: 'ready', speakers: meeting.speakersList });
    } catch (error) {
      meeting.speakerError = safeError(error);
      meeting.speakerState = { phase: 'error', error: meeting.speakerError };
      this.emit('speaker', { phase: 'error', error: meeting.speakerError, speakers: meeting.speakersList });
      this.emit('warning', { message: `发言人区分不可用：${meeting.speakerError}` });
    }
  }

  identifySpeaker(meeting, segment) {
    if (!this.speakerEncoder || !meeting.clusterer) return null;
    try {
      const embedding = this.speakerEncoder.embed(segment.samples);
      if (embedding === null) return null;
      const result = meeting.clusterer.assign(embedding, segment.endMs - segment.startMs, segment.startMs, segment.endMs);
      if (result !== null && result.created) {
        const roster = (meeting.speakersList || []).filter((speaker) => !/^sp\d+$/.test(speaker.id));
        meeting.speakersList = [...meeting.clusterer.list(), ...roster];
        this.emit('speaker', { phase: 'ready', speakers: meeting.speakersList, created: result.id });
      }
      return result;
    } catch (error) {
      // A single bad utterance must not disable the rest of the meeting.
      this.logger?.warn?.(`meeting: speaker embedding failed: ${safeError(error)}`);
      return null;
    }
  }

  agendaSpeakerSuggestion(meeting, speaker) {
    const { entry, status } = this.agendaNow(meeting.agenda);
    const entries = meeting.agenda?.entries ?? [];
    const slot = ['current', 'pinned'].includes(status) ? entries.indexOf(entry) : -1;
    const candidates = slot < 0 ? [] : agendaParticipants([entry]).filter((person) => person.name !== STAFF_SPEAKER.name);
    const voiceId = speaker?.id ?? null;
    const previous = meeting.turns.at(-1);
    const previousLine = previous?.lines.at(-1);
    const handoffTargets = [...candidates, STAFF_SPEAKER].filter((person) => isSpeakerHandoff(previousLine?.text || previousLine?.raw, person.name)
      && normalizePersonName(previous?.speakerName) !== normalizePersonName(person.name));
    const handoff = handoffTargets.length === 1;
    const known = this.findSpeakerIdentity(meeting, voiceId);
    // Start a separate turn even if the acoustic classifier merged the voices.
    // The context pass validates the actual label against the preceding words.
    if (handoff) return { slot, handoff, person: null, awaitingHandoff: true };
    if (!voiceId || !candidates.length) return { slot, person: null };
    const inSlot = (turn) => turn.lines[0]?.speakerInference?.slot === slot;
    const current = [...candidates, STAFF_SPEAKER].find((person) => normalizePersonName(person.name) === normalizePersonName(previous?.speakerName));
    if (previous && inSlot(previous) && voiceprintIdOf(previous) === voiceId) {
      const awaitingHandoff = previous.lines[0]?.speakerInference?.awaitingHandoff && !previous.speakerSuggested;
      if (awaitingHandoff) return { slot, person: null, awaitingHandoff: true };
      if (current && (known?.source !== 'manual' || previous.speakerSuggested)) return { slot, person: current };
    }
    if (known?.source === 'manual') return { slot, person: null };
    const observed = [...meeting.turns].reverse().filter(inSlot);
    const candidateIndex = (turn) => candidates.findIndex((person) =>
      normalizePersonName(person.name) === normalizePersonName(turn.speakerName));
    const recognized = observed.find((turn) => voiceprintIdOf(turn) === voiceId && candidateIndex(turn) >= 0);
    if (recognized) return { slot, person: candidates[candidateIndex(recognized)] };
    // A below-threshold match can be a duplicate cluster rather than a new
    // participant. Treat the order as provisional and let explicit context win.
    if (!speaker.created && observed.length && voiceprintIdOf(previous ?? {}) === voiceId) return { slot, person: null };
    const lastNamed = observed.find((turn) => candidateIndex(turn) >= 0);
    return { slot, person: candidates[lastNamed ? candidateIndex(lastNamed) + 1 : 0] ?? null };
  }

  captureDisconnected(meeting, error) {
    if (meeting.stopping || this.disposed || this.active !== meeting || ['ended', 'error'].includes(meeting.status)) return;
    if (!meeting.startedAt) { this.failMeeting(meeting, error); return; }
    meeting.captureFailureVersion = (meeting.captureFailureVersion || 0) + 1;
    meeting.captureLastError = error;
    if (meeting.captureRecovery) return;
    meeting.captureRecovery = this.recoverCapture(meeting, error).finally(() => { meeting.captureRecovery = null; });
  }

  async recoverCapture(meeting, originalError) {
    try { meeting.captureHandle?.stop?.(); } catch { /* already gone */ }
    meeting.captureHandle = null;
    for (const segment of meeting.vad?.flush?.() || []) this.enqueueSegment(meeting, segment);
    meeting.converter = null;
    meeting.vad = null;
    let lastError = originalError;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      if (meeting.stopping || this.disposed || this.active !== meeting || ['ended', 'error'].includes(meeting.status)) return;
      this.emit('warning', { message: `系统音频连接中断，正在重新连接（${attempt}/5）：${safeError(lastError)}` });
      try {
        await sleep(this.captureRetryDelayMs ?? Math.min(5000, attempt * 500), this.abort.signal);
        if (meeting.stopping || this.disposed || this.active !== meeting || ['ended', 'error'].includes(meeting.status)) return;
        const version = meeting.captureFailureVersion;
        await this.startCapture(meeting);
        if (meeting.stopping || this.disposed || this.active !== meeting || ['ended', 'error'].includes(meeting.status)) return;
        if (meeting.captureFailureVersion !== version) throw meeting.captureLastError;
        meeting.status = 'listening';
        await this.persistMeta(meeting);
        if (meeting.captureFailureVersion !== version) throw meeting.captureLastError;
        this.emit('status', { status: 'listening', startedAt: meeting.startedAt });
        this.emit('warning', { message: '系统音频已重新连接，继续转写；断连期间音频未能采集。' });
        return;
      } catch (error) { lastError = error; }
    }
    this.failMeeting(meeting, Object.assign(new Error(`音频采集重连 5 次失败：${safeError(lastError)}`), { code: 'CAPTURE_RECONNECT_FAILED' }));
  }

  async startCapture(meeting) {
    const exe = await ensureNativeHelper(this.dataRoot, { logger: this.logger });
    const capture = await startLoopback({
      exe,
      deviceId: meeting.deviceId || undefined,
      signal: this.abort.signal,
      onHeader: (header) => {
        meeting.captureOffsetMs = meeting.startedAt ? Math.max(0, Date.now() - meeting.startedAt) : 0;
        const converter = new PcmTo16k(header);
        const vad = new VadSegmenter({
          sensitivity: meeting.sensitivity,
          minThreshold: 0.0045,
          minSpeechMs: 380,
          minSilenceMs: 620,
          maxSegmentMs: 20000,
          preRollMs: 300,
          tailMs: 180
        });
        meeting.converter = converter;
        meeting.vad = vad;
        meeting.capture = {
          deviceName: header.deviceName || '系统默认播放设备',
          deviceId: header.deviceId || '',
          sampleRate: header.sampleRate,
          channels: header.channels,
          format: header.format
        };
        this.emit('capture', meeting.capture);
      },
      onPcm: (buffer) => {
        if (!meeting.converter || !meeting.vad) return;
        try {
          const samples = meeting.converter.push(buffer);
          if (samples.length === 0) return;
          // Keep the render-side envelope as the echo reference for the mic.
          if (meeting.echoGate && meeting.micEnabled) meeting.echoGate.pushReference(samples, Date.now());
          const segments = meeting.vad.push(samples);
          for (const segment of segments) this.enqueueSegment(meeting, segment);
        } catch (error) {
          this.emit('warning', { message: `音频处理失败：${safeError(error)}` });
        }
      },
      onClose: (reason) => {
        if (meeting.stopping || meeting.status === 'ended' || meeting.status === 'error') return;
        const detail = reason === 'socket-closed'
          ? '系统音频采集连接已断开（播放设备可能被切换或会议软件释放了音频）'
          : `系统音频采集已停止（${reason}）`;
        this.captureDisconnected(meeting, Object.assign(new Error(detail), { code: 'CAPTURE_CLOSED' }));
      },
      onError: (error) => {
        if (meeting.stopping) return;
        this.captureDisconnected(meeting, error);
      }
    });
    if (meeting.stopping || ['ended', 'error'].includes(meeting.status) || this.active !== meeting) {
      capture.stop();
      return;
    }
    meeting.captureHandle = capture;
    meeting.status = 'capturing';
    this.emit('status', { status: 'capturing', capture: meeting.capture });
  }

  async startMicCapture(meeting) {
    const exe = await ensureNativeHelper(this.dataRoot, { logger: this.logger });
    const capture = await startLoopback({
      exe,
      source: 'mic',
      deviceId: meeting.micDeviceId || undefined,
      signal: this.abort.signal,
      onHeader: (header) => {
        meeting.micWallBase = null;
        meeting.micSamples = 0;
        meeting.micOffsetMs = meeting.startedAt ? Math.max(0, Date.now() - meeting.startedAt) : 0;
        meeting.micConverter = new PcmTo16k(header);
        meeting.micVad = new VadSegmenter({
          sensitivity: meeting.sensitivity,
          minThreshold: 0.004,
          minSpeechMs: 320,
          minSilenceMs: 560,
          maxSegmentMs: 20000,
          preRollMs: 250,
          tailMs: 160
        });
        meeting.capture = {
          ...(meeting.capture ?? {}),
          mic: {
            deviceName: header.deviceName || '系统默认麦克风',
            deviceId: header.deviceId || '',
            sampleRate: header.sampleRate,
            channels: header.channels,
            format: header.format
          }
        };
        this.emit('capture', meeting.capture);
      },
      onPcm: (buffer) => {
        if (!meeting.micEnabled || !meeting.micConverter || !meeting.micVad) return;
        try {
          const samples = meeting.micConverter.push(buffer);
          if (samples.length === 0) return;
          meeting.micSamples += samples.length;
          const arrivedAt = Date.now();
          if (!Number.isFinite(meeting.micWallBase)) {
            meeting.micWallBase = arrivedAt - (meeting.micSamples / TARGET_RATE) * 1000;
          }
          for (const segment of meeting.micVad.push(samples)) {
            // Is this utterance only the speakers leaking into the microphone?
            const decision = meeting.echoGate && meeting.micWallBase !== null
              ? meeting.echoGate.decide(
                segment.samples,
                meeting.micWallBase + segment.startMs,
                meeting.micWallBase + segment.endMs
              )
              : null;
            if (decision) this.noteEchoDecision(meeting, decision);
            if (decision && decision.action === 'drop') continue;
            this.enqueueSegment(meeting, segment, 'mic');
          }
        } catch (error) {
          this.emit('warning', { message: `麦克风音频处理失败：${safeError(error)}` });
        }
      },
      onClose: (reason) => {
        if (meeting.stopping) return;
        meeting.micHandle = null;
        meeting.micEnabled = false;
        this.emit('warning', { message: `麦克风采集已停止（${reason}）` });
      },
      onError: (error) => {
        meeting.micHandle = null;
        meeting.micEnabled = false;
        meeting.micConverter = null;
        meeting.micVad = null;
        this.emit('warning', { message: `麦克风采集失败：${safeError(error)}` });
      }
    });
    if (meeting.stopping || !meeting.micEnabled || ['ended', 'error'].includes(meeting.status) || this.active !== meeting) {
      capture.stop();
      return;
    }
    meeting.micHandle = capture;
  }

  enqueueSegment(meeting, segment, source = 'loopback', options = {}) {
    if (meeting.stopping && !options.final) return;
    {
      const offset = (source === 'mic' ? meeting.micOffsetMs : meeting.captureOffsetMs) || 0;
      segment = { ...segment, startMs: segment.startMs + offset, endMs: segment.endMs + offset };
    }
    if (segment.samples.length < 1600) return; // < 100 ms is noise
    if (meeting.asrPending >= MAX_ASR_QUEUE && !options.final) {
      this.emit('warning', { message: '识别队列已满，丢弃了一段音频（模型或 CPU 处理不过来）' });
      return;
    }
    meeting.asrPending += 1;
    meeting.asrQueue = meeting.asrQueue.then(async () => {
      try {
        await this.transcribeSegment(meeting, segment, source);
      } catch (error) {
        meeting.asrFailures += 1;
        this.emit('warning', { message: `语音识别失败：${safeError(error)}` });
        if (meeting.asrFailures >= 6 && meeting.status === 'listening') {
          this.failMeeting(meeting, Object.assign(new Error('连续多次语音识别失败，已停止听会'), { code: 'ASR_FAILED' }));
        }
      } finally {
        meeting.asrPending -= 1;
      }
    });
  }

  findOrCreateTurn(meeting, line) {
    const last = meeting.turns[meeting.turns.length - 1];
    const canJoin = last && !last.closed
      && last.speakerId
      && line.speakerId
      && (last.voiceprintId ?? last.speakerId) === (line.voiceprintId ?? line.speakerId)
      && !line.speakerInference?.handoff
      && last.lines[0]?.speakerInference?.slot === line.speakerInference?.slot
      && last.speakerName === line.speakerName && (last.speakerOrg || '') === (line.speakerOrg || '')
      && Number(line.startMs) - Number(last.endMs) <= TURN_GAP_MS
      && Number(line.startMs) - Number(last.startMs) < TURN_SPLIT_MS;
    if (canJoin) {
      last.lines.push(line);
      last.endMs = line.endMs;
      last.updatedAt = Date.now();
      line.turnId = last.id;
      return last;
    }
    const turn = {
      id: `t${meeting.turnSeq += 1}`,
      speakerId: line.speakerId ?? null,
      voiceprintId: voiceprintIdOf(line),
      speakerName: line.speakerName ?? null,
      speakerOrg: line.speakerOrg ?? null,
      speakerSuggested: line.speakerSuggested === true,
      startMs: line.startMs,
      endMs: line.endMs,
      lines: [line],
      text: '',
      translation: '',
      refinedText: '',
      refinedThroughLineId: null,
      refinedAt: 0,
      correctionStatus: 'pending',
      updatedAt: Date.now()
    };
    line.turnId = turn.id;
    meeting.turns.push(turn);
    return turn;
  }

  recomposeTurn(meeting, turn) {
    const lines = Array.isArray(turn.lines) ? turn.lines : [];
    if (lines.length === 0) {
      turn.text = '';
      return;
    }
    let text;
    if (turn.refinedText && turn.refinedThroughLineId) {
      const index = lines.findIndex((line) => line.id === turn.refinedThroughLineId);
      if (index < 0) {
        // The line the refined text was anchored to is gone (deleted or
        // rebuilt): the cached text no longer describes this turn.
        turn.refinedText = '';
        turn.refinedThroughLineId = null;
      } else {
        text = [turn.refinedText, ...lines.slice(index + 1).map((line) => line.text || line.raw)]
          .filter(Boolean).join(' ');
      }
    }
    if (text === undefined) {
      text = lines.map((line) => line.text || line.raw).filter(Boolean).join(' ');
    }
    turn.text = text;
    if (meeting.targetLang !== 'off') {
      turn.translation = lines.map((line) => line.translation || '').filter(Boolean).join(' ');
    } else {
      turn.translation = '';
    }
    const pending = lines.some((line) => line.correctionStatus === 'pending' || line.correctionStatus === 'correcting');
    const failed = lines.some((line) => line.correctionStatus === 'error');
    turn.correctionStatus = turn.refinedText ? 'refined' : pending ? 'pending' : failed ? 'partial' : 'done';
    if (lines[0]?.speakerSuggested === true && turn.speakerSuggested !== true) turn.speakerSuggested = true;
    turn.updatedAt = Date.now();
  }

  refreshTurnForLine(meeting, line) {
    const turn = meeting.turns.find((item) => item.id === line.turnId
      || item.lines.some((candidate) => candidate.id === line.id));
    if (!turn) return;
    this.recomposeTurn(meeting, turn);
    this.emit('turn', publicTurn(turn));
    this.scheduleTurnsPersist(meeting);
  }

  splitLongTurns(meeting) {
    let changed = false;
    const rebuilt = [];
    for (const original of meeting.turns) {
      if (original.closed) { rebuilt.push(original); continue; }
      let turn = original;
      const pending = [...original.lines];
      let lines = [];
      while (pending.length > 0) {
        const line = pending.shift();
        // Wait for punctuation from calibration. A pending earlier line must
        // not be overtaken by a faster later calibration batch.
        const ready = !['pending', 'correcting'].includes(line.correctionStatus);
        const cut = ready ? sentenceCut(line, turn.startMs) : null;
        if (!cut) {
          lines.push(line);
          if (!ready) { lines.push(...pending); pending.length = 0; }
          continue;
        }
        const parts = splitCorrectedLine(line, cut, `l${meeting.lineSeq + 1}`);
        if (parts.length > 1) {
          meeting.lineSeq += 1;
          // Keep the existing object for in-flight correction references.
          Object.assign(line, parts[0]);
          const index = meeting.transcript.indexOf(line);
          meeting.transcript.splice(index + 1, 0, parts[1]);
          pending.unshift(parts[1]);
        }
        lines.push(line);
        turn.lines = lines;
        turn.endMs = line.endMs;
        turn.closed = true;
        turn.refinedText = '';
        turn.refinedThroughLineId = null;
        for (const item of lines) item.turnId = turn.id;
        this.recomposeTurn(meeting, turn);
        rebuilt.push(turn);
        changed = true;
        lines = [];
        if (pending.length > 0) {
          turn = { ...original, id: `t${meeting.turnSeq += 1}`,
            startMs: pending[0].startMs, closed: false, refinedText: '',
            refinedThroughLineId: null, refinedAt: 0, lines: [] };
        } else turn = null;
      }
      if (turn) {
        turn.lines = lines;
        turn.endMs = lines.at(-1)?.endMs ?? turn.endMs;
        for (const item of lines) item.turnId = turn.id;
        this.recomposeTurn(meeting, turn);
        rebuilt.push(turn);
      }
    }
    if (changed) {
      meeting.turns = rebuilt;
      this.scheduleTranscriptPersist(meeting);
      this.scheduleTurnsPersist(meeting);
      this.emit('state', this.snapshot());
    }
  }

  /** Keep the echo counters/last decision for diagnostics and the panel state. */
  noteEchoDecision(meeting, decision) {
    const state = meeting.echoState ?? (meeting.echoState = {
      segments: 0, echo: 0, dropped: 0, last: null
    });
    state.segments += 1;
    if (decision.echo) state.echo += 1;
    if (decision.action === 'drop') state.dropped += 1;
    state.last = {
      action: decision.action,
      reason: decision.reason,
      r: decision.r,
      lagMs: decision.lagMs,
      deltaDb: decision.deltaDb,
      at: Date.now()
    };
    if (decision.action === 'drop') this.emit('echo', state.last);
  }

  /** Text-level backstop: a mic line repeating a recent loopback line is echo. */
  isRecentLoopbackDuplicate(meeting, text) {
    const clean = String(text ?? '').replace(/\s+/g, '');
    if (clean.length < 6) return false;
    const cutoff = Date.now() - 25000;
    for (let index = meeting.transcript.length - 1; index >= 0; index -= 1) {
      const line = meeting.transcript[index];
      if ((Number(line.at) || 0) < cutoff) break;
      if (line.source !== 'loopback') continue;
      const other = String(line.text || line.raw || '').replace(/\s+/g, '');
      if (other.length < 6) continue;
      if (textSimilarity(clean, other) >= 0.86) return true;
    }
    return false;
  }

  noteEchoText(meeting, text) {
    const state = meeting.echoState ?? (meeting.echoState = {
      segments: 0, echo: 0, dropped: 0, last: null
    });
    state.dropped += 1;
    state.last = {
      action: 'drop',
      reason: 'duplicate-text',
      text: String(text).slice(0, 80),
      at: Date.now()
    };
    this.emit('echo', state.last);
  }

  async transcribeSegment(meeting, segment, source = 'loopback') {
    this.emit('recognizing', { startMs: segment.startMs, endMs: segment.endMs });
    const speaker = source === 'mic'
      ? { id: 'self', name: '自己', org: '', agendaSuggested: false }
      : this.identifySpeaker(meeting, segment);
    const wav = encodeWav16(segment.samples);
    const result = await this.asr.transcribe(wav, meeting.asrLang, this.abort.signal);
    const text = String(result.text ?? '').replace(/\s+/g, ' ').trim();
    this.emit('recognized', { startMs: segment.startMs, endMs: segment.endMs });
    if (text.length === 0) return;
    meeting.asrFailures = 0;
    // The acoustic gate drops most speaker bleed before ASR; this textual
    // backstop catches the rest (different ASR wording of the same sentence).
    if (source === 'mic' && this.isRecentLoopbackDuplicate(meeting, text)) {
      this.noteEchoText(meeting, text);
      return;
    }
    const currentSpeaker = speaker?.id ? this.findSpeakerIdentity(meeting, speaker.id) : null;
    const suggestion = source === 'loopback' ? this.agendaSpeakerSuggestion(meeting, speaker) : null;
    const person = suggestion?.person;
    const line = {
      id: `l${meeting.lineSeq += 1}`,
      at: Date.now(),
      startMs: segment.startMs,
      endMs: segment.endMs,
      raw: text,
      text,
      translation: '',
      speakerId: speaker?.id ?? null,
      voiceprintId: speaker?.id ?? null,
      speakerName: person?.name ?? currentSpeaker?.name ?? speaker?.name ?? null,
      speakerOrg: person?.org ?? currentSpeaker?.org ?? speaker?.org ?? null,
      speakerSuggested: Boolean(person),
      speakerManual: currentSpeaker?.source === 'manual' && !suggestion?.awaitingHandoff && !person,
      speakerInference: suggestion ? { slot: suggestion.slot, handoff: Boolean(suggestion.handoff), awaitingHandoff: Boolean(suggestion.awaitingHandoff),
        similarity: Number.isFinite(speaker?.score) ? speaker.score : null,
        threshold: meeting.speakerThreshold, newCluster: speaker?.created === true } : null,
      source,
      correctionStatus: 'pending',
      translationStatus: meeting.targetLang === 'off' ? 'off' : 'pending',
      correctionError: null,
      turnId: null
    };
    meeting.transcript.push(line);
    const turn = this.findOrCreateTurn(meeting, line);
    this.recomposeTurn(meeting, turn);
    meeting.newSinceSummary += 1;
    meeting.newSinceRefine += 1;
    this.emit('turn', publicTurn(turn));
    this.emit('line', publicLine(line));
    this.scheduleTranscriptPersist(meeting);
    this.scheduleTurnsPersist(meeting);
    this.queueCorrection(meeting, line);
  }

  failMeeting(meeting, error) {
    if (meeting.stopping || meeting.status === 'ended' || meeting.status === 'error') return;
    meeting.status = 'error';
    meeting.error = safeError(error);
    meeting.endedAt = Date.now();
    this.stopSummaryTimer();
    this.stopRefineTimer();
    this.stopCueTimer();
    this.stopMicMonitor(meeting);
    try {
      meeting.captureHandle?.stop?.();
    } catch {
      // already gone
    }
    meeting.captureHandle = null;
    try {
      meeting.micHandle?.stop?.();
    } catch {
      // already gone
    }
    meeting.micHandle = null;
    meeting.micConverter = null;
    meeting.micVad = null;
    meeting.micEnabled = false;
    this.emit('error', { message: meeting.error, code: error?.code ?? 'MEETING_ERROR' });
    if (this.active === meeting) this.resetMeetingSetup();
    this.emit('status', { status: 'error', error: meeting.error });
    this.emit('state', this.snapshot());
    void this.persistMeta(meeting);
    void this.persistTranscript(meeting);
  }

  resetMeetingSetup() {
    this.lastSettings = { ...this.lastSettings, ...EMPTY_MEETING_CONTEXT };
    this.pendingAgenda = { text: '', entries: [], warnings: [], updatedAt: 0, source: 'text' };
    this.pendingDocument = null;
    this.pendingCues = [];
    this.pendingCueState = { status: 'idle', key: null, updatedAt: 0, error: null };
  }

  async stop() {
    const meeting = this.active;
    if (meeting === null || meeting.readOnly || meeting.status === 'ended') {
      return this.snapshot();
    }
    if (meeting.stopping) return this.snapshot();
    meeting.stopping = true;
    meeting.status = 'stopping';
    this.emit('status', { status: 'stopping', message: '正在收尾：处理剩余语音并生成最终纪要' });
    this.stopSummaryTimer();
    this.stopRefineTimer();
    this.stopCueTimer();
    this.stopMicMonitor(meeting);
    try {
      meeting.captureHandle?.stop?.();
      meeting.captureHandle = null;
      meeting.micHandle?.stop?.();
      meeting.micHandle = null;
      const tail = meeting.vad?.flush?.() ?? [];
      for (const segment of tail) this.enqueueSegment(meeting, segment, 'loopback', { final: true });
      const micTail = meeting.micVad?.flush?.() ?? [];
      for (const segment of micTail) this.enqueueSegment(meeting, segment, 'mic', { final: true });
      meeting.converter = null;
      meeting.vad = null;
      meeting.micConverter = null;
      meeting.micVad = null;
      await Promise.race([meeting.asrQueue, sleep(30000)]);
      await this.waitForCorrections(meeting, 30000);
      await Promise.race([this.refineConversation(meeting, { final: true }), sleep(45000)]);
      await Promise.race([this.runSummary(meeting, { final: true }), sleep(45000)]);
    } catch (error) {
      this.emit('warning', { message: `收尾时出现问题：${safeError(error)}` });
    }
    meeting.status = 'ended';
    meeting.endedAt = Date.now();
    meeting.stopping = false;
    this.resetMeetingSetup();
    await this.persistMeta(meeting);
    await this.persistTranscript(meeting);
    await this.persistTurns(meeting);
    await this.persistAnswers(meeting);
    this.emit('status', { status: 'ended', endedAt: meeting.endedAt });
    this.emit('state', this.snapshot());
    return this.snapshot();
  }

  async load(id) {
    if (this.active !== null && !this.active.readOnly && !['ended', 'error'].includes(this.active.status)) {
      throw Object.assign(new Error('请先结束当前会议，再查看历史会议'), { code: 'MEETING_ACTIVE' });
    }
    if (typeof id !== 'string' || !/^[0-9]{8}-[0-9]{6}-[a-z0-9]{4}$/.test(id)) {
      throw Object.assign(new Error('无效的会议编号'), { code: 'INVALID_ID' });
    }
    const dir = path.join(this.dataRoot, id);
    let meta;
    try {
      meta = JSON.parse(await fsp.readFile(path.join(dir, 'meta.json'), 'utf8'));
    } catch {
      throw Object.assign(new Error('找不到这场会议的记录'), { code: 'NOT_FOUND' });
    }
    const readArray = async (name) => {
      try {
        const parsed = JSON.parse(await fsp.readFile(path.join(dir, name), 'utf8'));
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };
    const transcript = await readArray('transcript.json');
    const storedTurns = await readArray('turns.json');
    const answers = await readArray('answers.json');
    const [tokenUsage, modelDiagnostics] = await readArray('token-usage.json');
    let summary = '';
    try {
      summary = await fsp.readFile(path.join(dir, 'summary.md'), 'utf8');
    } catch {
      summary = '';
    }
    let scriptMarkdown = '';
    try {
      scriptMarkdown = await fsp.readFile(path.join(dir, 'scripts.md'), 'utf8');
    } catch {
      scriptMarkdown = '';
    }
    const normalizedLines = transcript.map((line) => ({
      ...line,
      correctionStatus: line.correctionStatus === 'correcting' ? 'pending' : (line.correctionStatus ?? 'done'),
      translationStatus: line.translationStatus ?? (line.translation ? 'done' : 'off')
    }));
    const loadedTurns = storedTurns.length > 0
      ? storedTurns.map((turn) => ({
        ...turn,
        lines: (Array.isArray(turn.segments) ? turn.segments : []).map((segment) => ({
          ...segment,
          turnId: turn.id,
          correctionStatus: segment.correctionStatus === 'correcting' ? 'pending' : (segment.correctionStatus ?? 'done')
        })),
        refinedText: typeof turn.refinedText === 'string' ? turn.refinedText : '',
        refinedThroughLineId: turn.refinedThroughLineId ?? null,
        refinedAt: Number(turn.refinedAt) || 0,
        updatedAt: Number(turn.updatedAt) || 0
      }))
      : buildTurnsFromLines(normalizedLines);
    const omittedIds = new Set(normalizedLines.filter((line) => line.omitted).map((line) => line.id));
    for (const turn of loadedTurns) {
      const count = turn.lines.length;
      turn.lines = turn.lines.filter((line) => !line.omitted && !omittedIds.has(line.id));
      if (turn.lines.length !== count) {
        turn.refinedText = ''; turn.refinedThroughLineId = null; turn.refinedSourceKey = null;
        turn.text = turn.lines.map((line) => line.text || line.raw).filter(Boolean).join(' ');
        turn.translation = turn.lines.map((line) => line.translation || '').filter(Boolean).join(' ');
      }
    }
    const turns = loadedTurns.filter((turn) => turn.lines.length > 0);
    const allLines = turns.flatMap((turn) => turn.lines);
    const turnLinesById = new Map(allLines.map((line) => [line.id, line]));
    const loadedLines = normalizedLines.length ? normalizedLines.map((line) => line.omitted ? line : (turnLinesById.get(line.id) ?? line)) : allLines;
    const meeting = {
      id,
      dir,
      ...normalizeSettings(meta, meta),
      status: 'ended',
      error: null,
      createdAt: Number(meta.createdAt) || Date.now(),
      startedAt: Number(meta.startedAt) || 0,
      endedAt: Number(meta.endedAt) || 0,
      readOnly: true,
      capture: meta.capture ?? null,
      asrState: { phase: 'idle' },
      speakerState: { phase: 'idle' },
      speakerError: null,
      speakersList: [...(Array.isArray(meta.speakers) ? meta.speakers.filter((speaker) => speaker.id !== STAFF_SPEAKER.id) : []), { ...STAFF_SPEAKER }],
      clusterer: null,
      agenda: meta.agenda && Array.isArray(meta.agenda.entries)
        ? meta.agenda
        : { text: '', entries: [], warnings: [], updatedAt: 0, source: 'text' },
      transcript: loadedLines,
      turns,
      turnSeq: turns.length,
      newSinceRefine: 0,
      tokenUsage: tokenUsage ?? null,
      modelDiagnostics: Array.isArray(modelDiagnostics) ? modelDiagnostics : [],
      refineState: { status: 'done', updatedAt: 0, error: null },
      refineBusy: false,
      refineTimer: null,
      turnsTimer: null,
      answers: answers.map((answer) => ({ ...answer, status: ['thinking', 'searching'].includes(answer.status) ? 'error' : answer.status })),
      summary: { markdown: summary, updatedAt: Number(meta.summaryUpdatedAt) || 0, status: summary ? 'done' : 'idle', error: null, version: 0 },
      scripts: normalizeStoredScript(
        meta.scripts && typeof meta.scripts === 'object' && typeof meta.scripts.markdown === 'string' && meta.scripts.markdown.length > 0
          ? meta.scripts
          : (scriptMarkdown.trim().length > 0 ? { ...meta.scripts, status: 'done', markdown: scriptMarkdown.trim() } : meta.scripts)
      ),
      lineSeq: Math.max(0, ...loadedLines.map((line) => Number(/^l(\d+)$/.exec(line.id)?.[1]) || 0)),
      answerSeq: Math.max(0, ...answers.map((answer) => Number(/^a(\d+)$/.exec(answer.id)?.[1]) || 0)),
      newSinceSummary: 0,
      lastSummaryAttempt: 0,
      summaryBusy: false,
      correctionPending: [],
      correctionBusy: false,
      correctionTimer: null,
      asrQueue: Promise.resolve(),
      asrPending: 0,
      asrFailures: 0,
      stopping: false
    };
    this.active = meeting;
    this.scriptToken += 1;
    this.script = meeting.scripts;

    this.emit('state', this.snapshot());
    return this.snapshot();
  }

  async updateSettings(input = {}) {
    const meeting = this.active;
    const live = meeting && !meeting.readOnly && !['ended', 'error'].includes(meeting.status);
    const settings = normalizeSettings(input, live ? meeting : this.lastSettings);
    this.lastSettings = settings;
    const micChanged = live && meeting.micEnabled !== settings.micEnabled;
    if (micChanged || (live && meeting.micMode !== settings.micMode)) {
      // Starting/stopping the microphone has side effects (capture handles,
      // the echo gate's reference stream); the settings checkbox must go
      // through the same path as the switch next to 开始听会.
      await this.setMicMode(settings.micMode);
    }
    if (live) {
      Object.assign(meeting, settings);
      meeting.micAutoSuppressed = settings.micMode === 'off';
      if (settings.autoMic && !meeting.micMonitorTimer && meeting.status === 'listening') this.startMicMonitor(meeting);
      if (!settings.autoMic) this.stopMicMonitor(meeting);
      if (meeting.transcript.length > 0 && meeting.summary.markdown.length > 0) {
        meeting.summary.status = 'stale';
      }
      await this.persistMeta(meeting);
    }
    this.emit('settings', this.lastSettings);
    this.emit('state', this.snapshot());
    return this.snapshot();
  }

  /**
   * Replace the meeting agenda from pasted text or an uploaded file.  The
   * parsed entries drive the current-item indicator, speaker-name suggestions,
   * and the reference block in every LLM prompt.
   *
   * @param {string} text agenda text
   * @param {string} [filename]
   * @param {{ requireLlm?: boolean, source?: string, force?: boolean }} [options]
   *   `requireLlm` is used for uploaded files: the entries come from the model,
   *   never from the line parser, and a model failure is reported instead of
   *   silently applying a bad parse.
   */
  async setAgenda(text, filename = '', options = {}) {
    const clean = clampText(text, 20000);
    const requireLlm = options.requireLlm === true;
    const parsed = parseAgenda(clean, filename);
    // The uploaded document (if any) was rendered to page images: the model
    // sees text *and* pages and picks what is more reliable.
    const pendingDoc = this.pendingDocument && this.pendingDocument.fileName === clampText(filename, 160)
      ? this.pendingDocument
      : null;
    const images = Array.isArray(pendingDoc?.images) ? pendingDoc.images : [];
    let structured = null;
    try {
      structured = await this.usageScope.run({ meeting: this.active, lines: [] }, () => this.ai.structureAgenda({
        text: clean,
        filename,
        userName: this.profile.userName,
        hintCount: parsed.entries.length,
        images,
        signal: this.abort.signal
      }));
    } catch (error) {
      if (requireLlm) {
        throw Object.assign(new Error(`AI 解析日程失败：${safeError(error)}`), {
          code: 'AGENDA_LLM_FAILED',
          status: 502
        });
      }
      this.logger?.warn?.(`meeting: agenda LLM parse failed, keeping local parse: ${safeError(error)}`);
    }
    const entries = Array.isArray(structured?.entries) ? structured.entries : [];
    if (pendingDoc) this.pendingDocument = null;
    if (requireLlm && entries.length === 0) {
      throw Object.assign(new Error('AI 没有从这份文件里读出日程条目；请检查文件内容，或把日程文字直接粘贴到输入框'), {
        code: 'AGENDA_LLM_EMPTY',
        status: 422
      });
    }
    if (entries.length > 0) {
      const agenda = {
        ...parsed,
        entries,
        warnings: [],
        parsedBy: 'llm',
        text: clean,
        source: options.source === 'image' ? 'image' : parsed.source,
        fileName: clampText(filename, 160),
        updatedAt: Date.now()
      };
      await this.commitAgenda(agenda);
      this.applyAgendaMeta(structured);
      return this.snapshot();
    }
    const agenda = {
      ...parsed,
      text: clean,
      fileName: clampText(filename, 160),
      warnings: parsed.warnings.concat('AI 解析不可用，已使用本地逐行解析'),
      updatedAt: Date.now()
    };
    await this.commitAgenda(agenda);
    return this.snapshot();
  }

  /** Store the agenda on the running meeting, or as the pending draft. */
  async commitAgenda(agenda) {
    // A manual "this is the current session" choice survives an agenda edit as
    // long as the pinned index still exists: the user's pick beats the clock.
    const previous = this.active !== null ? this.active.agenda : this.pendingAgenda;
    if (agenda.pinnedIndex === undefined && previous && Number.isInteger(previous.pinnedIndex)) {
      if (previous.pinnedIndex < (Array.isArray(agenda.entries) ? agenda.entries.length : 0)) {
        agenda.pinnedIndex = previous.pinnedIndex;
      }
    }
    if (this.active && !this.active.readOnly && !['ended', 'error'].includes(this.active.status)) {
      this.active.agenda = agenda;
      this.emit('agenda', { ...this.publicAgenda(agenda), now: this.agendaNow(agenda) });
      await this.persistMeta(this.active);
    } else {
      this.pendingAgenda = agenda;
      // Cue cards belong to the agenda they were written for; a new agenda
      // makes them stale (the opening/thanks card is regenerated right after).
      this.pendingCues = [];
    this.pendingDocument = null;
      this.pendingCueState = { status: 'idle', key: null, updatedAt: 0, error: null };
      this.emit('agenda', { ...this.publicAgenda(agenda), now: this.agendaNow(agenda) });
    }
    this.emit('state', this.snapshot());
    this.maybeAutoScripts();
    return this.snapshot();
  }

  /**
   * Adopt the model's reading of the agenda: meeting topic, title and domain
   * come from the agenda itself, and the domain becomes the durable default.
   */
  applyAgendaMeta(meta) {
    if (!meta || typeof meta !== 'object') return;
    const patch = {};
    if (typeof meta.title === 'string' && meta.title.length > 0) patch.topic = meta.title;
    if (typeof meta.domain === 'string' && Object.hasOwn(DOMAINS, meta.domain)) patch.domain = meta.domain;
    if (typeof meta.customDomain === 'string' && meta.customDomain.length > 0) patch.customDomain = meta.customDomain;
    if (isRole(meta.role)) patch.role = meta.role;
    for (const key of ORGANIZATION_FIELDS) if (typeof meta[key] === 'string' && meta[key].trim()) patch[key] = clampText(meta[key].trim(), 300);
    if (Object.keys(patch).length === 0) return;
    this.lastSettings = normalizeSettings(patch, this.lastSettings);
    if (this.active && !this.active.readOnly && !['ended', 'error'].includes(this.active.status)) {
      Object.assign(this.active, patch);
      void this.persistMeta(this.active).catch(() => {});
    }
    this.emit('state', this.snapshot());
    // The host — or whoever opens the agenda — should have their words before
    // the meeting starts, not two minutes before their first slot.
    void this.maybeGenerateOpeningCue().catch(() => {});
  }

  /**
   * Save the structured agenda exactly as the panel shows it (the editable
   * table).  Times are "HH:MM" strings, entries are normalized on the Host.
   */
  async setAgendaEntries(input = {}) {
    const list = Array.isArray(input.entries) ? input.entries : [];
    const entries = entriesFromLlm(list);
    if (entries.length === 0) {
      throw Object.assign(new Error('日程至少要有一条有效条目'), { code: 'AGENDA_EMPTY', status: 400 });
    }
    const current = this.agendaInUse();
    const agenda = {
      entries,
      warnings: [],
      source: input.source || 'manual',
      parsedBy: input.parsedBy || 'manual',
      text: typeof input.text === 'string' ? clampText(input.text, 20000) : (current?.text ?? ''),
      fileName: current?.fileName ?? '',
      updatedAt: Date.now()
    };
    await this.commitAgenda(agenda);
    this.applyAgendaMeta({
      title: typeof input.topic === 'string' ? input.topic : '',
      domain: typeof input.domain === 'string' ? input.domain : '',
      customDomain: typeof input.customDomain === 'string' ? input.customDomain : '',
      ...organizationsOf(input),
      role: typeof input.role === 'string' ? input.role : ''
    });
    return this.snapshot();
  }

  /** Durable "YYYYMMDD" stamp for today. */
  todayStamp() {
    const date = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  }

  /** Meeting directories created today (the initialization flow keys off this). */
  todayMeetings() {
    const now = Date.now();
    if (this._todayCache && now - this._todayCache.at < 5000) return this._todayCache.list;
    let list = [];
    try {
      const prefix = `${this.todayStamp()}-`;
      list = fs.readdirSync(this.dataRoot, { withFileTypes: true })
        .filter((item) => item.isDirectory() && item.name.startsWith(prefix))
        .map((item) => item.name);
    } catch {
      list = [];
    }
    this._todayCache = { at: now, list };
    return list;
  }

  hasTodayMeeting() {
    return this.todayMeetings().length > 0;
  }

  /**
   * The host — or whoever owns the first slot — gets their words as soon as the
   * agenda is confirmed, before the meeting even starts.
   */
  async maybeGenerateOpeningCue() {
    if (this.disposed || (this.active && ['ended', 'error'].includes(this.active.status))) return;
    const entries = this.agendaInUse()?.entries ?? [];
    if (entries.length === 0) return;
    const isHost = this.isHost();
    const first = entries[0];
    const mine = isHost || (this.profile.userName.length > 0 && nameMatches(first?.speaker, this.profile.userName));
    if (!mine) return;
    const key = isHost ? 'open' : 'own:0';
    if (this.active) {
      if (this.active.cues.some((cue) => cue.key === key)) return;
      await this.generateCue(this.active, 0, isHost ? 'opening' : this.roleInUse() === 'panelist' ? 'discussion' : 'thanks', { key, auto: false });
      return;
    }
    if (this.pendingCues.some((cue) => cue.key === key)) return;
    await this.generatePendingCue(0, isHost ? 'opening' : this.roleInUse() === 'panelist' ? 'discussion' : 'thanks', key);
  }

  /** Cue card written before any meeting exists (initialization flow). */
  async generatePendingCue(index, kind, key) {
    const entries = this.agendaInUse()?.entries ?? [];
    const entry = entries[index];
    if (!entry || this.pendingCueBusy) return;
    this.pendingCueBusy = true;
    const cue = {
      key,
      index,
      kind,
      role: this.roleInUse(),
      entryText: formatAgendaEntry(entry),
      markdown: '',
      status: 'writing',
      error: null,
      at: Date.now(),
      auto: false
    };
    this.pendingCues = this.pendingCues.filter((item) => item.key !== key).concat([cue]);
    this.pendingCueState = { status: 'writing', key, updatedAt: Date.now(), error: null };
    this.emit('cue', publicCue(cue));
    this.emit('state', this.snapshot());
    try {
      const markdown = await this.ai.writeCue({
        kind,
        role: this.roleInUse(),
        entry,
        prevEntry: index > 0 ? entries[index - 1] : null,
        nextEntry: index < entries.length - 1 ? entries[index + 1] : null,
        entries,
        userName: this.profile.userName,
        userOrg: this.profile.userOrg,
        title: this.lastSettings.title,
        topic: this.lastSettings.topic,
        domain: this.lastSettings.domain,
        customDomain: this.lastSettings.customDomain,
        organizations: organizationsOf(this.lastSettings),
        glossary: this.lastSettings.glossary,
        transcript: '',
        summary: '',
        date: localDateText(),
        nowClock: clockText(minutesOfDay(new Date())),
        signal: this.abort.signal
      });
      if (!this.pendingCues.includes(cue)) return;
      cue.markdown = markdown;
      cue.status = 'done';
      cue.at = Date.now();
      this.pendingCueState = { status: 'done', key, updatedAt: Date.now(), error: null };
    } catch (error) {
      cue.status = 'error';
      cue.error = safeError(error);
      this.pendingCueState = { status: 'error', key, updatedAt: Date.now(), error: cue.error };
      this.emit('warning', { message: `串词生成失败：${cue.error}` });
    } finally {
      this.pendingCueBusy = false;
      this.emit('cue', publicCue(cue));
      this.emit('state', this.snapshot());
    }
  }

  /** Persist the durable profile (name, org, domain). */
  async persistProfile() {
    try {
      await fsp.mkdir(this.dataRoot, { recursive: true });
      await atomicWrite(this.profileFile, `${JSON.stringify(this.profile, null, 2)}\n`);
    } catch (error) {
      this.logger?.warn?.(`meeting: could not write profile: ${safeError(error)}`);
    }
  }

  /**
   * Pin the current agenda item by index, or clear the pin with null.
   * Used when the meeting runs behind schedule or skips an item.
   */
  async setAgendaPin(index) {
    const agenda = this.agendaInUse();
    const entries = Array.isArray(agenda?.entries) ? agenda.entries : [];
    if (entries.length === 0) return this.snapshot();
    const value = index === null || index === undefined || index === '' ? null : Number(index);
    agenda.pinnedIndex = Number.isInteger(value) && value >= 0 && value < entries.length ? value : null;
    this.emit('agenda', { ...this.publicAgenda(agenda), now: this.agendaNow(agenda) });
    this.emit('state', this.snapshot());
    if (this.active !== null && !this.active.readOnly) await this.persistMeta(this.active);
    return this.snapshot();
  }

  /**
   * OCR an uploaded/pasted agenda image locally, then parse the recognized text.
   * The image is written to a temp file only for the Windows OCR call and is
   * removed immediately; only the text and filename are kept.
   */
  async setAgendaFile(fileBase64, filename = '', mime = '') {
    if (typeof fileBase64 !== 'string' || fileBase64.length < 100) {
      throw Object.assign(new Error('没有收到文件数据'), { code: 'FILE_EMPTY', status: 400 });
    }
    const payload = fileBase64.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
    let buffer;
    try {
      buffer = Buffer.from(payload, 'base64');
    } catch {
      throw Object.assign(new Error('文件 base64 无法解码'), { code: 'FILE_INVALID', status: 400 });
    }
    if (buffer.length === 0) throw Object.assign(new Error('文件为空'), { code: 'FILE_EMPTY', status: 400 });
    if (buffer.length > 20 * 1024 * 1024) {
      throw Object.assign(new Error('文件太大（上限 20 MB）'), { code: 'FILE_TOO_LARGE', status: 413 });
    }

    let extension = extensionOf(filename);
    const imageMagic = (buffer[0] === 0x89 && buffer[1] === 0x50)
      || (buffer[0] === 0xff && buffer[1] === 0xd8)
      || (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP')
      || (buffer[0] === 0x42 && buffer[1] === 0x4d)
      || (buffer[0] === 0x47 && buffer[1] === 0x49);
    if (!extension) extension = imageMagic ? 'png' : 'bin';

    let text = '';
    let kind = 'text';
    let ocr = false;
    if (imageMagic || ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'tif', 'tiff', 'gif'].includes(extension)) {
      const tempDir = path.join(this.dataRoot, '.tmp');
      await fsp.mkdir(tempDir, { recursive: true });
      const tempFile = path.join(tempDir, `agenda-${randomUUID()}.${extension}`);
      try {
        await fsp.writeFile(tempFile, buffer);
        text = await ocrImage(tempFile, this.dataRoot);
      } finally {
        await fsp.rm(tempFile, { force: true }).catch(() => {});
      }
      kind = 'image';
      ocr = true;
    } else {
      const extracted = await extractAgendaText(buffer, filename || `agenda.${extension}`, this.dataRoot);
      text = extracted.text;
      kind = extracted.kind;
      ocr = extracted.ocr === true;
    }

    if (typeof text !== 'string' || text.trim().length === 0) {
      throw Object.assign(new Error('文件里没有识别到文字，请换一个更清晰的 PDF/PPT/Word/图片，或直接把日程文字粘贴到输入框'), {
        code: 'OCR_EMPTY',
        status: 422
      });
    }
    const cleaned = ocr ? normalizeOcrText(text) : text.replace(/^\uFEFF/, '').trim();
    // Keep the pages around: when the user clicks 应用日程 the model may want
    // to *look* at the document instead of trusting the extracted text, and it
    // decides by itself whether to use the text, the images, or both.
    let images = [];
    let imagesError = null;
    try {
      const rendered = await documentPageImages(buffer, filename || `agenda.${extension}`, this.dataRoot, { maxPages: 8, dpi: 150 });
      images = rendered.images ?? [];
      imagesError = rendered.error ?? null;
    } catch (error) {
      imagesError = safeError(error);
      this.logger?.warn?.(`meeting: could not render agenda pages: ${imagesError}`);
    }
    this.pendingDocument = {
      fileName: clampText(filename, 160),
      text: cleaned,
      kind,
      images,
      at: Date.now()
    };
    // Importing a file runs the model right away: the user should not have to
    // click "AI 解析" after an upload.  A model failure still returns the
    // extracted text so the panel can offer the manual retry.
    const agendaName = filename || `agenda.${extension}`;
    try {
      const snapshot = await this.setAgenda(cleaned, agendaName, {
        requireLlm: true,
        source: kind === 'image' ? 'image' : 'file'
      });
      return {
        ok: true,
        parsed: true,
        text: cleaned,
        kind,
        ocr,
        images: images.length,
        imagesError,
        fileName: clampText(filename, 160),
        snapshot,
        agenda: snapshot.agenda
      };
    } catch (error) {
      this.recordServerError(error);
      return {
        ok: true,
        parsed: false,
        text: cleaned,
        kind,
        ocr,
        images: images.length,
        imagesError,
        fileName: clampText(filename, 160),
        error: safeError(error)
      };
    }
  }

  /** Keep the last server-side failure for the diagnostics route. */
  recordServerError(error) {
    this.lastServerError = {
      message: safeError(error),
      stack: String(error?.stack ?? '').slice(0, 2000),
      at: Date.now()
    };
  }

  /** Backwards-compatible alias for image callers. */
  async setAgendaImage(imageBase64, filename = '') {
    return this.setAgendaFile(imageBase64, filename, 'image/*');
  }

  /**
   * Upgrade the locally parsed agenda with the model's structuring pass.
   *
   * The line parser is instant and stays usable while this runs, so the panel
   * and the pending script are never blocked on the model.  When the answer
   * arrives — and no newer agenda replaced this one meanwhile — the entries are
   * swapped in place and the panel is told again, which turns a messy pasted or
   * OCR'd agenda into proper time / name / unit / topic columns.
   */
  refineAgendaWithLlm(agenda, hintCount = 0) {
    if (this.disposed || !agenda || typeof agenda.text !== 'string') return;
    if (agenda.text.trim().length < 8) return;
    if (agenda.parsedBy === 'llm' || agenda.parsedBy === 'manual') return;
    void (async () => {
      try {
        const structured = await this.usageScope.run({ meeting: this.active, lines: [] }, () => this.ai.structureAgenda({
          text: agenda.text,
          userName: this.profile.userName,
          hintCount,
          signal: this.abort.signal
        }));
        const entries = Array.isArray(structured?.entries) ? structured.entries : [];
        if (this.disposed || entries.length === 0) return;
        // A newer pasted/uploaded agenda wins over this late answer.
        if (this.agendaInUse() !== agenda) return;
        agenda.entries = entries;
        agenda.warnings = [];
        agenda.parsedBy = 'llm';
        agenda.updatedAt = Date.now();
        this.emit('agenda', { ...this.publicAgenda(agenda), now: this.agendaNow(agenda) });
        this.emit('state', this.snapshot());
        if (this.active !== null && !this.active.readOnly) await this.persistMeta(this.active);
        this.applyAgendaMeta(structured);
        // Speaker names in the agenda decide which slots are the user's own.
        this.maybeAutoScripts();
      } catch (error) {
        this.logger?.warn?.(`meeting: LLM agenda parse failed: ${safeError(error)}`);
      }
    })();
  }

  /** One speaker identity (voiceprint cluster or roster person), or undefined. */
  findSpeakerIdentity(meeting, id) {
    if (!id) return undefined;
    return meeting.speakersList?.find((item) => item.id === id)
      ?? meeting.clusterer?.find?.(id)
      ?? undefined;
  }

  /** Relabel every transcript line and turn of one speaker identity. */
  applySpeakerToRecords(meeting, id, name, org, fromTurn) {
    const turns = fromTurn ? meeting.turns.slice(meeting.turns.indexOf(fromTurn)) : meeting.turns;
    const lineIds = fromTurn ? new Set(turns.flatMap((turn) => turn.lines.map((line) => line.id))) : null;
    for (const line of meeting.transcript) {
      if (lineIds && !lineIds.has(line.id) && (line.turnId || line.startMs < fromTurn.startMs)) continue;
      if ((line.voiceprintId ?? line.speakerId) !== id) continue;
      line.speakerName = name;
      line.speakerOrg = org;
      line.speakerSuggested = false;
      line.speakerManual = true;
    }
    for (const turn of turns) {
      if ((turn.voiceprintId ?? turn.speakerId) !== id) continue;
      turn.speakerName = name;
      turn.speakerOrg = org;
      turn.speakerSuggested = false;
      for (const line of turn.lines) {
        line.speakerName = name;
        line.speakerOrg = org;
        line.speakerSuggested = false;
        line.speakerManual = true;
      }
      turn.updatedAt = Date.now();
      this.emit('turn', publicTurn(turn));
    }
  }

  /** Display labels belong to one immutable voice identity; names never merge centroids. */
  renameIdentity(meeting, id, name, org, fromTurn) {
    const clean = clampString(name, 40, '');
    if (clean.length === 0) return undefined;
    const cleanOrg = clampString(org, 60, '');
    const identity = this.findSpeakerIdentity(meeting, id);
    if (!identity) return undefined;
    try {
      meeting.clusterer?.rename?.(id, clean, cleanOrg);
    } catch {
      // roster-only identities have no centroid
    }
    const list = meeting.clusterer?.list?.() ?? [];
    const base = list.length > 0
      ? list.concat((meeting.speakersList ?? []).filter((item) => !String(item.id).startsWith('sp')))
      : (meeting.speakersList ?? []);
    meeting.speakersList = base.map((item) => (
      item.id === id ? { ...item, name: clean, org: cleanOrg, source: 'manual' } : item
    ));
    this.applySpeakerToRecords(meeting, id, clean, cleanOrg, fromTurn);
    this.emit('speaker', { phase: meeting.speakerState?.phase ?? 'ready', speakers: meeting.speakersList, renamed: id });
    return { id, name: clean, org: cleanOrg };
  }

  /**
   * Give a detected voice cluster a human-readable name (for example 张医生),
   * or rename a roster person.  This is a local label, not voiceprint
   * authentication.
   */
  async renameSpeaker(id, name, org) {
    const meeting = this.active;
    if (meeting === null) throw Object.assign(new Error('还没有会议'), { code: 'NO_MEETING' });
    const clean = clampString(name, 40, '');
    if (clean.length === 0) throw Object.assign(new Error('发言人名称不能为空'), { code: 'INVALID_NAME' });
    const updated = this.renameIdentity(meeting, id, clean, org);
    if (!updated) throw Object.assign(new Error('没有找到这个发言人编号'), { code: 'SPEAKER_NOT_FOUND', status: 404 });
    this.rememberSpeakerPerson(meeting, updated.name, updated.org);
    if (meeting.summary.markdown) meeting.summary.status = 'stale';
    this.emit('state', this.snapshot());
    await this.persistTranscript(meeting);
    await this.persistTurns(meeting);
    await this.persistMeta(meeting);
    return this.snapshot();
  }

  rememberSpeakerPerson(meeting, name, org) {
    if (!name || /^发言人\s*\d+$/.test(name)) return;
    const roster = meeting.speakersList || [];
    if (roster.some((entry) => ['roster', 'manual-person'].includes(entry.source)
      && entry.name === name && (entry.org || '') === org)) return;
    meeting.speakersList = [...roster, { id: `person:${randomUUID()}`, name, org, source: 'manual-person' }];
  }

  /** Apply a person's display information without changing acoustic identity. */
  async setTurnSpeaker(turnId, speakerId, person = {}, options = {}) {
    const meeting = this.active;
    if (!meeting) throw Object.assign(new Error('还没有会议'), { code: 'NO_MEETING' });
    const turn = meeting.turns.find((item) => item.id === turnId);
    if (!turn) throw Object.assign(new Error('没有找到这一段发言'), { code: 'TURN_NOT_FOUND', status: 404 });
    const voiceId = voiceprintIdOf(turn) ?? turn.speakerId ?? null;
    let name = clampString(person.name, 40, '');
    let org = clampString(person.org, 60, '');
    if (speakerId === 'self') {
      name = '自己'; org = '';
    } else if (speakerId) {
      const chosen = this.findSpeakerIdentity(meeting, speakerId);
      if (!chosen) throw Object.assign(new Error('没有找到这个发言人'), { code: 'SPEAKER_NOT_FOUND', status: 404 });
      name = chosen.name || ''; org = chosen.org || '';
    }
    // An explicit null with no typed name clears this turn's display label.
    const clearing = speakerId == null && !name;
    if (!clearing && !name) throw Object.assign(new Error('发言人名称不能为空'), { code: 'INVALID_NAME', status: 400 });
    if (!clearing && speakerId !== 'self') this.rememberSpeakerPerson(meeting, name, org);
    const identity = voiceId ? this.findSpeakerIdentity(meeting, voiceId) : null;
    if (options.sync === true && identity && voiceId !== 'self' && !clearing) {
      this.renameIdentity(meeting, voiceId, name, org, turn);
    } else {
      // A voice-less turn gets its own label identity, never one selected by
      // matching a name. Different unknown voices must not become coupled.
      const id = voiceId || (clearing ? null : `p:${randomUUID().slice(0, 8)}`);
      if (id && !identity && !clearing && id !== 'self') {
        meeting.speakersList = [...(meeting.speakersList || []).filter((item) => item.id !== id), { id, name, org, source: 'roster' }];
      }
      turn.voiceprintId = turn.voiceprintId ?? (/^sp\d+$/.test(String(voiceId)) || voiceId === 'self' ? voiceId : null);
      turn.speakerId = id;
      turn.speakerName = name || null;
      turn.speakerOrg = org;
      turn.speakerSuggested = false;
      for (const line of turn.lines) {
        line.voiceprintId = line.voiceprintId ?? turn.voiceprintId;
        line.speakerId = id;
        line.speakerName = name || null;
        line.speakerOrg = org;
        line.speakerSuggested = false;
        line.speakerManual = true;
      }
      // Loaded legacy records can have separate objects in transcript/turns.
      const ids = new Set(turn.lines.map((line) => line.id));
      for (const line of meeting.transcript) if (ids.has(line.id)) {
        Object.assign(line, { voiceprintId: turn.voiceprintId, speakerId: id, speakerName: name || null, speakerOrg: org, speakerSuggested: false, speakerManual: true });
      }
      turn.updatedAt = Date.now();
      this.emit('turn', publicTurn(turn));
    }
    if (meeting.summary.markdown) meeting.summary.status = 'stale';
    this.emit('state', this.snapshot());
    await this.persistTranscript(meeting);
    await this.persistTurns(meeting);
    await this.persistMeta(meeting);
    return this.snapshot();
  }

  /**
   * Delete one turn (whole block) or one recognized line.  Allowed while
   * listening and after the meeting ended: a wrong recognition should not stay
   * in the record forever.  The summary becomes the user's to regenerate.
   */
  async deleteTranscript(input = {}) {
    const meeting = this.active;
    if (meeting === null) throw Object.assign(new Error('还没有会议'), { code: 'NO_MEETING' });
    const turnId = typeof input.turnId === 'string' ? input.turnId : '';
    const lineId = typeof input.lineId === 'string' ? input.lineId : '';
    if (lineId.length > 0) {
      const index = meeting.transcript.findIndex((line) => line.id === lineId);
      if (index < 0) throw Object.assign(new Error('没有找到这条识别记录'), { code: 'LINE_NOT_FOUND', status: 404 });
      const [line] = meeting.transcript.splice(index, 1);
      const turn = meeting.turns.find((item) => item.id === line.turnId
        || (Array.isArray(item.lines) && item.lines.some((candidate) => candidate.id === lineId)));
      if (turn) {
        turn.lines = turn.lines.filter((candidate) => candidate.id !== lineId);
        if (turn.lines.length === 0) {
          meeting.turns = meeting.turns.filter((item) => item.id !== turn.id);
          this.emit('turn-removed', { turnId: turn.id });
        } else {
          // The whole-turn refinement covered the removed line; drop it so the
          // deleted sentence cannot survive inside the turn's text.
          turn.refinedText = '';
          turn.refinedThroughLineId = null;
          turn.refinedAt = 0;
          this.recomposeTurn(meeting, turn);
          this.emit('turn', publicTurn(turn));
        }
      }
    } else if (turnId.length > 0) {
      const turn = meeting.turns.find((item) => item.id === turnId);
      if (!turn) throw Object.assign(new Error('没有找到这一段发言'), { code: 'TURN_NOT_FOUND', status: 404 });
      const ids = new Set(turn.lines.map((line) => line.id));
      meeting.transcript = meeting.transcript.filter((line) => !ids.has(line.id));
      meeting.turns = meeting.turns.filter((item) => item.id !== turn.id);
      this.emit('turn-removed', { turnId });
    } else {
      throw Object.assign(new Error('请指定要删除的发言段或识别行'), { code: 'DELETE_TARGET_MISSING', status: 400 });
    }
    const alive = new Set(meeting.transcript.map((line) => line.id));
    meeting.correctionPending = meeting.correctionPending.filter((line) => alive.has(line.id));
    this.emit('state', this.snapshot());
    await this.persistTranscript(meeting);
    await this.persistTurns(meeting);
    await this.persistMeta(meeting);
    return this.snapshot();
  }

  /**
   * Leave a finished/historical meeting view and return to a clean panel.
   * Without this the "新会议" button had nothing to change on the Host.
   */
  async newMeeting() {
    const meeting = this.active;
    if (meeting && !meeting.readOnly && !['ended', 'error'].includes(meeting.status)) {
      throw Object.assign(new Error('请先结束当前会议，再开始新会议'), { code: 'MEETING_ACTIVE', status: 409 });
    }
    this.stopSummaryTimer();
    this.stopRefineTimer();
    this.stopCueTimer();
    this.active = null;
    this.lastSettings = { ...this.lastSettings, ...EMPTY_MEETING_CONTEXT };
    this.pendingCues = [];
    this.pendingDocument = null;
    this.pendingCueState = { status: 'idle', key: null, updatedAt: 0, error: null };
    this.emit('state', this.snapshot());
    return this.snapshot();
  }

  /* ------------------------------------------------------------------ */
  /* correction                                                         */
  /* ------------------------------------------------------------------ */

  queueCorrection(meeting, line) {
    if (meeting.readOnly) return;
    meeting.correctionPending.push(line);
    if (meeting.correctionTimer !== null) clearTimeout(meeting.correctionTimer);
    meeting.correctionTimer = setTimeout(() => {
      meeting.correctionTimer = null;
      void this.processCorrections(meeting);
    }, CORRECTION_DEBOUNCE_MS);
  }

  omitFillerLine(meeting, line) {
    Object.assign(line, { omitted: true, text: '', translation: '', correctionStatus: 'done',
      translationStatus: meeting.targetLang === 'off' ? 'off' : 'done', correctionError: null });
    for (const turn of meeting.turns) {
      if (!turn.lines.some((item) => item.id === line.id)) continue;
      turn.lines = turn.lines.filter((item) => item.id !== line.id);
      turn.refinedText = '';
      turn.refinedThroughLineId = null;
      turn.refinedSourceKey = null;
      if (turn.lines.length) {
        turn.startMs = turn.lines[0].startMs;
        turn.endMs = turn.lines.at(-1).endMs;
        this.recomposeTurn(meeting, turn);
      }
    }
    meeting.turns = meeting.turns.filter((turn) => turn.lines.length > 0);
    if (meeting.summary.markdown) meeting.summary.status = 'stale';
    this.scheduleTurnsPersist(meeting);
    this.scheduleTranscriptPersist(meeting);
    this.emit('state', this.snapshot());
  }

  async processCorrections(meeting) {
    if (meeting.correctionBusy || meeting.readOnly) return;
    meeting.correctionBusy = true;
    try {
      while (meeting.correctionPending.length > 0) {
        const size = meeting.correctionPending.length > 10 ? CORRECTION_BATCH_MAX : CORRECTION_BATCH;
        const batch = meeting.correctionPending.splice(0, size);
        for (const line of batch) {
          line.correctionStatus = 'correcting';
          this.emit('line-update', publicLine(line));
        }
        try {
          const results = await this.usageScope.run({ meeting, lines: batch }, () => this.ai.correctAndTranslate(batch.map((line) => ({
            id: line.id,
            raw: line.raw,
            startMs: line.startMs,
            speakerName: line.speakerId === 'self' ? (this.profile.userName || line.speakerName) : line.speakerName,
            speakerOrg: line.speakerOrg
          })), {
            domain: meeting.domain,
            customDomain: meeting.customDomain,
            organizations: organizationsOf(meeting),
            topic: meeting.topic || meeting.title,
            glossary: meeting.glossary,
            targetLang: meeting.targetLang,
            agendaEntries: meeting.agenda?.entries,
            currentAgenda: this.llmAgendaContext(meeting),
            context: meeting.transcript.slice(Math.max(0, meeting.transcript.indexOf(batch[0]) - 3), meeting.transcript.indexOf(batch[0]))
              .map((line) => `${line.speakerName || '未确认'}：${line.text || line.raw}`).join('\n').slice(-800),
            signal: this.abort.signal
          }));
          const byId = new Map(results.map((item) => [item.id, item]));
          for (const line of batch) {
            // The user may have deleted this record while the model was busy.
            if (!meeting.transcript.includes(line)) continue;
            const item = byId.get(line.id);
            if (item?.omitted === true) { this.omitFillerLine(meeting, line); continue; }
            if (item && item.missing !== true) {
              line.text = item.corrected;
              line.translation = item.translation;
              line.correctionStatus = 'done';
              line.translationStatus = meeting.targetLang === 'off' ? 'off' : 'done';
              line.correctionError = null;
            } else {
              line.correctionStatus = 'error';
              line.correctionError = '模型没有返回这一行';
            }
            this.emit('line-update', publicLine(line));
            this.refreshTurnForLine(meeting, line);
          }
        } catch (error) {
          for (const line of batch) {
            if (!meeting.transcript.includes(line)) continue;
            line.correctionStatus = 'error';
            line.correctionError = safeError(error);
            this.emit('line-update', publicLine(line));
            this.refreshTurnForLine(meeting, line);
          }
          this.emit('warning', { message: `校正/翻译失败：${safeError(error)}` });
        }
        this.splitLongTurns(meeting);
        this.scheduleTranscriptPersist(meeting);
      }
    } finally {
      meeting.correctionBusy = false;
    }
  }

  async retryCorrection() {
    const meeting = this.active;
    if (meeting === null || meeting.readOnly) return { retried: 0 };
    const failed = meeting.transcript.filter((line) => line.correctionStatus === 'error');
    for (const line of failed) {
      line.correctionStatus = 'pending';
      line.correctionError = null;
      this.emit('line-update', publicLine(line));
      this.queueCorrection(meeting, line);
    }
    return { retried: failed.length };
  }

  async waitForCorrections(meeting, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while ((meeting.correctionBusy || meeting.correctionPending.length > 0) && Date.now() < deadline) {
      await sleep(100);
    }
  }

  /* ------------------------------------------------------------------ */
  /* summary                                                            */
  /* ------------------------------------------------------------------ */

  startSummaryTimer(meeting) {
    this.stopSummaryTimer();
    this.summaryTimer = setInterval(() => {
      void this.maybeSummary(meeting);
    }, 15000);
  }

  stopSummaryTimer() {
    if (this.summaryTimer !== null) {
      clearInterval(this.summaryTimer);
      this.summaryTimer = null;
    }
  }

  async maybeSummary(meeting) {
    // Minutes are never generated on a timer: the user decides when to write
    // them (the 会议纪要 tab button), and the final version is written when the
    // meeting is stopped.
    void meeting;
  }

  async runSummary(meeting, options = {}) {
    if (meeting.summaryBusy) return;
    if (!meeting.transcript.some((line) => !line.omitted)) {
      if (options.final) {
        meeting.summary.status = 'done';
        meeting.summary.markdown = '> 会议没有产生可识别的语音内容。';
        meeting.summary.updatedAt = Date.now();
        this.emit('summary', meeting.summary);
        await this.persistSummary(meeting);
      }
      return;
    }
    meeting.summaryBusy = true;
    meeting.lastSummaryAttempt = Date.now();
    meeting.summary = { ...meeting.summary, status: 'summarizing', error: null };
    this.emit('summary', meeting.summary);
    try {
      const sourceVersion = () => JSON.stringify([
        (meeting.turns.length ? meeting.turns : meeting.transcript).filter((item) => !item.omitted).map((item) => [
          item.id, item.text || item.raw, item.speakerName, item.speakerOrg, item.startMs, item.endMs
        ]), meeting.domain, meeting.customDomain, meeting.topic, meeting.glossary, meeting.agenda, meeting.summaryLang
      ]);
      const sourceBefore = sourceVersion();
      const markdown = await this.usageScope.run({ meeting, lines: [] }, () => this.ai.summarize({
        lines: meeting.turns.length > 0 ? meeting.turns : meeting.transcript,
        // An explicit regeneration starts from the current transcript only: the
        // user may have deleted or relabeled records, and the old version must
        // not keep the deleted content alive.
        previousSummary: options.fresh === true ? '' : meeting.summary.markdown,
        domain: meeting.domain,
        customDomain: meeting.customDomain,
        organizations: organizationsOf(meeting),
        topic: meeting.topic,
        glossary: meeting.glossary,
        summaryLang: meeting.summaryLang,
        agendaEntries: meeting.agenda?.entries,
        currentAgenda: this.llmAgendaContext(meeting),
        title: meeting.title,
        date: localDateText(new Date(meeting.createdAt || Date.now())),
        nowClock: meeting.readOnly || meeting.status === 'ended'
          ? ''
          : clockText(minutesOfDay(new Date())),
        final: options.final === true,
        signal: this.abort.signal
      }));
      if (sourceBefore !== sourceVersion()) {
        throw Object.assign(new Error('会议内容已变化，请重新生成纪要'), { code: 'SUMMARY_SOURCE_CHANGED' });
      }
      meeting.summary = {
        markdown,
        updatedAt: Date.now(),
        status: 'done',
        error: null,
        version: meeting.summary.version + 1
      };
      meeting.newSinceSummary = 0;
      this.emit('summary', meeting.summary);
      await this.persistSummary(meeting);
      await this.persistMeta(meeting);
    } catch (error) {
      meeting.summary = {
        ...meeting.summary,
        status: meeting.summary.markdown.length > 0 ? 'stale' : 'error',
        error: safeError(error)
      };
      this.emit('summary', meeting.summary);
      this.emit('warning', {
        message: meeting.summary.markdown.length > 0
          ? `纪要更新失败，保留上一版：${safeError(error)}`
          : `纪要生成失败：${safeError(error)}`
      });
    } finally {
      meeting.summaryBusy = false;
    }
  }

  async regenerateSummary() {
    const meeting = this.active;
    if (meeting === null) return this.snapshot();
    if (meeting.summaryBusy) return this.snapshot();
    // An ended (and even a historical) meeting can be summarized again: the
    // transcript is still the record, and the user may have deleted or relabeled
    // parts of it since the last version.
    void this.runSummary(meeting, {
      final: meeting.status === 'ended' || meeting.status === 'error' || meeting.readOnly === true,
      fresh: true
    });
    return this.snapshot();
  }

  /**
   * Toggle my-own-microphone capture while the meeting is running (or remember
   * the choice for the next start).  Off means: no mic stream, and my voice is
   * not transcribed as 自己 — the request behind the mic switch next to 开始听会.
   */
  async setMicMode(mode) {
    if (!MIC_FOLLOW_ENABLED && mode === 'follow') throw Object.assign(new Error('会议跟随模式已暂时停用，请手动开启或关闭麦克风'), { status: 409, code: 'MIC_FOLLOW_DISABLED' });
    if (!['on', 'off', 'follow'].includes(mode)) throw Object.assign(new Error('无效的麦克风模式'), { status: 400 });
    this.lastSettings = normalizeSettings({ micMode: mode }, this.lastSettings);
    const meeting = this.active;
    if (meeting && !meeting.readOnly) {
      meeting.micMode = mode;
      meeting.autoMic = mode === 'follow';
      meeting.micAutoSuppressed = mode === 'off';
      await this.setMicEnabled(mode === 'on', { automatic: true });
      if (mode === 'follow') this.startMicMonitor(meeting);
      else this.stopMicMonitor(meeting);
      await this.persistMeta(meeting);
    }
    return { ok: true, micMode: mode, micEnabled: meeting?.micEnabled === true, state: this.snapshot() };
  }

  async setMicEnabled(enabled, options = {}) {
    const micEnabled = enabled !== false;
    if (!options.automatic) {
      this.lastSettings = normalizeSettings({ micMode: micEnabled ? 'on' : 'off' }, this.lastSettings);
      if (this.active) { this.active.micMode = micEnabled ? 'on' : 'off'; this.active.autoMic = false; this.stopMicMonitor(this.active); }
    }
    const meeting = this.active;
    if (meeting && !options.automatic) meeting.micAutoSuppressed = !micEnabled;
    if (meeting !== null && meeting.micBusy) {
      if (!micEnabled) meeting.micEnabled = false;
      // A start/stop is already in flight; report the current state instead of
      // racing a second capture against it.
      return { ok: true, micEnabled: meeting.micEnabled === true, state: this.snapshot() };
    }
    if (meeting !== null && !meeting.readOnly) {
      meeting.micBusy = true;
      try {
        const wasEnabled = meeting.micEnabled === true;
        meeting.micEnabled = micEnabled;
        const live = ['preparing', 'capturing', 'listening'].includes(meeting.status);
        if (!micEnabled && meeting.micHandle) {
          try {
            meeting.micHandle.stop?.();
          } catch {
            // already stopped
          }
          meeting.micHandle = null;
          meeting.micConverter = null;
          meeting.micVad = null;
          if (meeting.capture && meeting.capture.mic) {
            meeting.capture = { ...meeting.capture, mic: null };
            this.emit('capture', meeting.capture);
          }
        } else if (micEnabled && !wasEnabled && live && !meeting.micHandle) {
          try {
            await this.startMicCapture(meeting);
          } catch (error) {
            meeting.micEnabled = false;
            this.lastSettings = normalizeSettings({ micEnabled: false }, this.lastSettings);
            this.emit('warning', { message: `麦克风采集不可用：${safeError(error)}` });
          }
          // The user may have switched it off again while the capture was
          // starting; never leave a microphone running against their choice.
          if (!meeting.micEnabled && meeting.micHandle) {
            try {
              meeting.micHandle.stop?.();
            } catch {
              // already stopped
            }
            meeting.micHandle = null;
            meeting.micConverter = null;
            meeting.micVad = null;
          }
        }
        await this.persistMeta(meeting);
      } finally {
        meeting.micBusy = false;
      }
    }
    this.emit('settings', this.lastSettings);
    this.emit('state', this.snapshot());
    return { ok: true, micEnabled: meeting && !meeting.readOnly ? meeting.micEnabled === true : micEnabled, state: this.snapshot() };
  }

  startMicMonitor(meeting) {
    if (!MIC_FOLLOW_ENABLED) return; // Includes legacy settings.
    if (!meeting.autoMic || meeting.micMonitorTimer || this.disposed) return;
    const poll = () => { void this.pollMicActivity(meeting); };
    meeting.micMonitorTimer = setInterval(poll, 3000);
    poll();
  }

  stopMicMonitor(meeting) {
    if (meeting?.micMonitorTimer) clearInterval(meeting.micMonitorTimer);
    if (meeting) meeting.micMonitorTimer = null;
  }

  async pollMicActivity(meeting) {
    if (!MIC_FOLLOW_ENABLED) return;
    if (meeting.micMonitorBusy || meeting.micAutoSuppressed
      || !meeting.autoMic || meeting.stopping || meeting.status !== 'listening'
      || this.active !== meeting || this.disposed) return;
    meeting.micMonitorBusy = true;
    try {
      const sessions = this.detectMicrophones
        ? await this.detectMicrophones()
        : await activeMicrophones(await ensureNativeHelper(this.dataRoot, { logger: this.logger }), this.dataRoot);
      if (this.active !== meeting || meeting.status !== 'listening' || meeting.stopping
        || meeting.micAutoSuppressed || !meeting.autoMic || this.disposed) return;
      // An open capture session (even ISimpleAudioVolume.unmuted) is not
      // evidence that a meeting application's own microphone switch is on.
      const signal = this.detectMeetingMicrophone ? await this.detectMeetingMicrophone(sessions) : null;
      if (this.active !== meeting || meeting.stopping || meeting.status !== 'listening' || !meeting.autoMic) return;
      const confirmed = signal && typeof signal.enabled === 'boolean';
      meeting.micActivity = { sessions, checkedAt: Date.now(), error: null,
        followState: confirmed ? (signal.enabled ? 'on' : 'off') : 'unknown',
        message: confirmed ? '已读取会议麦克风状态' : '无法判断会议静音状态；跟随模式不收音，可手动选择开' };
      const desired = Boolean(confirmed && signal.enabled);
      if (desired && !meeting.micDeviceId) meeting.micDeviceId = signal.deviceId || sessions[0]?.deviceId || '';
      if (meeting.micEnabled !== desired && !meeting.micBusy) await this.setMicEnabled(desired, { automatic: true });
      this.emit('state', this.snapshot());
    } catch (error) {
      meeting.micActivity = { sessions: [], checkedAt: Date.now(), error: safeError(error) };
      if (meeting.autoMic && meeting.micEnabled) await this.setMicEnabled(false, { automatic: true });
      // Detection is optional; failure never prevents system-audio capture.
      if (!meeting.micMonitorWarned) {
        meeting.micMonitorWarned = true;
        this.emit('warning', { message: `麦克风自动检测不可用，可手动开启：${safeError(error)}` });
      }
    } finally {
      meeting.micMonitorBusy = false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* 串词 (cue cards) — written just in time, per moment                 */
  /* ------------------------------------------------------------------ */

  startCueTimer(meeting) {
    this.stopCueTimer();
    meeting.cueTimer = setInterval(() => {
      void this.maybeCues(meeting);
    }, 20000);
    void this.maybeCues(meeting);
  }

  stopCueTimer() {
    const meeting = this.active;
    if (meeting?.cueTimer) {
      clearInterval(meeting.cueTimer);
      meeting.cueTimer = null;
    }
    if (this.cueTimer) {
      clearInterval(this.cueTimer);
      this.cueTimer = null;
    }
  }

  speakerReview(meeting) {
    const groups = new Map();
    const items = meeting.turns?.length ? meeting.turns : (meeting.transcript || []);
    for (const item of items) {
      if (item.omitted) continue;
      const text = item.refinedText || item.text || item.raw || '';
      if (!text.trim()) continue;
      const key = item.speakerId || item.speakerName || '未识别讲者';
      if (!groups.has(key)) groups.set(key, { speaker: item.speakerName || key, excerpts: [] });
      groups.get(key).excerpts.push(text);
    }
    return [...groups.values()].map(({ speaker, excerpts }) => {
      const text = excerpts.join('\n');
      if (text.length <= 2000) return { speaker, excerpts: text, partial: false };
      const offsets = [0, Math.floor((text.length - 650) / 2), text.length - 650];
      return { speaker, excerpts: offsets.map((start) => text.slice(start, start + 650)).join('\n[中间有省略]\n'), partial: true };
    });
  }

  /** What has actually been said so far, for the cue prompt. */
  cueTranscript(meeting, limitChars = 8000) {
    const items = Array.isArray(meeting.turns) && meeting.turns.length > 0 ? meeting.turns : meeting.transcript;
    const lines = items.filter((item) => !item.omitted).map((item) => {
      const who = item.speakerName ? `${item.speakerName}：` : '';
      const minutes = Number(item.startMs);
      const stamp = Number.isFinite(minutes) ? `[${clockText(Math.floor(minutes / 60000))}] ` : '';
      return `${stamp}${who}${item.refinedText || item.text || item.raw || ''}`.trim();
    }).filter((line) => line.length > 0);
    const joined = lines.join('\n');
    return joined.length > limitChars ? joined.slice(joined.length - limitChars) : joined;
  }

  /**
   * The 2-minute rule: when one of the user's moments is due and its cue card
   * does not exist yet, write it now — with the agenda *and* what was said.
   */
  async maybeCues(meeting) {
    if (this.active !== meeting || meeting.readOnly || meeting.cueBusy) return;
    if (!['listening', 'capturing'].includes(meeting.status)) return;
    const entries = meeting.agenda?.entries ?? [];
    if (entries.length === 0) return;
    const due = dueCues({
      entries,
      role: this.roleInUse(),
      userName: this.profile.userName,
      minutes: minutesOfDay(new Date())
    });
    for (const item of due) {
      if (meeting.cues.some((cue) => cue.key === item.key)) continue;
      await this.generateCue(meeting, item.index, item.kind, { key: item.key, auto: true });
      return; // one card per tick keeps the model calls serial
    }
  }

  /** Panel request: write the cue for one agenda entry right now. */
  async requestCue(index, requestedKind) {
    const entries = (this.active ? this.active.agenda : this.pendingAgenda)?.entries ?? [];
    const target = Number(index);
    if (!Number.isInteger(target) || target < 0 || target >= entries.length) {
      throw Object.assign(new Error('没有找到这个日程环节'), { code: 'AGENDA_INDEX_INVALID', status: 400 });
    }
    const role = this.roleInUse();
    const kind = role === 'chair' ? (requestedKind === 'opening' || (requestedKind !== 'closing' && target === 0) ? 'opening' : 'closing')
      : role === 'host' ? (target === 0 ? 'opening' : 'manual') : role === 'panelist' ? 'discussion' : 'thanks';
    if (this.active !== null) {
      await this.generateCue(this.active, target, kind, { key: `manual:${target}:${Date.now()}`, auto: false });
    } else {
      if (entries.length === 0) {
        throw Object.assign(new Error('还没有会议日程，无法生成串词'), { code: 'NO_AGENDA', status: 400 });
      }
      await this.generatePendingCue(target, kind, `manual:${target}:${Date.now()}`);
    }
    return this.snapshot();
  }

  async generateCue(meeting, index, kind, options = {}) {
    if (meeting.cueBusy) return null;
    const entries = Array.isArray(meeting.agenda?.entries) ? meeting.agenda.entries : [];
    const entry = entries[index] ?? null;
    if (!entry) return null;
    const prevEntry = index > 0 ? entries[index - 1] : null;
    const nextEntry = index < entries.length - 1 ? entries[index + 1] : null;
    const key = options.key ?? `entry:${index}`;
    const existing = meeting.cues.find((cue) => cue.key === key);
    if (existing && existing.status === 'done') return existing;
    const cue = existing ?? {
      key,
      index,
      kind,
      role: this.roleInUse(),
      entryText: formatAgendaEntry(entry),
      markdown: '',
      status: 'writing',
      error: null,
      at: Date.now(),
      auto: options.auto === true
    };
    if (!existing) meeting.cues.push(cue);
    meeting.cueBusy = true;
    meeting.cueState = { status: 'writing', key, updatedAt: Date.now(), error: null };
    this.emit('cue', publicCue(cue));
    try {
      const markdown = await this.usageScope.run({ meeting, lines: [] }, () => this.ai.writeCue({
        kind,
        role: this.roleInUse(),
        entry,
        prevEntry,
        nextEntry,
        entries,
        userName: this.profile.userName,
        userOrg: this.profile.userOrg,
        title: meeting.title,
        topic: meeting.topic,
        domain: meeting.domain,
        customDomain: meeting.customDomain,
        organizations: organizationsOf(meeting),
        glossary: meeting.glossary,
        transcript: this.cueTranscript(meeting),
        speakerReview: this.speakerReview(meeting),
        summary: meeting.summary?.markdown ?? '',
        date: localDateText(new Date(meeting.createdAt || Date.now())),
        nowClock: meeting.readOnly || ['ended', 'error'].includes(meeting.status) ? '' : clockText(minutesOfDay(new Date())),
        signal: this.abort.signal
      }));
      cue.markdown = markdown;
      cue.status = 'done';
      cue.error = null;
      cue.at = Date.now();
      meeting.cueState = { status: 'done', key, updatedAt: Date.now(), error: null };
      this.emit('cue', publicCue(cue));
      this.emit('state', this.snapshot());
      await this.persistMeta(meeting);
      return cue;
    } catch (error) {
      cue.status = 'error';
      cue.error = safeError(error);
      meeting.cueState = { status: 'error', key, updatedAt: Date.now(), error: cue.error };
      this.emit('cue', publicCue(cue));
      this.emit('warning', { message: `串词生成失败：${cue.error}` });
      return cue;
    } finally {
      meeting.cueBusy = false;
    }
  }

  async refineNow() {
    const meeting = this.active;
    if (meeting === null || meeting.readOnly) return this.snapshot();
    await this.refineConversation(meeting, { final: true });
    return this.snapshot();
  }

  /* ------------------------------------------------------------------ */
  /* whole-conversation refinement                                     */
  /* ------------------------------------------------------------------ */

  startRefineTimer(meeting) {
    this.stopRefineTimer();
    meeting.refineTimer = setInterval(() => {
      void this.refineConversation(meeting, { final: false });
    }, REFINE_INTERVAL_MS);
  }

  stopRefineTimer() {
    const meeting = this.active;
    if (meeting?.refineTimer) {
      clearInterval(meeting.refineTimer);
      meeting.refineTimer = null;
    }
    if (this.refineTimer) {
      clearInterval(this.refineTimer);
      this.refineTimer = null;
    }
  }

  refineSourceKey(meeting, turn) {
    return createHash('sha256').update(JSON.stringify([
      'refine-v2', this.ai.selection(),
      meeting.domain, meeting.customDomain, meeting.topic, meeting.glossary, organizationsOf(meeting), meeting.agenda?.updatedAt,
      turn.speakerName, turn.speakerOrg, turn.lines.map((line) => [line.id, line.text || line.raw, line.speakerManual])
    ])).digest('hex');
  }

  selectTurnsForRefine(meeting, force = false) {
    const now = Date.now();
    const candidates = meeting.turns.filter((turn) => typeof turn.text === 'string' && turn.text.trim().length > 0
      && (!turn.refinedText || turn.refinedSourceKey !== this.refineSourceKey(meeting, turn))
      && !turn.lines.some((line) => ['pending', 'correcting'].includes(line.correctionStatus))
      && (force || !this.refineOnCooldown(turn, now)));
    const selected = [];
    let chars = 0;
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      const turn = candidates[index];
      if (selected.length > 0 && chars + turn.text.length > REFINE_MAX_CHARS) break;
      selected.unshift(turn);
      chars += turn.text.length;
    }
    return selected;
  }

  refineOnCooldown(turn, now) {
    const failure = this.refineFailures.get(turn);
    return failure && failure.retryAt > now;
  }

  refineSpeakerContext(meeting, turn) {
    const index = meeting.turns.indexOf(turn);
    const previous = meeting.turns.slice(Math.max(0, index - 2), index).map((item) => ({
      speaker: item.speakerName, voiceprintId: voiceprintIdOf(item), text: item.text.slice(-700)
    }));
    const inference = turn.lines[0]?.speakerInference;
    const entry = meeting.agenda?.entries?.[inference?.slot];
    const candidates = agendaParticipants(entry ? [entry] : meeting.agenda?.entries).slice(0, 40)
      .filter((person) => person.name !== STAFF_SPEAKER.name)
      .map((person, index) => ({ id: `candidate-${index + 1}`, ...person }));
    candidates.push(STAFF_SPEAKER);
    const speakerLocked = turn.speakerId === 'self' || turn.lines.some((line) => line.speakerManual
      // Before the manual flag existed, preserve real names without an inference marker.
      || (!line.speakerInference && !line.speakerSuggested && line.speakerName && !/^发言人\s*\d+$/.test(line.speakerName)));
    return {
      previous, agenda: formatAgendaEntry(entry), candidates, speakerLocked,
      voiceprint: { id: voiceprintIdOf(turn), similarity: inference?.similarity ?? null,
        threshold: inference?.threshold ?? meeting.speakerThreshold, newCluster: inference?.newCluster ?? null }
    };
  }

  applyContextSpeaker(meeting, turn, context, guess) {
    if (context.speakerLocked || !Number.isFinite(guess?.confidence) || guess.confidence < 0.9 || guess.confidence > 1) return false;
    const person = context.candidates.find((candidate) => candidate.id === guess.speakerId);
    const evidence = normalizePersonName(typeof guess.evidence === 'string' ? guess.evidence : '');
    if (!person || !evidence) return false;
    const prior = normalizePersonName(context.previous.at(-1)?.text);
    const current = normalizePersonName(turn.lines.map((line) => line.text || line.raw).join(' '));
    const name = normalizePersonName(person.name);
    const nameIndex = evidence.indexOf(name);
    const intro = nameIndex >= 0 && /(?:我是|我叫|本人是)[^。！？；.!?]{0,12}$/u.test(evidence.slice(0, nameIndex));
    if (!(prior.includes(evidence) && isSpeakerHandoff(evidence, person.name)) && !(current.includes(evidence) && intro)) return false;
    if (turn.speakerName === person.name && (turn.speakerOrg || '') === person.org) return false;
    const label = { speakerName: person.name, speakerOrg: person.org, speakerSuggested: true };
    Object.assign(turn, label);
    const ids = new Set(turn.lines.map((line) => line.id));
    for (const line of turn.lines) Object.assign(line, label);
    for (const line of meeting.transcript) if (ids.has(line.id)) Object.assign(line, label);
    return true;
  }

  async refineConversation(meeting, options = {}) {
    if (meeting === null || meeting.readOnly || meeting.refineBusy) return;
    if (!options.final && meeting.newSinceRefine === 0) return;
    const selected = this.selectTurnsForRefine(meeting, options.final);
    if (selected.length === 0) return;
    meeting.refineBusy = true;
    const newAtStart = meeting.newSinceRefine;
    const refineRunId = randomUUID();
    const outcomes = [];
    meeting.refineState = { status: 'refining', updatedAt: Date.now(), error: null, turns: selected.length };
    this.emit('refine', meeting.refineState);
    const sent = selected.map((turn) => ({
      turn,
      speakerContext: this.refineSpeakerContext(meeting, turn),
      sourceKey: this.refineSourceKey(meeting, turn),
      lineCount: Array.isArray(turn.lines) ? turn.lines.length : 0,
      lastLineId: turn.lines?.[turn.lines.length - 1]?.id ?? null
    }));
    try {
      const speakerSuggestions = new Map();
      let speakersChanged = false;
      const corrected = await this.usageScope.run({ meeting, lines: [], turnLines: new Map(sent.map(({ turn }) => [turn.id, [...turn.lines]])) }, () => this.ai.refineTurns(sent.map(({ turn, speakerContext }) => ({
        ...speakerContext,
        id: turn.id,
        text: turn.lines.map((line) => line.text || line.raw).filter(Boolean).join(' '),
        speakerName: turn.speakerId === 'self' ? (this.profile.userName || turn.speakerName) : turn.speakerName,
        speakerOrg: turn.speakerOrg
      })), {
        domain: meeting.domain,
        customDomain: meeting.customDomain,
        organizations: organizationsOf(meeting),
        topic: meeting.topic,
        glossary: meeting.glossary,
        agendaEntries: meeting.agenda?.entries,
        currentAgenda: this.llmAgendaContext(meeting),
        speakerSuggestions,
        refineRunId,
        onRefineDiagnostic: (details) => this.recordModelDiagnostic(meeting, 'refine-parse', details),
        signal: this.abort.signal
      }));
      let updated = 0;
      let skipped = 0;
      for (const { turn, speakerContext, sourceKey, lineCount, lastLineId } of sent) {
        // The record may have been deleted or changed while the model ran;
        // applying the old whole-turn text would resurrect it.
        if (!meeting.turns.includes(turn) || !turn.lines?.length) {
          outcomes.push({ id: turn.id, status: 'deleted' });
          continue;
        }
        if (turn.lines.length !== lineCount || turn.lines.at(-1)?.id !== lastLineId || this.refineSourceKey(meeting, turn) !== sourceKey) {
          outcomes.push({ id: turn.id, status: 'changed' });
          continue;
        }
        const text = corrected.get(turn.id);
        if (typeof text !== 'string' || text.length === 0) {
          this.refineFailures.set(turn, { sourceKey, retryAt: Date.now() + 5 * REFINE_INTERVAL_MS });
          outcomes.push({ id: turn.id, status: 'missing' });
          skipped += 1;
          continue;
        }
        this.refineFailures.delete(turn);
        outcomes.push({ id: turn.id, status: isOmittedText(text) ? 'omitted' : 'applied' });
        if (isOmittedText(text)) {
          for (const line of [...turn.lines]) this.omitFillerLine(meeting, line);
          continue;
        }
        if (this.applyContextSpeaker(meeting, turn, speakerContext, speakerSuggestions.get(turn.id))) {
          speakersChanged = true;
          for (const line of turn.lines) this.emit('line-update', publicLine(line));
        }
        turn.refinedText = text;
        turn.refinedThroughLineId = turn.lines[turn.lines.length - 1]?.id ?? null;
        turn.refinedAt = Date.now();
        turn.refinedSourceKey = this.refineSourceKey(meeting, turn);
        this.recomposeTurn(meeting, turn);
        this.emit('turn', publicTurn(turn));
        updated += 1;
      }
      meeting.newSinceRefine = Math.max(0, meeting.newSinceRefine - newAtStart);
      this.recordModelDiagnostic(meeting, 'refine-apply', { runId: refineRunId, outcomes });
      meeting.refineState = { status: 'done', updatedAt: Date.now(), error: null, turns: updated, skipped };
      this.emit('refine', meeting.refineState);
      if (speakersChanged) {
        if (meeting.summary.markdown) meeting.summary.status = 'stale';
        await this.persistTranscript(meeting);
      }
      await this.persistTurns(meeting);
    } catch (error) {
      this.recordModelDiagnostic(meeting, 'refine-apply', { runId: refineRunId, outcomes, errorCode: error.code || 'REFINE_FAILED' });
      meeting.refineState = {
        status: 'error',
        updatedAt: Date.now(),
        error: safeError(error),
        preview: typeof error?.preview === 'string' ? error.preview : null
      };
      this.emit('refine', meeting.refineState);
      if (error.code !== 'ABORTED' && !this.abort.signal.aborted) {
        const retryAt = Date.now() + 5 * REFINE_INTERVAL_MS;
        for (const { turn, sourceKey } of sent) this.refineFailures.set(turn, { sourceKey, retryAt });
        if (options.final) this.emit('warning', { message: `整段二次校正失败：${safeError(error)}` });
      }
    } finally {
      meeting.refineBusy = false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* questions                                                          */
  /* ------------------------------------------------------------------ */

  async ask(input = {}) {
    const meeting = this.active;
    if (meeting === null) throw Object.assign(new Error('还没有会议，开始听会后再提问'), { code: 'NO_MEETING' });
    const question = clampString(input.question, 2000, '');
    if (question.length === 0) throw Object.assign(new Error('问题不能为空'), { code: 'EMPTY_QUESTION' });
    const answer = {
      id: `a${meeting.answerSeq += 1}`,
      at: Date.now(),
      question,
      text: '',
      status: meeting.webSearch && input.webSearch === true ? 'searching' : 'thinking',
      sources: [],
      searchError: null,
      error: null
    };
    meeting.answers.push(answer);
    const job = { controller: new AbortController(), search: new AbortController(), skipped: false, deleted: false };
    job.skipPromise = new Promise((resolve) => { job.skip = resolve; });
    this.answerJobs.set(answer, job);
    this.emit('answer', publicAnswer(answer));
    void this.runAnswer(meeting, answer, input, job).catch((error) => {
      if (job.deleted) return;
      answer.status = 'error';
      answer.error = safeError(error);
      this.emit('answer', publicAnswer(answer));
      this.scheduleAnswersPersist(meeting);
    }).finally(() => this.answerJobs.delete(answer));
    return { ok: true, id: answer.id };
  }

  async deleteAnswer(id) {
    const meeting = this.active;
    const answer = meeting?.answers.find((item) => item.id === id);
    if (!answer) throw Object.assign(new Error('没有找到该问答'), { status: 404 });
    const job = this.answerJobs.get(answer);
    if (job) { job.deleted = true; job.controller.abort(); job.search.abort(); job.skip(); }
    meeting.answers = meeting.answers.filter((item) => item !== answer);
    this.emit('state', this.snapshot());
    await this.persistAnswers(meeting);
    return this.snapshot();
  }

  answerNow(id) {
    const answer = this.active?.answers.find((item) => item.id === id);
    if (!answer) throw Object.assign(new Error('没有找到该问答'), { status: 404 });
    const job = this.answerJobs.get(answer);
    if (job && answer.status === 'searching' && !job.skipped) {
      job.skipped = true;
      job.skip({ available: true, sources: answer.sources, error: '已跳过剩余外部检索，使用已取得资料立即回答' });
      job.search.abort();
    }
    return { ok: true };
  }

  async runAnswer(meeting, answer, input, job) {
    const signal = AbortSignal.any([this.abort.signal, job.controller.signal]);
    const useWeb = meeting.webSearch && input.webSearch === true;
    let search = { available: false, sources: [] };
    if (useWeb) {
      search = await Promise.race([job.skipPromise, this.usageScope.run({ meeting, lines: [] }, () => this.ai.search(answer.question, { topic: meeting.topic, domain: meeting.domain,
        customDomain: meeting.customDomain,
        context: this.cueTranscript(meeting, 1200), signal: AbortSignal.any([signal, job.search.signal]),
        onSources: (sources) => {
          if (job.skipped || job.deleted || signal.aborted) return;
          const all = [...new Map([...answer.sources, ...sources].map((source) => [source.url, source])).values()];
          const manuals = all.filter((source) => source.provider === 'msd').slice(0, 2);
          answer.sources = [...all.filter((source) => source.provider !== 'msd').slice(0, 5 - manuals.length), ...manuals];
          this.emit('answer', publicAnswer(answer));
        }
      }))]);
      if (job.deleted || signal.aborted) return;
      answer.sources = search.sources;
      answer.searchError = search.error ?? null;
      answer.status = 'thinking';
      this.emit('answer', publicAnswer(answer));
    } else {
      answer.status = 'thinking';
      this.emit('answer', publicAnswer(answer));
    }
    const history = meeting.answers
      .filter((item) => item.id !== answer.id && item.status === 'done' && item.text.length > 0)
      .slice(-4);
    const text = await this.usageScope.run({ meeting, lines: [] }, () => this.ai.answer({
      question: answer.question,
      lines: meeting.transcript.length ? meeting.transcript : meeting.turns,
      summary: meeting.summary.markdown,
      domain: meeting.domain,
      customDomain: meeting.customDomain,
      organizations: organizationsOf(meeting),
      topic: meeting.topic,
      glossary: meeting.glossary,
      sources: search.sources,
      searchAttempted: useWeb,
      history,
      agendaEntries: meeting.agenda?.entries,
      currentAgenda: this.llmAgendaContext(meeting),
      language: meeting.summaryLang,
      signal,
      onDelta: (delta) => {
        if (job.deleted || signal.aborted) return;
        answer.text += delta;
        this.emit('answer-delta', { id: answer.id, delta });
      }
    }));
    if (job.deleted || signal.aborted) return;
    answer.text = text;
    answer.status = 'done';
    this.emit('answer', publicAnswer(answer));
    this.scheduleAnswersPersist(meeting);
    await this.persistAnswers(meeting);
  }

  /* ------------------------------------------------------------------ */
  /* preparation and devices                                            */
  /* ------------------------------------------------------------------ */

  async prepare() {
    if (this.prepareTask !== null) return this.prepareTask;
    const meeting = this.active;
    this.prepareTask = (async () => {
      try {
        await this.asr.ensureReady((state) => {
          if (meeting !== null) meeting.asrState = state;
          this.emit('asr', state);
        }, this.abort.signal);
        return { ok: true, asr: this.asr.snapshot() };
      } finally {
        this.prepareTask = null;
      }
    })();
    return this.prepareTask;
  }

  /** Model inventory for the settings tab. */
  async models() {
    return modelStatus(this.dataRoot, this.asr.snapshot());
  }

  /** Start an official auto-download (or retry a failed one). */
  async downloadModel(id) {
    if (id === 'asr') {
      this.asr.prepare();
      return { ok: true, id, models: await this.models() };
    }
    if (id === 'speaker') {
      const root = await modelsRoot(this.dataRoot);
      const model = await ensureSpeakerModel(this.dataRoot, {
        modelDir: path.join(root, 'speaker'),
        logger: this.logger,
        onProgress: (state) => this.emit('model-progress', { id, ...state })
      });
      this.speakerModelPath = model;
      return { ok: true, id, target: model, models: await this.models() };
    }
    throw Object.assign(new Error('未知的模型类型'), { code: 'MODEL_UNKNOWN', status: 400 });
  }

  /**
   * Copy a manually downloaded model into the plugin's models/ directory.
   * For SenseVoice the verified files are also placed in the DSH provider cache.
   */
  async importModel(id, sourcePath) {
    const result = await importModelFiles(id, sourcePath, this.dataRoot);
    if (id === 'speaker') {
      if (await verifySpeakerModel(result.target)) {
        this.speakerModelPath = result.target;
        this.speakerEncoder = null;
      }
    } else if (id === 'asr') {
      try {
        this.asr.prepare();
      } catch (error) {
        result.warning = `模型已复制，但启动语音服务失败：${String(error?.message ?? error)}`;
      }
    }
    return { ok: true, ...result, models: await this.models() };
  }

  async devices(source = 'loopback') {
    const kind = source === 'mic' ? 'mic' : 'loopback';
    const cache = this.devicesCache[kind];
    if (Date.now() - cache.at < 60000) return cache.devices;
    const exe = await ensureNativeHelper(this.dataRoot, { logger: this.logger });
    const devices = await listRenderDevices(exe, this.dataRoot, kind);
    this.devicesCache[kind] = { at: Date.now(), devices };
    return devices;
  }

  /* ------------------------------------------------------------------ */
  /* persistence                                                        */
  /* ------------------------------------------------------------------ */

  /** Last browser-side render error reported by the panel error boundary. */
  reportClientError(body = {}) {
    this.lastClientError = {
      at: nowIso(),
      message: clampText(body.message, 2000),
      stack: clampText(body.stack, 4000)
    };
    this.logger?.warn?.(`meeting client error: ${this.lastClientError.message}`);
    return { ok: true };
  }

  scheduleTranscriptPersist(meeting) {
    if (meeting.transcriptTimer !== null) return;
    meeting.transcriptTimer = setTimeout(() => {
      meeting.transcriptTimer = null;
      void this.persistTranscript(meeting);
    }, 700);
  }

  scheduleAnswersPersist(meeting) {
    if (meeting.answersTimer !== null) return;
    meeting.answersTimer = setTimeout(() => {
      meeting.answersTimer = null;
      void this.persistAnswers(meeting);
    }, 700);
  }

  scheduleTurnsPersist(meeting) {
    if (meeting.turnsTimer !== null) return;
    meeting.turnsTimer = setTimeout(() => {
      meeting.turnsTimer = null;
      void this.persistTurns(meeting);
    }, 700);
  }

  recordModelDiagnostic(meeting, kind, details) {
    const entries = meeting.modelDiagnostics ?? (meeting.modelDiagnostics = []);
    entries.push({ kind, meetingId: meeting.id, recordedAt: nowIso(), ...details });
    if (entries.length > 1000) entries.shift();
    if (meeting.dir) {
      meeting.usageWrite = (meeting.usageWrite || Promise.resolve()).then(() =>
        atomicWrite(path.join(meeting.dir, 'token-usage.json'), JSON.stringify([meeting.tokenUsage ?? null, entries])))
        .catch((error) => this.logger?.warn?.(`meeting: model diagnostics save failed: ${safeError(error)}`));
    }
  }

  recordModelUsage(report) {
    const scope = this.usageScope.getStore();
    if (!scope?.meeting) return;
    const { meeting, turnLines } = scope;
    const { tokens, estimated, targets, diagnostic, purpose, ...usage } = report;
    const lines = targets
      ? (turnLines ? targets.flatMap((id) => turnLines.get(id) || []) : scope.lines.filter((line) => targets.includes(line.id)))
      : scope.lines;
    const known = Number.isFinite(tokens) && tokens >= 0;
    const previous = meeting.tokenUsage || { total: 0, estimated: false };
    const total = { ...previous, total: previous.total + (known ? tokens : 0), estimated: previous.estimated || estimated };
    if (purpose) {
      const byPurpose = { ...(previous.byPurpose || {}) };
      const group = byPurpose[purpose] || { total: 0, requests: 0 };
      const category = { total: group.total + (known ? tokens : 0), requests: group.requests + 1 };
      byPurpose[purpose] = category;
      total.byPurpose = byPurpose;
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
        total[key] = (previous[key] || 0) + (usage[key] ?? 0);
        category[key] = (group[key] || 0) + (usage[key] ?? 0);
      }
      const cacheKnown = usage.cacheHitRate != null;
      category.cacheMeasuredInput = (group.cacheMeasuredInput || 0) + (cacheKnown ? usage.input : 0);
      category.cacheMeasuredHits = (group.cacheMeasuredHits || 0) + (cacheKnown ? usage.cacheRead : 0);
      category.cacheMeasuredRequests = (group.cacheMeasuredRequests || 0) + Number(cacheKnown);
      category.cacheHitRate = category.cacheMeasuredInput > 0 ? category.cacheMeasuredHits / category.cacheMeasuredInput : null;
      total.unknownRequests = (previous.unknownRequests || 0) + Number(!known);
      total.cacheUnknown = Boolean(previous.cacheUnknown || usage.cacheHitRate == null || (previous.total > 0 && previous.input == null));
      total.cacheHitRate = !total.cacheUnknown && total.input > 0 ? total.cacheRead / total.input : null;
    }
    meeting.tokenUsage = total;
    this.recordModelDiagnostic(meeting, 'model-request', { ...diagnostic, ...usage, purpose, tokens, estimated,
      targetIds: targets, lineIds: lines.map((line) => line.id) });
    const updates = known ? lines.map((line, index) => {
      const share = Math.floor(tokens / lines.length) + (index < tokens % lines.length ? 1 : 0);
      line.modelTokens = (line.modelTokens || 0) + share;
      line.tokensEstimated = Boolean(line.tokensEstimated || estimated || lines.length > 1);
      return { id: line.id, modelTokens: line.modelTokens, tokensEstimated: line.tokensEstimated };
    }) : [];
    if (this.active === meeting) this.emit('token-usage', { ...total, lines: updates });
    if (updates.length) {
      this.scheduleTranscriptPersist(meeting);
      this.scheduleTurnsPersist(meeting);
    }
  }

  async persistMeta(meeting) {
    if (!meeting.dir) return;
    const meta = {
      id: meeting.id,
      title: meeting.title,
      role: meeting.role,
      ...organizationsOf(meeting),
      domain: meeting.domain,
      customDomain: meeting.customDomain,
      topic: meeting.topic,
      glossary: meeting.glossary,
      targetLang: meeting.targetLang,
      asrLang: meeting.asrLang,
      summaryLang: meeting.summaryLang,
      webSearch: meeting.webSearch,
      deviceId: meeting.deviceId,
      micEnabled: meeting.micEnabled === true,
      autoMic: meeting.autoMic === true,
      micMode: meeting.micMode || (meeting.autoMic ? 'follow' : meeting.micEnabled ? 'on' : 'off'),
      micDeviceId: meeting.micDeviceId ?? '',
      sensitivity: meeting.sensitivity,
      speakersEnabled: meeting.speakers,
      speakerThreshold: meeting.speakerThreshold,
      speakers: meeting.speakersList,
      agenda: meeting.agenda,
      status: meeting.status,
      error: meeting.error,
      createdAt: meeting.createdAt,
      startedAt: meeting.startedAt,
      endedAt: meeting.endedAt,
      capture: meeting.capture ?? null,
      summaryUpdatedAt: meeting.summary.updatedAt,
      scripts: meeting.scripts ?? null,
      cues: Array.isArray(meeting.cues) ? meeting.cues.map(publicCue) : []
    };
    try {
      await atomicWrite(path.join(meeting.dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
    } catch (error) {
      this.logger?.warn?.(`meeting: could not write meta: ${safeError(error)}`);
    }
  }

  async persistTranscript(meeting) {
    if (!meeting.dir) return;
    try {
      const rows = meeting.transcript.map((line) => ({
        id: line.id,
        at: line.at,
        startMs: line.startMs,
        endMs: line.endMs,
        raw: line.raw,
        text: line.text,
        translation: line.translation,
        speakerId: line.speakerId ?? null,
        voiceprintId: voiceprintIdOf(line),
        speakerName: line.speakerName ?? null,
        speakerOrg: line.speakerOrg ?? null,
        speakerSuggested: line.speakerSuggested === true,
        speakerManual: line.speakerManual === true,
        speakerInference: line.speakerInference ?? null,
        modelTokens: line.modelTokens ?? 0,
        tokensEstimated: line.tokensEstimated === true,
        correctionStatus: line.correctionStatus,
        translationStatus: line.translationStatus,
        correctionError: line.correctionError ?? null,
        omitted: line.omitted === true,
        turnId: line.turnId ?? null
      }));
      await atomicWrite(path.join(meeting.dir, 'transcript.json'), `${JSON.stringify(rows, null, 2)}\n`);
    } catch (error) {
      this.logger?.warn?.(`meeting: could not write transcript: ${safeError(error)}`);
    }
  }

  async persistTurns(meeting) {
    if (!meeting.dir) return;
    try {
      const rows = meeting.turns.map(publicTurn);
      await atomicWrite(path.join(meeting.dir, 'turns.json'), `${JSON.stringify(rows, null, 2)}\n`);
    } catch (error) {
      this.logger?.warn?.(`meeting: could not write turns: ${safeError(error)}`);
    }
  }

  async persistSummary(meeting) {
    if (!meeting.dir) return;
    try {
      await atomicWrite(path.join(meeting.dir, 'summary.md'), `${meeting.summary.markdown}\n`);
    } catch (error) {
      this.logger?.warn?.(`meeting: could not write summary: ${safeError(error)}`);
    }
  }

  async persistAnswers(meeting) {
    if (!meeting.dir) return;
    const write = async () => {
      try {
        const rows = meeting.answers.map(publicAnswer);
        await atomicWrite(path.join(meeting.dir, 'answers.json'), `${JSON.stringify(rows, null, 2)}\n`);
      } catch (error) { this.logger?.warn?.(`meeting: could not write answers: ${safeError(error)}`); }
    };
    meeting.answerWrite = (meeting.answerWrite || Promise.resolve()).then(write, write);
    await meeting.answerWrite;
  }

  async history() {
    let entries = [];
    try {
      entries = await fsp.readdir(this.dataRoot, { withFileTypes: true });
    } catch {
      return { ok: true, meetings: [] };
    }
    const meetings = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (!/^[0-9]{8}-[0-9]{6}-[a-z0-9]{4}$/.test(entry.name)) continue;
      try {
        const meta = JSON.parse(await fsp.readFile(path.join(this.dataRoot, entry.name, 'meta.json'), 'utf8'));
        let lines = 0;
        try {
          const transcript = JSON.parse(await fsp.readFile(path.join(this.dataRoot, entry.name, 'transcript.json'), 'utf8'));
          lines = Array.isArray(transcript) ? transcript.filter((line) => !line.omitted).length : 0;
        } catch {
          lines = 0;
        }
        let summaryPreview = '';
        try {
          summaryPreview = (await fsp.readFile(path.join(this.dataRoot, entry.name, 'summary.md'), 'utf8')).slice(0, 220);
        } catch {
          summaryPreview = '';
        }
        meetings.push({
          id: entry.name,
          title: String(meta.title ?? '未命名会议'),
          domain: String(meta.domain ?? 'general'),
          topic: String(meta.topic ?? ''),
          status: String(meta.status ?? 'ended'),
          createdAt: Number(meta.createdAt) || 0,
          endedAt: Number(meta.endedAt) || 0,
          lines,
          summaryPreview
        });
      } catch {
        // an unreadable half-written meeting is skipped
      }
    }
    meetings.sort((a, b) => b.createdAt - a.createdAt);
    return { ok: true, meetings: meetings.slice(0, 30) };
  }

  /* ------------------------------------------------------------------ */
  /* teardown                                                           */
  /* ------------------------------------------------------------------ */

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.stopMicMonitor(this.active);
    this.scriptToken += 1;
    this.stopSummaryTimer();
    this.stopRefineTimer();
    this.stopCueTimer();
    try {
      this.abort.abort(Object.assign(new Error('会议插件卸载'), { code: 'DISPOSED' }));
    } catch {
      // ignore
    }
    try {
      this.active?.captureHandle?.stop?.();
      this.active?.micHandle?.stop?.();
    } catch {
      // ignore
    }
    if (this.active?.correctionTimer) clearTimeout(this.active.correctionTimer);
    if (this.active?.transcriptTimer) clearTimeout(this.active.transcriptTimer);
    if (this.active?.turnsTimer) clearTimeout(this.active.turnsTimer);
    if (this.active?.answersTimer) clearTimeout(this.active.answersTimer);
    this.subscribers.clear();
  }
}

export { normalizeSettings, newMeetingId };
