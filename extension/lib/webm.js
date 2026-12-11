// A minimal WebM writer for one VP8 video track. It writes Duration, a SeekHead and Cues,
// so the clip plays and seeks in browsers. Frames: [{ data: Uint8Array, timestamp: µs, key: bool }].

const ID = {
  EBML: 0x1a45dfa3, EBMLVersion: 0x4286, EBMLReadVersion: 0x42f7, EBMLMaxIDLength: 0x42f2,
  EBMLMaxSizeLength: 0x42f3, DocType: 0x4282, DocTypeVersion: 0x4287, DocTypeReadVersion: 0x4285,
  Segment: 0x18538067, SeekHead: 0x114d9b74, Seek: 0x4dbb, SeekID: 0x53ab, SeekPosition: 0x53ac,
  Info: 0x1549a966, TimecodeScale: 0x2ad7b1, Duration: 0x4489, MuxingApp: 0x4d80, WritingApp: 0x5741,
  Tracks: 0x1654ae6b, TrackEntry: 0xae, TrackNumber: 0xd7, TrackUID: 0x73c5, TrackType: 0x83,
  CodecID: 0x86, Video: 0xe0, PixelWidth: 0xb0, PixelHeight: 0xba,
  Cluster: 0x1f43b675, Timecode: 0xe7, SimpleBlock: 0xa3,
  Cues: 0x1c53bb6b, CuePoint: 0xbb, CueTime: 0xb3, CueTrackPositions: 0xb7, CueTrack: 0xf7,
  CueClusterPosition: 0xf1,
};

function idBytes(id) {
  const bytes = [];
  for (let v = id; v > 0; v = Math.floor(v / 256)) bytes.unshift(v % 256);
  return Uint8Array.from(bytes);
}

// EBML variable-length size. The all-ones value of each length means "unknown", so stay below it.
function sizeBytes(n) {
  let length = 1;
  while (length < 8 && n >= 2 ** (7 * length) - 1) length++;
  const out = new Uint8Array(length);
  for (let i = length - 1, v = n; i >= 0; i--, v = Math.floor(v / 256)) out[i] = v % 256;
  out[0] |= 1 << (8 - length);
  return out;
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const element = (id, payload) => concat([idBytes(id), sizeBytes(payload.length), payload]);
const master = (id, children) => element(id, concat(children));
const text = (id, value) => element(id, new TextEncoder().encode(value));

function uint(id, value, width) {
  let length = width || 1;
  if (!width) while (length < 8 && value >= 2 ** (8 * length)) length++;
  const bytes = new Uint8Array(length);
  for (let i = length - 1, v = value; i >= 0; i--, v = Math.floor(v / 256)) bytes[i] = v % 256;
  return element(id, bytes);
}

function float(id, value) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setFloat64(0, value);
  return element(id, bytes);
}

export function muxWebM({ frames, width, height, codecId = 'V_VP8' }) {
  if (!frames.length) throw new Error('No frames to write');
  const start = frames[0].timestamp;
  const ms = (frame) => Math.max(0, Math.round((frame.timestamp - start) / 1000));
  const last = ms(frames[frames.length - 1]);
  const frameMs = frames.length > 1 ? Math.max(1, Math.round(last / (frames.length - 1))) : 66;

  const header = master(ID.EBML, [
    uint(ID.EBMLVersion, 1), uint(ID.EBMLReadVersion, 1), uint(ID.EBMLMaxIDLength, 4),
    uint(ID.EBMLMaxSizeLength, 8), text(ID.DocType, 'webm'), uint(ID.DocTypeVersion, 2),
    uint(ID.DocTypeReadVersion, 2),
  ]);
  const info = master(ID.Info, [
    uint(ID.TimecodeScale, 1_000_000), // timecodes in milliseconds
    float(ID.Duration, last + frameMs),
    text(ID.MuxingApp, 'Quick Bug'),
    text(ID.WritingApp, 'Quick Bug'),
  ]);
  const tracks = master(ID.Tracks, [
    master(ID.TrackEntry, [
      uint(ID.TrackNumber, 1), uint(ID.TrackUID, 1), uint(ID.TrackType, 1), text(ID.CodecID, codecId),
      master(ID.Video, [uint(ID.PixelWidth, width), uint(ID.PixelHeight, height)]),
    ]),
  ]);

  // A new cluster at every key frame, and at least every 30 s so block offsets fit in 16 bits.
  const clusters = [];
  let cluster = null;
  for (const frame of frames) {
    const t = ms(frame);
    if (!cluster || frame.key || t - cluster.time > 30_000) {
      cluster = { time: t, key: frame.key, blocks: [] };
      clusters.push(cluster);
    }
    const relative = t - cluster.time;
    const head = Uint8Array.of(0x81, (relative >> 8) & 0xff, relative & 0xff, frame.key ? 0x80 : 0x00);
    cluster.blocks.push(element(ID.SimpleBlock, concat([head, frame.data])));
  }
  const clusterBytes = clusters.map((c) => master(ID.Cluster, [uint(ID.Timecode, c.time), ...c.blocks]));

  // Segment layout: SeekHead, Info, Tracks, Clusters..., Cues. Positions count from the segment's data.
  const seekEntry = (id, position) => master(ID.Seek, [element(ID.SeekID, idBytes(id)), uint(ID.SeekPosition, position, 8)]);
  const seekHead = (at) => master(ID.SeekHead, [seekEntry(ID.Info, at.info), seekEntry(ID.Tracks, at.tracks), seekEntry(ID.Cues, at.cues)]);
  const at = { info: seekHead({ info: 0, tracks: 0, cues: 0 }).length };
  at.tracks = at.info + info.length;
  let offset = at.tracks + tracks.length;
  const cuePoints = [];
  clusters.forEach((c, i) => {
    if (c.key) {
      cuePoints.push(master(ID.CuePoint, [
        uint(ID.CueTime, c.time),
        master(ID.CueTrackPositions, [uint(ID.CueTrack, 1), uint(ID.CueClusterPosition, offset)]),
      ]));
    }
    offset += clusterBytes[i].length;
  });
  at.cues = offset;

  const segment = master(ID.Segment, [seekHead(at), info, tracks, ...clusterBytes, master(ID.Cues, cuePoints)]);
  return new Blob([header, segment], { type: 'video/webm' });
}
