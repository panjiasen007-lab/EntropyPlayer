import './styles/mini.css';

type RawTrack = {
  id: string;
  path: string;
  title: string;
  artist: string;
  album: string;
  duration_ms: number;
  quality: string;
  cue_index: number | null;
};

type RawSnapshot = {
  state: string;
  item: RawTrack | null;
  position_ms: number;
  duration_ms: number;
};

type MiniTauri = {
  core?: { invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> };
  invoke?<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
};

const invoke =
  (window as unknown as { __TAURI__?: MiniTauri }).__TAURI__?.core?.invoke ??
  (window as unknown as { __TAURI__?: MiniTauri }).__TAURI__?.invoke;
const cover = document.getElementById('cover')!;
const title = document.getElementById('title')!;
const artist = document.getElementById('artist')!;
const progress = document.getElementById('progress')!;
const fill = document.getElementById('fill')!;
const time = document.getElementById('time')!;
const toggle = document.getElementById('toggle')!;
const toggleIcon = document.getElementById('toggle-icon')!;
const mini = document.querySelector<HTMLElement>('.mini')!;
const placeholderCover = cover.innerHTML;

let snapshot: RawSnapshot | null = null;
let renderedTrackId = '';
let renderedState = '';
let coverTrackId = '';

function formatTime(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function overrideCover(trackId: string): string | null {
  try {
    const raw = localStorage.getItem('ep.overrides.v1');
    if (!raw) return null;
    const data = JSON.parse(raw) as Record<string, { coverUrl?: string } | undefined>;
    return data[trackId]?.coverUrl ?? null;
  } catch {
    return null;
  }
}

function setCover(url: string | null): void {
  if (url) {
    cover.innerHTML = `<img src="${url.replace(/"/g, '&quot;')}" alt="" />`;
  } else {
    cover.innerHTML = placeholderCover;
  }
}

async function refreshCover(track: RawTrack | null): Promise<void> {
  if (!track) {
    if (renderedTrackId) setCover(null);
    coverTrackId = '';
    return;
  }
  if (coverTrackId === track.id) return;
  coverTrackId = track.id;
  const adopted = overrideCover(track.id);
  if (adopted) {
    setCover(adopted);
    return;
  }
  setCover(null);
  if (!invoke) return;
  try {
    const local = await invoke<string | null>('local_cover', { path: track.path });
    if (local && coverTrackId === track.id) setCover(local);
  } catch {
    /* 没有本地封面时保留占位 */
  }
}

function render(next: RawSnapshot): void {
  snapshot = next;
  const track = next.item;
  mini.dataset.state = next.state;
  if (track) {
    if (renderedTrackId !== track.id) {
      renderedTrackId = track.id;
      title.textContent = track.title;
      artist.textContent = `${track.artist} · ${track.album}`;
      void refreshCover(track);
    }
  } else {
    renderedTrackId = '';
    title.textContent = '未在播放';
    artist.textContent = 'Entropy Player';
    void refreshCover(null);
  }
  const duration = next.duration_ms || track?.duration_ms || 0;
  const ratio = duration > 0 ? Math.min(1, Math.max(0, next.position_ms / duration)) : 0;
  fill.style.width = `${ratio * 100}%`;
  progress.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
  time.textContent = formatTime(next.position_ms);
  const playing = next.state === 'playing';
  if (renderedState !== next.state) {
    renderedState = next.state;
    toggleIcon.setAttribute('d', playing ? 'M7 5h4v14H7zM13 5h4v14h-4z' : 'M8 5v14l11-7z');
    toggle.setAttribute('aria-label', playing ? '暂停' : '播放');
    toggle.setAttribute('title', playing ? '暂停' : '播放');
  }
}

async function refresh(): Promise<void> {
  if (!invoke) return;
  try {
    const raw = await invoke<string>('get_snapshot');
    render(JSON.parse(raw) as RawSnapshot);
  } catch {
    title.textContent = '内核连接中断';
    artist.textContent = '请打开主窗口重试';
  }
}

async function send(method: string, params: Record<string, unknown> = {}): Promise<void> {
  if (!invoke) return;
  try {
    await invoke('send_command', { method, params: JSON.stringify(params) });
  } finally {
    void refresh();
  }
}

cover.addEventListener('click', () => void invoke?.('show_main_window'));
document.getElementById('meta')!.addEventListener('click', () => void invoke?.('show_main_window'));
document.getElementById('prev')!.addEventListener('click', () => void send('engine.prev'));
document.getElementById('next')!.addEventListener('click', () => void send('engine.next'));
toggle.addEventListener('click', () => {
  const playing = snapshot?.state === 'playing';
  void send(playing ? 'engine.pause' : 'engine.play');
});
document.getElementById('close')!.addEventListener('click', () => void invoke?.('close_mini_player'));
progress.addEventListener('click', (event) => {
  if (!snapshot?.item) return;
  const duration = snapshot.duration_ms || snapshot.item.duration_ms;
  if (duration <= 0) return;
  const rect = progress.getBoundingClientRect();
  const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / Math.max(1, rect.width)));
  void send('engine.seek', { position_ms: Math.round(duration * ratio) });
});

void refresh();
window.setInterval(() => void refresh(), 500);
