export interface TinyAsrPaths {
  readonly pack: string;
  readonly runtime: string;
  readonly vad: string;
}

type TinyAsrExports = {
  memory: { buffer: ArrayBuffer };
  tinyasr_alloc(size: number): number;
  tinyasr_dealloc(pointer: number, size: number): void;
  tinyasr_load(
    pack: number,
    size: number,
    vad: number,
    vadSize: number,
    error: number,
    length: number,
  ): number;
  tinyasr_session_new(
    model: number,
    language: number,
    clock: number,
    beam: number,
    lowCpu: number,
    error: number,
    length: number,
  ): number;
  tinyasr_session_push(session: number, pcm: number, samples: number): number;
  tinyasr_session_finish(session: number): number;
  tinyasr_session_free(session: number): void;
};

type Word = { text: string; join?: boolean };
type RecognitionEvent =
  | { type: "commit"; words: Word[] }
  | { type: "partial"; open: Word[]; tail: Word[] }
  | { type: "eou" };

// Embedded in the isolated speech process. Only the clock is imported by the
// WebAssembly module. Its memory can grow on every allocation or decoder call.
export function createTinyAsr(api: TinyAsrExports, pack: Uint8Array, vad: Uint8Array) {
  function read(pointer: number) {
    if (!pointer) throw new Error("TinyASR returned no result.");
    const bytes = new Uint8Array(api.memory.buffer, pointer);
    const end = bytes.indexOf(0);
    if (end < 0) throw new Error("Invalid TinyASR string.");
    return new TextDecoder().decode(bytes.subarray(0, end));
  }
  function withBytes(bytes: Uint8Array, work: (pointer: number) => number) {
    const pointer = api.tinyasr_alloc(bytes.byteLength);
    if (!pointer) throw new Error("TinyASR allocation failed.");
    try {
      new Uint8Array(api.memory.buffer, pointer, bytes.byteLength).set(bytes);
      return work(pointer);
    } finally {
      api.tinyasr_dealloc(pointer, bytes.byteLength);
    }
  }
  function checked(work: (error: number) => number) {
    return withBytes(new Uint8Array(512), (error) => {
      const handle = work(error);
      if (!handle) throw new Error(read(error) || "TinyASR initialization failed.");
      return handle;
    });
  }
  const model = checked((error) =>
    withBytes(pack, (p) =>
      withBytes(vad, (v) => api.tinyasr_load(p, pack.length, v, vad.length, error, 512)),
    ),
  );
  let session = 0;
  let committed = "";
  let tentative = "";
  function reset() {
    if (session) api.tinyasr_session_free(session);
    session = 0;
    committed = tentative = "";
  }
  function begin(language: string) {
    reset();
    // Public language tags must be valid for Intl.DisplayNames.
    const codes: Record<string, string> = {
      nb: "no-Bokmål",
      nn: "no-Nynorsk",
      "sr-Latn": "sr_latn",
      "ku-Latn": "ku-Kurmanji",
      "ku-Arab": "ku-Sorani",
    };
    const bytes = new TextEncoder().encode((codes[language] ?? language) + "\0");
    session = checked((error) =>
      withBytes(bytes, (lang) => api.tinyasr_session_new(model, lang, 0, 0, 0, error, 512)),
    );
  }
  function append(text: string, words: Word[]) {
    for (const word of words) text += (text && !word.join ? " " : "") + word.text;
    return text;
  }
  function update(pointer: number) {
    const events: RecognitionEvent[] = JSON.parse(read(pointer));
    for (const event of events) {
      if (event.type === "commit") {
        committed = append(committed, event.words);
        tentative = "";
      } else if (event.type === "partial") {
        tentative = append(append(committed, event.open), event.tail).slice(committed.length);
      }
    }
  }
  function feed(pcm: Float32Array) {
    const before = committed;
    const partial = tentative;
    for (let offset = 0; offset < pcm.length; offset += 16000) {
      const chunk = pcm.subarray(offset, offset + 16000);
      const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      update(withBytes(bytes, (p) => api.tinyasr_session_push(session, p, chunk.length)));
    }
    return before === committed && partial === tentative ? null : { committed, tentative };
  }
  function finish() {
    try {
      update(api.tinyasr_session_finish(session));
      return committed.trim();
    } finally {
      reset();
    }
  }
  return { begin, feed, finish, reset };
}
