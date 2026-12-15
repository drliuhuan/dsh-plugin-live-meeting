# dsh-plugin-live-meeting

[简体中文](README.md)

A meeting assistant for DeepSeek Harness (DSH): local transcription of system audio, context-aware correction, minutes, Q&A, and speech drafts. Windows 10/11 x64 only.

> **Important: meeting-follow mode is not implemented. You must toggle the plugin microphone manually.**
>
> The plugin does not follow meeting apps' mute/unmute or meeting start/end state. Its microphone is off by default: turn it on to record yourself, and off when you no longer need it.
>
> **The meeting app and plugin microphone switches are independent.** Muting in the meeting app does not stop the plugin recording your microphone. Unmuting in the meeting app does not start the plugin recording it.

## Install

Install and enable this plugin and the official **Voice Input** bundle in DSH's plugin manager. Alternatively:

```powershell
dsh plugin --profile desktop add dsh-plugin-live-meeting
```

Requires DSH 0.2.0 or later (`engines.dsh: >=0.2.0-0`; verified with 0.3.0-rc.2).

Configure DSH's default model and account, then open **会议助手** from the session header.

## Get started

1. Download SenseVoice (about 240 MB) in **本地模型管理**. For speaker separation, also download CAM++ (about 27 MB). Follow the import instructions if downloads fail.
2. Enter your name, organization and expertise, and select your role for this meeting. Optionally import an agenda, apply it, and check the topic, speakers and times. New meeting topics start empty.
3. Check the selected playback device and click **开始听会**. **Manually enable the plugin microphone to record yourself, and disable it when not needed. Headphones are recommended.**
4. Read transcripts, generate minutes, ask AI, or view speech drafts. Open **历史会议** to revisit saved records.

## Features

- Local transcription, context-aware text correction and optional translation.
- Voice-based speaker labels, manual renaming and transcript correction/deletion. Different voices remain independent even with identical names.
- Minutes and Q&A from meeting content; delete Q&A or use **立即回答** to skip unfinished retrieval.
- PubMed and MSD professional references for medicine, arXiv for technology, and DSH search for other fields. Relevant online services must be enabled.
- Role-aware openings, handovers, discussion questions and closing remarks using personal expertise, the agenda and actual meeting material. Writing preferences are editable.

## Limitations and data

- System capture includes other sounds playing through the selected device; stop unrelated music and videos.
- Recognition, speaker labels and AI output can be wrong. Check names, numbers, doses and professional conclusions.
- Capture retries after connection failures, but missed audio cannot be recovered.
- DSH may reject MSD retrieval due to network or DNS settings. The UI reports this; existing material remains usable.
- Audio is processed locally. Transcripts, agenda and personal expertise are sent to the configured DSH model. Online retrieval accesses external sources. Meeting records are stored locally.

Scroll up to view all turns. Speaker edits can apply to the selected turn and later turns with the same voiceprint. Q&A sends the full available transcript and shows its estimated token count above the input. The provider may reject requests that exceed its context limit.

Q&A preserves generated text and automatically continues after output truncation, using the full transcript on each request. Background refinement preserves existing transcripts and backs off after failures.

Agenda order suggests labels for new voiceprints. Refinement uses the preceding two turns, the agenda and voiceprint metadata, and relabels only when a clear handoff or self-introduction supports the proposed identity. Manual labels are preserved. Every meeting includes a staff speaker.

The meeting header shows total model tokens (K/M). Token counts appear below turns and individual transcript entries. Counts are estimated if the provider omits usage, and shared requests are apportioned across entries.

Manually entered names and organizations stay in the meeting picker. The header shows recorded input, output, and cache hit rate. The per-meeting `token-usage.json` retains the latest 1,000 model and refinement diagnostics. The debug endpoint exposes the most recent 100. Older missing counters cannot be recovered.

Q&A places the full transcript before changing material to improve DeepSeek implicit prefix reuse. The whole transcript is still sent. Actual cache hits depend on provider-reported usage. Per-purpose hit rates include only requests reporting cache counts, with coverage tracked separately.

Online Q&A retrieval is off by default. Enable it for an individual question before sending.

Ending a meeting clears context for the next meeting and preserves it in history. Agenda recognition extracts the organizer, undertaking organization, and sponsor. Hosts generate transitions throughout the meeting. The chair generates an address and a closing summary. Adjacent segments with close voiceprint scores favor the previous group.

## License

MIT
