// Instant replay: encodes a video stream as it plays and keeps only the most recent ~30 seconds.
import { muxWebM } from './webm.js';

const FPS = 15;
const KEY_FRAME_EVERY_US = 2_000_000;
const MAX_SIDE = 1280;

export class ReplayBuffer {
  constructor({ seconds = 30 } = {}) {
    this.keepUs = seconds * 1_000_000;
    this.onended = null;
    this.reset();
  }

  reset() {
    this.running = false;
    this.frames = [];
    this.encoder = null;
    this.reader = null;
    this.stream = null;
    this.lastKeyUs = -Infinity;
    this.lastFrameUs = -Infinity;
  }

  start(stream) {
    this.stop();
    const track = stream.getVideoTracks()[0];
    if (!track) throw new Error('The stream has no video');
    this.stream = stream;
    this.running = true;
    this.reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    track.addEventListener('ended', () => {
      if (this.stream !== stream) return; // an older stream
      this.stop();
      this.onended?.();
    });
    this.pump();
  }

  async pump() {
    const reader = this.reader;
    try {
      while (this.running && reader === this.reader) {
        const { value: frame, done } = await reader.read();
        if (done) break;
        try {
          this.encode(frame);
        } finally {
          frame.close();
        }
      }
    } catch {
      // the stream stopped
    }
  }

  encode(frame) {
    const ts = frame.timestamp;
    if (ts - this.lastFrameUs < (1_000_000 / FPS) * 0.8) return; // keep to ~15 fps
    this.lastFrameUs = ts;
    if (!this.encoder) this.setup(frame);
    if (this.encoder.encodeQueueSize > 4) return; // the encoder is behind: drop this frame

    // Draw into a fixed-size canvas so the video size never changes, even if the window does.
    const { ctx, width, height } = this;
    const scale = Math.min(width / frame.displayWidth, height / frame.displayHeight);
    const w = frame.displayWidth * scale;
    const h = frame.displayHeight * scale;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(frame, (width - w) / 2, (height - h) / 2, w, h);

    const key = ts - this.lastKeyUs >= KEY_FRAME_EVERY_US;
    if (key) this.lastKeyUs = ts;
    const out = new VideoFrame(this.canvas, { timestamp: ts });
    this.encoder.encode(out, { keyFrame: key });
    out.close();
  }

  setup(frame) {
    const scale = Math.min(1, MAX_SIDE / frame.displayWidth, MAX_SIDE / frame.displayHeight);
    this.width = Math.max(2, Math.round((frame.displayWidth * scale) / 2) * 2);
    this.height = Math.max(2, Math.round((frame.displayHeight * scale) / 2) * 2);
    this.canvas = new OffscreenCanvas(this.width, this.height);
    this.ctx = this.canvas.getContext('2d', { alpha: false });
    this.encoder = new VideoEncoder({
      output: (chunk) => {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        this.frames.push({ data, timestamp: chunk.timestamp, key: chunk.type === 'key' });
        this.prune();
      },
      error: (error) => {
        console.warn('Quick Bug: replay encoder stopped', error);
        this.stop();
        this.onended?.();
      },
    });
    this.encoder.configure({
      codec: 'vp8',
      width: this.width,
      height: this.height,
      bitrate: 1_200_000,
      framerate: FPS,
      latencyMode: 'realtime',
    });
  }

  // Drop everything older than the window, but keep the key frame the window starts from.
  prune() {
    const cutoff = this.frames[this.frames.length - 1].timestamp - this.keepUs;
    let start = 0;
    for (let i = 0; i < this.frames.length && this.frames[i].timestamp <= cutoff; i++) {
      if (this.frames[i].key) start = i;
    }
    if (start > 0) this.frames.splice(0, start);
  }

  // The last ~30 seconds as a WebM file, or null if nothing was recorded yet.
  snapshot() {
    const first = this.frames.findIndex((f) => f.key);
    if (first < 0) return null;
    const frames = this.frames.slice(first);
    const seconds = Math.max(1, Math.round((frames[frames.length - 1].timestamp - frames[0].timestamp) / 1_000_000));
    return { blob: muxWebM({ frames, width: this.width, height: this.height }), seconds };
  }

  stop() {
    this.running = false;
    try { this.reader?.cancel(); } catch { /* already closed */ }
    try { if (this.encoder && this.encoder.state !== 'closed') this.encoder.close(); } catch { /* already closed */ }
    this.stream?.getTracks().forEach((track) => track.stop());
    this.reset();
  }
}
