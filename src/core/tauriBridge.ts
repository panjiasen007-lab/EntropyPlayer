import type {
  Backend,
  DeviceInfo,
  MqaInfo,
  OutputMode,
  PlaybackState,
  PlayMode,
  QualityTier,
  SignalPath,
  Snapshot,
  StageStatus,
  Track,
  TrackFormat,
  Transport,
} from './types';

/* ============================================================
Tauri 2 IPC 桥：snake_case 后端快照 → 前端领域模型
============================================================ */

interface TauriEvent<T> {
  payload: T;
}

interface TauriGlobal {
  core?: {
    invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  };
  invoke?<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  event?: {
    listen<T>(event: string, handler: (event: TauriEvent<T>) => void): Promise<() => void>;
  };
}

declare global {
  interface Window {
    __TAURI__?: TauriGlobal;
  }
}

export interface RawTrackFormat {
  container: string;
  codec: string;
  sample_rate: number;
  bit_depth: number;
  channels: number;
  is_dsd: boolean;
  dsd_rate: number | null;
  bitrate: number | null;
}

export interface RawTrack {
  id: string;
  path: string;
  cue_index: number | null;
  cue_start_ms?: number | null;
  cue_sheet?: string | null;
  title: string;
  artist: string;
  album: string;
  year?: number | null;
  genre?: string;
  duration_ms: number;
  format: RawTrackFormat;
  quality: string;
  is_mqa: boolean;
  mqa_fold: number | null;
  added_at?: number | null;
  lyrics_text?: string | null;
}

export interface RawSnapshot {
  schema: string;
  state: string;
  item: RawTrack | null;
  position_ms: number;
  duration_ms: number;
  volume_db: number;
  mode: string;
  gapless: {
    enabled: boolean;
    target_ms: number;
    fallback_active: boolean;
    last_gap_ms: number;
  };
  mqa: {
    detected: boolean;
    passthrough: boolean;
    fold: number | null;
    reason: string | null;
  };
  path: {
    stages: { name: string; status: string; detail: string }[];
    counters: {
      underrun: number;
      dropped_frames: number;
      resample_count: number;
      decode_errors: number;
      gain_db: number;
      last_gap_ms: number;
    };
  };
  queue: { index: number; track_id: string; title?: string; artist?: string; duration_ms?: number }[];
  queue_version: number;
  device: {
    backend: string;
    id: string;
    name: string;
    mode: string;
    transport: string;
    codec: string;
    bitrate_kbps: number;
    wireless_lossy: boolean;
    sample_rate: number;
    bit_depth: number;
    opened: boolean;
    last_error?: string;
    stream_active?: boolean;
  };
}

/** Tauri 注入 `window.__TAURI__` 时启用真实内核。 */
export function bridgeAvailable(): boolean {
  const bridge = window.__TAURI__;
  return !!(bridge && (bridge.core?.invoke || bridge.invoke));
}

/** 调用 Rust 命令；非 Tauri 环境抛出可读错误。 */
export async function invokeIpc<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const bridge = window.__TAURI__;
  const invoke = bridge?.core?.invoke ?? bridge?.invoke;
  if (!invoke) throw new Error('Tauri IPC 不可用');
  return invoke<T>(cmd, args);
}

/** 订阅后端事件（position_tick / snapshot）。 */
export async function listenIpc(
  event: string,
  handler: (payload: unknown) => void,
): Promise<() => void> {
  const listen = window.__TAURI__?.event?.listen;
  if (!listen) return () => {};
  return listen(event, (message) => handler(message.payload));
}

/** Tauri 事件 payload 可能是字符串或对象。 */
export function parsePayload<T>(payload: unknown): T | null {
  if (typeof payload === 'string') {
    try {
      return JSON.parse(payload) as T;
    } catch {
      return null;
    }
  }
  if (payload && typeof payload === 'object') return payload as T;
  return null;
}

/** 把后端 snake_case 曲目转换为前端 Track 模型。 */
export function mapTrack(raw: RawTrack): Track {
  const format: TrackFormat = {
    container: raw.format.container,
    codec: raw.format.codec,
    sampleRate: raw.format.sample_rate,
    bitDepth: raw.format.bit_depth,
    channels: raw.format.channels,
    isDsd: raw.format.is_dsd,
    dsdRate: raw.format.dsd_rate,
    bitrate: raw.format.bitrate,
  };
  return {
    id: raw.id,
    path: raw.path,
    cueIndex: raw.cue_index,
    cueStartMs: raw.cue_start_ms ?? null,
    cueSheet: raw.cue_sheet ?? null,
    title: raw.title,
    artist: raw.artist,
    album: raw.album,
    albumArtist: raw.artist,
    year: raw.year ?? null,
    genre: raw.genre ?? '',
    durationMs: raw.duration_ms,
    format,
    quality: raw.quality as QualityTier,
    isMqa: raw.is_mqa,
    mqaFold: raw.mqa_fold,
    addedAt: raw.added_at ?? 0,
    favorite: false,
    lyrics: [],
    embeddedLyrics: raw.lyrics_text ?? null,
  };
}

/** 把后端快照转换为前端 Snapshot 模型。 */
export function mapSnapshot(raw: RawSnapshot): Snapshot {
  const mqa: MqaInfo = {
    detected: raw.mqa.detected,
    passthrough: raw.mqa.passthrough,
    fold: raw.mqa.fold,
    reason: raw.mqa.reason,
  };
  const path: SignalPath = {
    stages: raw.path.stages.map((stage) => ({
      name: stage.name as SignalPath['stages'][number]['name'],
      status: stage.status as StageStatus,
      detail: stage.detail,
    })),
    counters: {
      underrun: raw.path.counters.underrun,
      droppedFrames: raw.path.counters.dropped_frames,
      resampleCount: raw.path.counters.resample_count,
      decodeErrors: raw.path.counters.decode_errors,
      gainDb: raw.path.counters.gain_db,
      lastGapMs: raw.path.counters.last_gap_ms,
    },
  };
  const device: DeviceInfo = {
    backend: raw.device.backend as Backend,
    id: raw.device.id,
    name: raw.device.name,
    mode: raw.device.mode as OutputMode,
    transport: raw.device.transport as Transport,
    codec: raw.device.codec,
    bitrateKbps: raw.device.bitrate_kbps,
    wirelessLossy: raw.device.wireless_lossy,
    sampleRate: raw.device.sample_rate,
    bitDepth: raw.device.bit_depth,
    opened: raw.device.opened,
    lastError: raw.device.last_error ?? '',
    streamActive: raw.device.stream_active ?? false,
  };
  return {
    schema: 'snapshot/v1',
    state: raw.state as PlaybackState,
    item: raw.item ? mapTrack(raw.item) : null,
    positionMs: raw.position_ms,
    durationMs: raw.duration_ms,
    volumeDb: raw.volume_db,
    mode: raw.mode as PlayMode,
    gapless: {
      enabled: raw.gapless.enabled,
      targetMs: raw.gapless.target_ms,
      fallbackActive: raw.gapless.fallback_active,
      lastGapMs: raw.gapless.last_gap_ms,
    },
    mqa,
    path,
    queue: raw.queue.map((item) => ({
      index: item.index,
      trackId: item.track_id,
      // 后端只传 id：标题 / 艺术家 / 时长由前端曲库索引补齐。
      title: item.title ?? '',
      artist: item.artist ?? '',
      durationMs: item.duration_ms ?? 0,
    })),
    queueVersion: raw.queue_version,
    device,
  };
}
