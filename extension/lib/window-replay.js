// Instant replay for Firefox. Firefox can't record a tab, so the recorder page records a window the
// person shares. MediaRecorder writes it in short pieces; each piece is a complete WebM that starts
// on a key frame. When a bug is filed, the frames of the last ~30 seconds are read back out of the
// pieces and written as one WebM, with the same writer Chrome's replay uses.
import { muxWebM } from './webm.js';

export class WindowReplay {
  constructor({ seconds = 30, pieceMs = 5_000 } = {}) {
    this.keepMs = seconds * 1000;
    this.pieceMs = pieceMs;
    this.onended = null;
    this.pieces = []; // { start: ms, chunks: Blob[], done: Promise, width, height }
    this.running = false;
    this.stream = null;
    this.current = null;
  }

  start(stream) {
    this.stop();
    const track = stream.getVideoTracks()[0];
    if (!track) throw new Error('The stream has no video');
    this.mimeType = ['video/webm;codecs=vp8', 'video/webm'].find((type) => MediaRecorder.isTypeSupported(type));
    if (!this.mimeType) throw new Error("This browser can't record WebM video");
    this.stream = stream;
    this.running = true;
    track.addEventListener('ended', () => {
      if (this.stream !== stream) return; // an older stream
      this.stop();
      this.onended?.();
    });
    this.nextPiece();
  }

  // Starts a new piece, then ends the one before it, so no moment falls between them. Pieces turn
  // over on MediaRecorder's own events, which Firefox doesn't slow down in a background tab the way
  // it slows timers.
  nextPiece() {
    const previous = this.current;
    const recorder = new MediaRecorder(this.stream, { mimeType: this.mimeType, videoBitsPerSecond: 2_000_000 });
    const piece = { start: performance.now(), chunks: [], recorder };
    piece.done = new Promise((resolve) => {
      recorder.onstop = resolve;
      recorder.onerror = resolve;
    });
    recorder.ondataavailable = (event) => {
      if (event.data.size) piece.chunks.push(event.data);
      if (this.current === piece && this.running && recorder.state === 'recording') this.nextPiece();
    };
    recorder.start(this.pieceMs);
    this.current = piece;
    this.pieces.push(piece);
    if (previous?.recorder.state === 'recording') previous.recorder.stop();
    this.prune();
  }

  // Keep the pieces that reach back to the start of the window, and no more.
  prune() {
    const cutoff = performance.now() - this.keepMs;
    while (this.pieces.length > 2 && this.pieces[1].start <= cutoff) this.pieces.shift();
  }

  // The last ~30 seconds as a WebM file, or null if nothing was recorded yet.
  async snapshot() {
    if (!this.running) return null;
    const now = performance.now();
    const pieces = this.pieces.slice();
    this.nextPiece(); // ends the piece being written, so its data is complete
    await Promise.all(pieces.map((p) => p.done));

    const frames = [];
    let width = 0;
    let height = 0;
    for (let i = 0; i < pieces.length; i++) {
      const parsed = readWebM(new Uint8Array(await new Blob(pieces[i].chunks).arrayBuffer()));
      if (parsed.width) ({ width, height } = parsed);
      const nextStart = pieces[i + 1]?.start ?? Infinity;
      const zero = parsed.frames[0]?.ms ?? 0; // a piece's clock may not start at 0
      for (const frame of parsed.frames) {
        const at = pieces[i].start + frame.ms - zero;
        if (at >= nextStart) break; // the next piece has this moment
        if (frames.length && at * 1000 <= frames[frames.length - 1].timestamp) continue;
        frames.push({ data: frame.data, timestamp: Math.round(at * 1000), key: frame.key });
      }
    }
    if (!frames.length || !width) return null;

    // Start on the last key frame at or before the cutoff, so the clip opens on a whole picture.
    const cutoffUs = (now - this.keepMs) * 1000;
    let first = frames.findIndex((f) => f.key);
    if (first < 0) return null;
    for (let i = first; i < frames.length && frames[i].timestamp <= cutoffUs; i++) if (frames[i].key) first = i;
    const kept = frames.slice(first);
    const seconds = Math.max(1, Math.round((kept[kept.length - 1].timestamp - kept[0].timestamp) / 1_000_000));
    return { blob: muxWebM({ frames: kept, width, height }), seconds };
  }

  stop() {
    this.running = false;
    for (const piece of this.pieces) {
      try {
        if (piece.recorder.state !== 'inactive') piece.recorder.stop();
      } catch {
        // already stopped
      }
    }
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.current = null;
    this.pieces = [];
  }
}

// ---------------------------------------------------------------- reading MediaRecorder's WebM

const SEGMENT = 0x18538067;
const CLUSTER = 0x1f43b675;
const CONTAINERS = new Set([SEGMENT, CLUSTER, 0x1549a966 /* Info */, 0x1654ae6b /* Tracks */, 0xae /* TrackEntry */, 0xe0 /* Video */, 0xa0 /* BlockGroup */]);
const TIMECODE_SCALE = 0x2ad7b1;
const CLUSTER_TIMECODE = 0xe7;
const SIMPLE_BLOCK = 0xa3;
const BLOCK = 0xa1;
const REFERENCE_BLOCK = 0xfb;
const PIXEL_WIDTH = 0xb0;
const PIXEL_HEIGHT = 0xba;

function readVint(bytes, pos, keepMarker) {
  const first = bytes[pos];
  let length = 1;
  while (length <= 8 && !(first & (0x80 >> (length - 1)))) length++;
  if (length > 8) throw new Error('bad EBML number');
  let value = keepMarker ? first : first & (0xff >> length);
  let allOnes = value === (0xff >> length);
  for (let i = 1; i < length; i++) {
    value = value * 256 + bytes[pos + i];
    if (bytes[pos + i] !== 0xff) allOnes = false;
  }
  return { value, length, unknown: !keepMarker && allOnes };
}

const readUint = (bytes, start, end) => {
  let value = 0;
  for (let i = start; i < end; i++) value = value * 256 + bytes[i];
  return value;
};

// Frames ({ data, ms, key }) and the picture size of one WebM file with a single video track.
// Walks the elements in order, stepping into containers, so "unknown size" segments and clusters
// (which MediaRecorder writes) need no special case.
export function readWebM(bytes) {
  const frames = [];
  let scale = 1_000_000; // ns per timecode unit
  let clusterTime = 0;
  let width = 0;
  let height = 0;
  let pos = 0;
  while (pos < bytes.length) {
    let id;
    let size;
    try {
      id = readVint(bytes, pos, true);
      size = readVint(bytes, pos + id.length, false);
    } catch {
      break;
    }
    const start = pos + id.length + size.length;
    const end = size.unknown ? bytes.length : Math.min(bytes.length, start + size.value);
    if (CONTAINERS.has(id.value)) {
      pos = start;
      continue;
    }
    if (id.value === TIMECODE_SCALE) scale = readUint(bytes, start, end);
    else if (id.value === CLUSTER_TIMECODE) clusterTime = readUint(bytes, start, end);
    else if (id.value === PIXEL_WIDTH) width = readUint(bytes, start, end);
    else if (id.value === PIXEL_HEIGHT) height = readUint(bytes, start, end);
    else if (id.value === REFERENCE_BLOCK) {
      if (frames.length) frames[frames.length - 1].key = false; // a Block that depends on another
    } else if ((id.value === SIMPLE_BLOCK || id.value === BLOCK) && end - start > 4) {
      const track = readVint(bytes, start, false);
      const head = start + track.length;
      const relative = (bytes[head] << 24 >> 16) | bytes[head + 1]; // signed 16-bit
      const flags = bytes[head + 2];
      if (!(flags & 0x06)) { // no lacing: one frame per block
        frames.push({
          data: bytes.slice(head + 3, end),
          ms: ((clusterTime + relative) * scale) / 1_000_000,
          key: id.value === SIMPLE_BLOCK ? Boolean(flags & 0x80) : true,
        });
      }
    }
    if (end <= pos) break;
    pos = end;
  }
  return { frames, width, height };
}
