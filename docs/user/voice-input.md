# Voice input

Dictate into a draft in any agent thread. Stop with the microphone button to
**review and edit the transcript** before you send it. Pressing **Send** while
recording queues the message for submission as soon as transcription finishes.
You can also dictate citation comments, diff and file annotations, PR comments
and desktop browser annotations.

## Choose where audio goes

On **web and desktop**, choose **Settings → Voice → Transcribe with** before
recording. On **iOS and Android**, dictation starts on the phone by default.
Use **Settings → Voice → Transcribe on** to change it.

If you use Wispr Flow or system dictation on web or desktop, choose **Off**
under **Transcribe with**. Focus the composer and use your usual shortcut.
Your dictation app handles the audio and inserts the text into your draft.

- **On this Mac (Apple Speech)** runs locally in the macOS 26+ desktop app.
  Apple handles silence filtering. Filler removal is unavailable and dictionary
  entries apply only when transcript cleanup is enabled.
- **This device** on mobile needs iOS 26+ or Android 12+ with compatible Google
  speech services. A speech model may download before the first offline use.
  Keep p0code open while dictating on Android.
- **A connected environment** transcribes locally on the host and discards the
  audio. If that host disconnects, p0code never substitutes another one.
- **Cloud dictation** sends finished recordings through the environment you
  choose. Pick the environment and provider, then confirm the setup. On mobile,
  open **Cloud providers** under that environment.

## Cloud dictation and playback

You can use a speech provider with any coding agent. Select dictation and
[Read aloud](./composer.md#read-replies-aloud) independently in **Settings → Voice**.
Choosing a voice leaves your microphone destination unchanged.

| Provider                                                | Dictate into a draft         | Read a reply aloud              |
| ------------------------------------------------------- | ---------------------------- | ------------------------------- |
| OpenAI                                                  | Yes                          | No                              |
| xAI                                                     | Grok Voice Transcribe        | Grok TTS                        |
| ElevenLabs                                              | Yes                          | Yes                             |
| OpenRouter                                              | Choose a transcription model | Choose a speech model and voice |
| [Mistral Voxtral](https://docs.mistral.ai/studio/audio) | Yes                          | Choose from 14 preset voices    |

Save an API key or [secret reference](./secrets.md) on the environment. Both
features share that provider’s key. The provider may bill dictation, playback
and voice previews against its API quota, independently of the coding agent’s
subscription. Removing a shared key affects everyone using it on that host.

After you stop dictating, the provider receives the recording and can receive
language and vocabulary hints, including project names. OpenRouter receives no
vocabulary hints. It selects a backend for the chosen model. p0code requests
zero data retention, though your account may allow safety retention. You can
use **Sign in with OpenRouter** in place of pasting a key.

## Local transcription models

In **Settings → Voice → Transcription**, filter by language, download a model
and select **Use model**. **Unload now** in **Advanced** (on mobile, **Settings →
Voice → Model memory**) frees the idle model from memory and keeps it available
for your next recording.

If another app already downloaded one of these models, you don’t need a second copy.
**Download** first looks in Handy’s model folder and the Hugging Face cache on that
environment and uses a copy it finds there instead of downloading. For a copy anywhere
else, on web or desktop, paste the path of the model file or its folder under the model
list and choose **Use existing**. The path is on the environment
that transcribes, not on the device you are using. p0code checks that the file is exactly a
model from its list and then uses it in place. Removing the model in p0code leaves your file
alone; if the other app deletes it, download or link the model again. Files in another
format, such as Core ML, ONNX, or MLX builds of the same model, can’t be used.

**Advanced** controls GPU or CPU use and when an idle model is unloaded. With hardware set to
**Auto**, a recording that fails on the GPU is retried once on that same
environment's CPU; a GPU you picked yourself reports the error instead. Nothing
is ever retried on another environment. Models marked **Live preview** show
text while you speak. On web and desktop, turn off **Advanced → Streaming transcription**
to transcribe with the same model after stopping instead. This may help when live
transcription falls behind. The preference is saved on this device and only applies
to models that support native streaming. Other models can process long recordings in chunks at pauses
while you record; models with built-in long-form support transcribe when you stop.

### TinyASR

For lightweight CPU dictation, search **TinyASR** under **Settings → Voice →
Transcription**. Download the pack for your language and choose **Use model**.
For English, choose **TinyASR · English, Russian, Ukrainian**. For Mandarin,
choose **TinyASR · Chinese** and select Traditional or Simplified Chinese as the
transcription language. Choose one language per recording. **Auto** uses the
pack's default language.

The first installation or linked pack also fetches about 3 MB for the shared
recognizer and silence detector. After setup, recognition and live previews run
offline on the selected environment. Choose your own machine to keep audio on
it. TinyASR always uses its own silence detection and the CPU, even if you have
selected a GPU for other models. It does not translate recordings.

The [Telegram model packs](https://huggingface.co/TelegramMessenger/TinyASR)
and [TinyASR runtime](https://github.com/dkaraush/tinyasr) are optional downloads
under GPL-3.0-or-later. The included Silero VAD model uses the MIT license.

## Dictate

Press the microphone in the composer, or `mod+shift+d` (`mod` is Command on
macOS and Ctrl elsewhere). Press again, or the check mark, to finish; `Esc`
discards the recording and leaves your draft unchanged. Recordings last up to
five minutes. Text is inserted at the cursor or replaces the selection you had
when recording started, and the editor is read-only while dictation runs.
Changes that reach the draft meanwhile, such as a cited message, are kept;
the text then goes after your selection instead of replacing it.
A file or thread you paste or drop in meanwhile can be removed by focusing its
chip and pressing Backspace or Delete.

Pressing Send while dictating finishes the recording and sends the draft once
the transcript has been inserted. Cancelling also cancels that queued send. In
the other editors, Save, Comment, Reply, Submit review, or Attach works the
same way, and the shortcut targets the editor that has focus, or the composer
when none does. In the desktop browser's annotation editor, the microphone and
the shortcut work while the page has focus; the page you are annotating never
sees the recording, which runs in p0code itself.

**Dictation shortcut** in Voice settings picks how the keybinding behaves:
**Auto** tap-toggles or records while held, **Hold** records only while the keys
are down, and **Toggle** always needs a second press. Change the chord itself in
[Keybindings settings](./keybindings.md).

## Improve recognition

- **Language** picks what you speak. **Auto** lets a multilingual model detect
  it. Models that translate offer **Translate to English**.
- **Dictionary** holds names and terms the model should get right. Add an alias
  under a term when transcription keeps producing a particular misspelling.
  Your dictionary is saved on this device. The name of the project you dictate
  in is sent along as a hint.
- **Project dictionary** is vocabulary saved with a project on its environment,
  so everyone who dictates in that project gets the same spellings. Pick the
  project at the top of Settings to edit it; with an environment selected, the
  entries apply to every project there. Project spellings win when they overlap
  your personal dictionary. Each recording carries up to 100 entries from the
  two combined.
- **Silence filtering** is on by default for local models. Your chosen environment skips non-speech
  audio before transcription. Turn it off to keep those sections. Filtering happens
  after upload: it does not grant permission to send audio or reduce how much is sent.
- **Remove filler words** drops hesitation sounds from finished transcripts.

Language and these preferences travel with each recording to the chosen
environment; nothing else about the project is sent.

## Clean up transcripts

**Transcript cleanup** is a separate choice and is off by default. When on, the
finished transcript and up to 1,024 characters each from before, inside, and
after your selection are sent to the cleanup model on the draft's environment,
which fixes punctuation, numbers, and spoken corrections such as "make it 42,
sorry, 24". Depending on the model, that can involve an external service. Audio is never
sent to it. Use the built-in instructions or write your own, press **Skip**
while cleanup runs to insert the raw transcript, and if cleanup fails the raw
transcript is inserted.

Cleanup uses the environment's text generation model unless you pick a
**Cleanup model** for that environment, for example a cheaper or faster one.
It can be a text generator instead of a coding agent; see
[text generation models](./text-generation.md).

If cleanup misses the way you correct yourself, set a **Correction cue**: the
word or phrase you say to flag a correction, such as "scratch that". Cleanup
applies the correction only where the context shows one and drops the cue, and
the model hears the cue as a dictionary hint.

## Test and troubleshoot

In **Settings → Voice**, voice input uses the first connected microphone in the
**Microphone** list. A microphone joins the list below System default the first
time it is seen, so nothing changes until you move it up. If a preferred
microphone is unplugged, the next connected one is used.

**Test microphone** records from that microphone for up to ten seconds and
plays it back in your browser; the audio stays on this device and is never transcribed, so silent playback
points at the microphone. **Test model** on the selected model shows a transcript using the
same environment, language, and dictionary as the composer, but skips transcript
cleanup even when it is on, so you see what the model heard. Browser recording
needs HTTPS or localhost and microphone permission; for a remote server over
plain HTTP, use the desktop app.
