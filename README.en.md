# dsh-plugin-live-meeting

[简体中文（默认）](README.md) · English

A DeepSeek Harness plugin that listens to any meeting playing through the
default Windows render device, transcribes it locally with SenseVoice, has the
configured DSH model proofread each turn in the meeting's domain and optionally
translate it, keeps a rolling summary, and answers questions from the meeting
with optional web lookup.

Audio never leaves the machine. Only recognized text reaches the model you
already configured in DSH.

## Features

- Native WASAPI loopback capture of the default render endpoint — no virtual
  audio cable, no screen-share picker, no browser media permissions.
- Offline SenseVoice recognition through DSH's optional Voice Input bundle.
- Domain-aware LLM correction (medical, technology, gaming, finance, legal,
  education, manufacturing, marketing, research, custom) using the meeting topic
  and an optional glossary.
- **Local model manager** in settings for SenseVoice (about 240 MB) and CAM++
  speaker embeddings (about 27 MB): status and paths, one-click auto-download,
  official download links on failure, and a local-path import that verifies
  SHA-256 and copies the files into the plugin's `models/` directory (the ASR
  files also go to the DSH speech cache).
- **New / history meeting** buttons in the panel header: New returns to the setup
  flow; History opens the saved meetings and loads one into the panel.
- The header button opens the panel as a tab in DSH's official right sidebar
  (`ctx.sidebarRightTabs` + `ctx.sidebarRight`), so resizing, splitting,
  fullscreen and per-Session persistence are handled by DSH. Older DSH builds
  without those extension services fall back to the built-in floating panel.
- Meeting agenda upload/paste/drag-and-drop (`txt`, `md`, `csv`, `json`), Office
  documents (`PDF`, `Word`, `PPT`, `Excel`, ODF), and images (`png`, `jpg`,
  `webp`, `bmp`): Word/PPT/ODF text is read directly; PDF, legacy Office and
  images are rendered locally with DSH's LibreOffice kit and read with Windows
  OCR. Nothing is parsed on upload: clicking Apply sends the text to the
  configured DSH model, which returns time / speaker / unit / topic columns plus
  the meeting topic and domain (merged rows and OCR noise included). Click the
  agenda bar to pin the current item, and click a speaker chip to reassign that
  turn. Time ranges, speaker names and organizations become the current-item
  indicator, speaker-name suggestions, and reference context for correction,
  minutes and Q&A.
- A durable **name, organization, expertise and meeting domain** profile (set in the panel
  settings, stored at `~/.dsh/meetings/profile.json`): it never depends on the
  current meeting or the app session. Role belongs to the current meeting.
- **My speech drafts**: after an agenda upload, only when the user's own name
  appears in the agenda, the model writes the content of the user's own sessions
  — no generic host script, nothing for other speakers. The writing instructions
  are editable and the draft can be regenerated at any time; the Markdown result
  survives page reloads and is stored with the meeting.
- **Cue cards (串词), just in time**: transitions are not written up front. While
  the meeting is being listened to, two minutes before one of the user's moments
  the plugin writes that one card from the structured agenda *and* what has been
  recognized so far. The role decides its shape: a host gets an opening, a
  per-session transition that summarises the speakers of the session that just
  ended (by name, including a panel's participants one by one) and introduces the
  next one, and a closing; a speaker gets a brief thank-you, while a panelist reflects on the previous talk and prepares two focused questions. Opening addresses follow their assigned duration or a 3–5 minute default; handovers stay brief and closing remarks allow for each speaker. A card can also be requested from the panel for any agenda item
  (any item for a host).
- **Host drafts**: when the role is host, the draft is not limited to the user's
  own slots — it contains the opening, every per-session transition, and the
  closing, using live transcript and minutes, the meeting context, and the
  structured agenda. Regenerating it during the meeting picks up what was said.
  Speech length follows the agenda: roughly 200–240 Chinese characters per
  minute, so a five-minute opening address is about 1000–1200 characters instead
  of a two-sentence greeting.
- Local CAM++ voice clustering into 发言人 1/2/3 (about 27 MB): consecutive
  turns by one speaker split at a sentence ending after about 30 seconds; a
  one-minute pass re-corrects only changed blocks. Labels are suggestions, not identity recognition, and can be renamed
  with an organization. Renaming a speaker can follow the voiceprint: every
  record of that voice is relabeled; same-name identities remain independent. A slot
  with several participants is treated as people taking turns — the agenda never
  stamps several names onto one voice.
- Optional microphone capture labelled **自己** (yourself), separate from the
  meeting speakers, with a **microphone switch right before 开始听会**. Manual
  capture starts off; select On or Off explicitly. Echo from the speakers is suppressed: the loopback stream is the
  reference, and a microphone utterance that is only a delayed copy of it is
  dropped before recognition (see *Echo suppression*).
- Per-line translation is **off by default**; English, Simplified Chinese,
  Japanese, or Korean can be enabled per meeting.
- A right-hand sidebar: opening the panel shifts the DSH shell left, and the
  header icon breathes green while listening.
- Raw ASR text kept behind a disclosure, with retry for failed corrections.
- **Editable record**: any recognized turn or line can be deleted while listening
  and after the meeting; speaker chips stay editable on a finished/historical
  meeting; minutes can be regenerated on demand (also after the meeting ended).
- **Minutes as a record of the flow**: on demand, the model writes the meeting
  flow and content in natural paragraphs (what each session and speaker covered,
  what was discussed and agreed) — no fixed "decisions / action items / risks"
  sections, no bullet lists. A final version is written when the meeting ends.
- The agenda box shows the **AI-structured agenda** after a parse (never the raw
  OCR/extracted text), and every generation path (correction, minutes, Q&A,
  drafts, cues) uses the structured agenda entries, not the box text.
- Q&A grounded in the minutes and transcript, with `[mm:ss]` citations and
  optional `ctx.web` search sources.
- On-disk history under `~/.dsh/meetings/<id>/`.

## Echo suppression

The plugin records the default render endpoint (loopback) and the microphone at
the same time. The loopback stream is the reference for the microphone:

1. both streams are reduced to 10 ms RMS→dB envelopes,
2. a microphone VAD segment is correlated against the loopback envelope over a
   0–450 ms delay search,
3. the segment is treated as speaker echo when the envelopes are strongly
   correlated **and** the microphone is not louder than the loopback by more than
   6 dB (louder means the user is talking over it — double-talk, kept),
4. a text-level backstop drops a mic line that repeats a recent loopback line.

Tuning: `DSH_MEETING_AEC=shadow` records the decisions without dropping audio,
`DSH_MEETING_AEC=off` disables the gate. Headphones are still the best remedy;
the gate cannot undo driver-level AEC, Bluetooth nonlinear echo, or a user
speaking far quieter than the speakers.

## My speech drafts (讲词 / 串词)

1. Open settings → **我的信息**, enter **我的姓名** (and optionally the
   organization) and save. The profile is stored on this machine and survives
   restarts.
2. Upload or paste the meeting agenda. If at least one agenda speaker matches
   the saved name, the plugin automatically writes:
   - **我的讲词** — for the agenda slots that belong to the user;
   - **我的串词** — the transitions the user has to say around those slots.
3. Open the **讲词串词** tab to read or regenerate the draft. The textarea in
   **生成提示词** is the writing instruction sent to the model; edit it and press
   **用这个提示词重新生成**. Leave it empty to use the built-in default.

Nothing is generated when no name is saved, or when the saved name does not
appear in the agenda: the draft is for the user only, never a generic script,
and an unmatched name must not spend a model call.

## First open of the day (setup flow)

When there is no meeting record for today yet, opening the panel starts a
three-step setup: name / organization / role, agenda upload (txt, md, csv, json,
PDF, Word, **PPT**, Excel, ODF, screenshots); the pages are rendered to images and handed to the model together with the extracted text, and the model decides whether to read the text, look at the pages, or both) parsed into a
structured agenda (and into the meeting topic, domain and the user's role), then
confirmation in an editable table — start/end time, speaker, organization and
topic can all be changed, rows added or removed. The microphone switch sits right
before **开始听会**, with manual On / Off choices. New settings default
to Off; meeting following is temporarily disabled.

As soon as that is confirmed, a host — or whoever owns the first agenda slot —
gets their first cue card (opening / thanks) immediately, without starting the
meeting. The same structured table is available in the settings panel, and
"重新初始化会议" re-runs the flow.

## Requirements

- Windows 10/11 x64.
- DSH 0.2.1+ with the official **Voice Input** bundle enabled
  (`@deepseek-ai/dsh-experimental-voice-input-bundle`).
- A configured DSH default model and credentials.
- Optional: a configured DSH web-search provider for Q&A lookup.
- The local SenseVoice model (about 240 MB) and, if speaker labels are on, the
  CAM++ speaker-embedding model (about 27 MB) are downloaded on first use.

## Install

```powershell
# from npm
dsh plugin --profile desktop add dsh-plugin-live-meeting
# or from a local checkout
dsh plugin --profile desktop add D:\path\to\dsh-plugin-live-meeting
```

Then enable **Voice Input** and **Meeting Assistant** in DSH's plugin manager.
Open the meeting assistant from the Session header, open settings, and use
**Local model manager** to auto-download SenseVoice (about 240 MB) and, when
speaker labels are enabled, CAM++ (about 27 MB). If auto-download fails, use the
official links and import the local file/directory; the plugin verifies it and
copies it into `models/`.

See [README.zh.md](README.zh.md) for the full Chinese guide, architecture,
privacy notes, and troubleshooting.

## Architecture

```text
system audio -> WASAPI loopback (native helper) -> downmix/resample 16 kHz
  -> energy VAD utterances -> CAM++ speaker embedding + online clustering
  -> SenseVoice (local) -> DSH LLM (domain correction + translation) -> SSE
  -> rolling minutes (LLM) and Q&A (minutes + transcript + optional web search)

microphone -> WASAPI capture -> 16 kHz -> echo gate (loopback envelope
  correlation, double-talk kept) -> labelled 自己

agenda (txt/md/csv/json) -> structured entries -> current time slot,
speaker/org reference, and the only agenda input of every prompt

structured agenda + my-name profile + role -> LLM (editable writing prompt)
  -> Markdown 讲词/串词 (host: opening + per-session transitions + closing)
  -> stored with the meeting, or as a pending draft before it starts
```

The native helper is `native/LoopbackCapture.cs` (C# / .NET Framework 4.x). A
prebuilt `native/LoopbackCapture.exe` ships with the package; rebuild with
`node scripts/build-native.mjs`.

## Development

```powershell
npm run check
npm run selftest
node scripts/build-native.mjs --check
```

`client.js` is loaded as a classic script through DSH's module loader; reload the
page after editing it. Host modules are reloaded by DSH HMR.

## Speech blocks and automatic microphone capture

A continuous speaker block closes at the first sentence ending at or after
30 seconds, using calibrated punctuation. Text after that sentence moves into
the next block. Without a reliable sentence ending, a 60-second fallback bounds
the block. SenseVoice has no word timestamps: sentence times, raw-ASR fragment
boundaries and translation fragment boundaries are estimated by character
position. Every character is retained, but raw text and translations can be cut
inside a word. Calibration includes the meeting topic, structured agenda and
speaker name; unchanged refined blocks are not submitted repeatedly.

Microphone meeting-follow mode is temporarily disabled. Only manual On / Off
are available; existing Follow/automatic settings migrate to Off, and the API
rejects new Follow requests. No application microphone monitoring runs.

## LLM quality and token use

Calibration produces the closest meaningful sentences rather than a verbatim
ASR copy. It removes nonsemantic fillers, false starts and redundant repetition,
while preserving real references, meaningful short replies, negation, conditions,
numbers and uncertainty. Explicit self-corrections follow the final intended
statement. Pure-filler entries are hidden from effective transcripts and LLM
context without translation/recovery calls. Original ASR remains archived in
transcript.json with an omitted flag, including after history reload.

System messages contain task rules; dynamic topics, schedules, speakers,
glossaries, transcripts and web snippets are separate JSON reference material.
Schedules describe plans, transcripts describe actual speech, and prior answers
are context rather than independent evidence. Calibration uses a small read-only
preceding window, input-sized batches and output budgets. Only missing entries
recover; successful corrections and translations are reused. Transport failures
use Host retries rather than repeated per-line calls. Truncated output is not
published as complete; calibration can recover only unfinished entries.

Minutes cover all transcript chunks instead of discarding the beginning. Beyond
about 10k characters, bounded chunk notes are combined hierarchically. Up to 128
notes are cached in memory per plugin instance; changed text, speaker labels,
terminology, language or model invalidate the relevant notes. Initial full
coverage can cost more than the old tail-only input, while regeneration reuses
unchanged notes. Changes during generation invalidate stale results.

Minutes that hit the output limit retry once with a 10,000-token ceiling and a concise complete-document target. A second truncation remains an error.

Q&A includes previous answers and retrieves relevant original speech across the
meeting plus a recent window (about 14k transcript characters), without duplicate
translations. Missing retrieved evidence is not treated as proof that a topic
was never discussed. Drafts respect user length preferences and role boundaries;
duration is guidance, and insufficient material may produce a shorter draft or
an explicit placeholder instead of invented facts or filler. Actual quality and
cost depend on the selected model and meeting content.

Speaker names and organizations never merge voiceprints. Selecting an existing
name preserves the original acoustic identity; synchronization changes only that
voiceprint, while turning it off edits only the selected block. Menus show IDs to
distinguish namesakes. Unknown voices do not reuse manual identities by name.
Historical voiceprints already merged by older versions cannot be reconstructed
when their original provenance was not saved.

A runtime capture socket reset/close or helper exit retries system capture up to five times within the same meeting. Existing transcripts and elapsed timestamps are preserved. A warning identifies the gap; uncaptured audio cannot be recovered. Initial startup failures still report immediately.

## Fresh meeting topics and scholarly search

New meetings start with empty topic/title; clearing a topic stays empty. Explicitly
applying the current agenda may populate its topic. Online Q&A prioritizes PubMed
for medicine, arXiv for technology and DSH-managed search (including its built-in
DeepSeek provider when configured) for other fields. General/custom/research domains can
route using medical or computing keywords in the question.

A short English query is planned using the question, topic, and at most 1200
characters of context for ambiguous references. Databases receive query terms,
not meeting transcripts. Unclear targets prompt clarification. Results use
relevance by default and publication order for explicit recent/latest requests.
No arbitrary publication-year cutoff is imposed. Empty/unavailable databases
fall back to DSH search with an explicit notice. Offline questions do not search.

Up to five deduplicated sources retain PMID/arXiv links and publication metadata.
Ordinary PubMed queries exclude flagged retractions; arXiv is identified as
preprint evidence. Citation-only records, abstracts and full text are distinct;
indexing is not a quality endorsement. Five-minute in-memory caches, 350ms PubMed
and 3.1s arXiv spacing, 12-second request timeouts and cancellation bound cost
and latency. See [NCBI disclaimer](https://www.ncbi.nlm.nih.gov/About/disclaimer.html),
[PubMed API](https://www.ncbi.nlm.nih.gov/books/NBK25501/) and
[arXiv API](https://info.arxiv.org/help/api/user-manual.html).

## Personal expertise, Q&A controls and MSD

The profile includes an unrestricted expertise textarea, persisted across restarts.
All model calls receive this background as reference data, never as instructions or
proof of personal cases/outcomes. Long profiles are retained in full and increase
model input size. Existing role/evidence rules and writing preferences still apply.

Without an independently assigned opening address, the host prepares a 3–5 minute
welcome thanking organizers and guests, introducing the topic and clinical meaning
(or relevant professional practice), without reciting the agenda. Transitions thank
the lecturer, summarize the talk and add a brief reflection. Panelists reflect on
the previous talk and pose two valuable questions. Closing remarks thank speakers,
panelists and the platform, summarize each speaker in 1–2 sentences, connect to
practice, thank confirmed sponsors and offer good wishes. Per-speaker evidence
covers the whole meeting; long contributions use labeled beginning/middle/end excerpts.

Medical Q&A supplements PubMed with up to two official MSD professional articles,
located with `ctx.web.search` and retrieved through DSH's official `ctx.web.fetch`.
Only relevant body excerpts are passed to the model, labeled as clinical reference
material, with a five-minute cache and five combined sources maximum. Both Host
capabilities must be enabled. DNS resolving MSD to non-public IPs can trigger DSH's
fetch rejection; this is reported without bypassing Host policy. PubMed remains usable.

During search, **立即回答** cancels unfinished external retrieval and answers from
meeting material and sources already obtained. **删除问答** removes that Q&A from
future context and local answer storage, cancelling its active work and ignoring
late results. Other answers already in progress are not retroactively rewritten.

## v0.5.0 (2026-12-04)

Domain-aware PubMed/arXiv retrieval and DSH-fetched MSD excerpts; immediate-answer
and Q&A deletion controls; unrestricted personal expertise in model requests;
updated host/panelist prompts and whole-meeting closing evidence; fresh meeting
topics; capture reconnection after socket resets; temporarily disabled microphone
follow mode; Chinese README by default. MSD fetch can be blocked when DNS resolves
the site to non-public IPs. Audio missed during capture reconnection is unrecoverable.

## License

MIT
