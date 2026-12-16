# Live voice (lot 5): what it uses

Live voice adds **no** third-party code, library or model to the product.

| Part | What it uses | Licence |
|---|---|---|
| Reflexes (« stop », « pause », « continue », « annule ») | `System.Speech.Recognition` of Windows (desktop speech recognizer, closed grammar), through PowerShell | component of Windows / .NET Framework, no redistribution |
| Sentences | whisper.cpp and the `ggml-small-q5_1` model, already shipped and documented in `native/whisper/README.md` | MIT (code and model) |
| Reading answers aloud | `System.Speech.Synthesis` of Windows, with the voices installed in Windows | component of Windows, no redistribution |
| Voice activity detection, echo check, text for speech | `interface/script/voice-vad.js`, written for this repository | proprietary (this repository) |

Considered and not used:

- **Piper**: its usual phonemizer is espeak-ng, GPL-3.0, excluded from the product.
- **Silero VAD** (MIT code and weights): it would need an ONNX runtime in the page or a
  native module. An energy detector with a noise floor, plus the echo cancellation of the
  microphone, reached the « Validé quand » criterion in the measurements; Silero remains
  an option if real rooms show false starts.
- **whisper-server** (same MIT release as `whisper-cli`): loading the model costs
  188 ms of the 1.47 s a sentence took; shrinking whisper's audio window to the length
  of the utterance (`-ac`) saves far more (1.35 s down to about 0.6 s), with the binary
  already shipped.

Nothing goes over the network: the engines run on this PC, and no audio is written
anywhere but the temporary file whisper reads, deleted at once.
