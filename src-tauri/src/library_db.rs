//! 曲库索引的 SQLite 持久化层。
//!
//! 曲目元数据由引擎扫描 / 导入后写入本地 `library.sqlite3`，启动时直接读回内存，
//! 不再依赖前端 localStorage 里的整库 JSON，避免大曲库启动时解析卡顿。

use std::collections::HashSet;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use entropy_core::{judge_quality, AudioFormat, Track};
use rusqlite::{params, Connection, Row};

const TABLE: &str = r#"
CREATE TABLE IF NOT EXISTS tracks (
    id           TEXT PRIMARY KEY,
    path         TEXT NOT NULL,
    cue_index    INTEGER,
    cue_start_ms INTEGER,
    cue_sheet    TEXT,
    title        TEXT NOT NULL,
    artist       TEXT NOT NULL,
    album        TEXT NOT NULL,
    year         INTEGER,
    genre        TEXT NOT NULL DEFAULT '',
    duration_ms  INTEGER NOT NULL,
    container    TEXT NOT NULL,
    codec        TEXT NOT NULL,
    sample_rate  INTEGER NOT NULL,
    bit_depth    INTEGER NOT NULL,
    channels     INTEGER NOT NULL,
    is_dsd       INTEGER NOT NULL,
    dsd_rate     INTEGER,
    bitrate      INTEGER,
    lossless     INTEGER NOT NULL,
    is_mqa       INTEGER NOT NULL,
    mqa_fold     INTEGER,
    lyrics       TEXT,
    added_at     INTEGER NOT NULL
);
"#;

const INDEX: &str = r#"
-- rowid 是隐式列，不能出现在 CREATE INDEX 中；added_at 排序仍可命中该索引。
CREATE INDEX IF NOT EXISTS idx_tracks_added ON tracks(added_at);
CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album);
CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist);
CREATE INDEX IF NOT EXISTS idx_tracks_genre ON tracks(genre);
CREATE INDEX IF NOT EXISTS idx_tracks_year ON tracks(year);
"#;

/// 旧版本数据库缺少的列：启动时补齐，避免 SELECT 整表失败导致曲库显示不全。
const MIGRATIONS: &[(&str, &str)] = &[
    ("cue_index", "INTEGER"),
    ("cue_start_ms", "INTEGER"),
    ("cue_sheet", "TEXT"),
    ("year", "INTEGER"),
    ("genre", "TEXT NOT NULL DEFAULT ''"),
    ("dsd_rate", "INTEGER"),
    ("bitrate", "INTEGER"),
    ("is_mqa", "INTEGER NOT NULL DEFAULT 0"),
    ("mqa_fold", "INTEGER"),
    ("lyrics", "TEXT"),
    ("added_at", "INTEGER NOT NULL DEFAULT 0"),
];

const UPSERT: &str = r#"
INSERT INTO tracks (
    id, path, cue_index, cue_start_ms, cue_sheet, title, artist, album, year, genre,
    duration_ms, container, codec, sample_rate, bit_depth, channels, is_dsd, dsd_rate,
    bitrate, lossless, is_mqa, mqa_fold, lyrics, added_at
) VALUES (
    ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
    ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18,
    ?19, ?20, ?21, ?22, ?23, ?24
)
ON CONFLICT(id) DO UPDATE SET
    path = excluded.path,
    cue_index = excluded.cue_index,
    cue_start_ms = excluded.cue_start_ms,
    cue_sheet = excluded.cue_sheet,
    title = excluded.title,
    artist = excluded.artist,
    album = excluded.album,
    year = excluded.year,
    genre = excluded.genre,
    duration_ms = excluded.duration_ms,
    container = excluded.container,
    codec = excluded.codec,
    sample_rate = excluded.sample_rate,
    bit_depth = excluded.bit_depth,
    channels = excluded.channels,
    is_dsd = excluded.is_dsd,
    dsd_rate = excluded.dsd_rate,
    bitrate = excluded.bitrate,
    lossless = excluded.lossless,
    is_mqa = excluded.is_mqa,
    mqa_fold = excluded.mqa_fold,
    lyrics = excluded.lyrics
"#;

pub struct LibraryDb {
    conn: Connection,
}

impl LibraryDb {
    /// 打开曲库数据库并完成建表与迁移。
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        // 大曲库读取优化：内存页缓存 + 临时表放内存 + mmap，减少 Android 存储 IO。
        let _ = conn.pragma_update(None, "temp_store", "MEMORY");
        let _ = conn.pragma_update(None, "cache_size", -16_000i64);
        let _ = conn.pragma_update(None, "mmap_size", 134_217_728i64);
        let _ = conn.pragma_update(None, "wal_autocheckpoint", 2_000i64);
        conn.execute_batch(TABLE)?;
        migrate(&conn)?;
        conn.execute_batch(INDEX)?;
        Ok(Self { conn })
    }

    /// 读出全部曲目（按加入时间排序）。
    pub fn all(&self) -> Vec<Track> {
        let mut stmt = match self.conn.prepare(
            "SELECT id, path, cue_index, cue_start_ms, cue_sheet, title, artist, album, year,
                    genre, duration_ms, container, codec, sample_rate, bit_depth, channels,
                    is_dsd, dsd_rate, bitrate, lossless, is_mqa, mqa_fold, lyrics, added_at
             FROM tracks ORDER BY added_at ASC, rowid ASC",
        ) {
            Ok(stmt) => stmt,
            Err(error) => {
                eprintln!("[library] 查询曲库失败: {error}");
                return Vec::new();
            }
        };
        let rows = stmt.query_map([], row_to_track);
        match rows {
            Ok(rows) => rows
                .filter_map(|row| match row {
                    Ok(track) => Some(track),
                    Err(error) => {
                        eprintln!("[library] 读取曲目失败: {error}");
                        None
                    }
                })
                .collect(),
            Err(error) => {
                eprintln!("[library] 读取曲库失败: {error}");
                Vec::new()
            }
        }
    }

    /// 批量写入 / 更新曲目；已有条目的 `added_at` 保持不变。
    pub fn upsert_many(&mut self, tracks: &[Track]) -> rusqlite::Result<()> {
        if tracks.is_empty() {
            return Ok(());
        }
        let now = unix_ms();
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare(UPSERT)?;
            for (index, track) in tracks.iter().enumerate() {
                stmt.execute(params![
                    &track.id,
                    &track.path,
                    track.cue_index,
                    track.cue_start_ms.map(|value| value as i64),
                    &track.cue_sheet,
                    &track.title,
                    &track.artist,
                    &track.album,
                    track.year,
                    &track.genre,
                    track.duration_ms as i64,
                    &track.format.container,
                    &track.format.codec,
                    track.format.sample_rate,
                    track.format.bit_depth,
                    track.format.channels,
                    track.format.is_dsd as i32,
                    track.format.dsd_rate,
                    track.format.bitrate,
                    track.format.lossless as i32,
                    track.is_mqa as i32,
                    track.mqa_fold,
                    &track.lyrics,
                    if track.added_at > 0 {
                        track.added_at as i64
                    } else {
                        now + index as i64
                    },
                ])?;
            }
        }
        tx.commit()
    }

    /// 从索引中删除指定曲目。
    pub fn remove(&mut self, ids: &[String]) -> rusqlite::Result<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare("DELETE FROM tracks WHERE id = ?1")?;
            for id in ids {
                stmt.execute(params![id])?;
            }
        }
        tx.commit()
    }
}

/// 返回当前 Unix 毫秒时间戳。
fn unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis() as i64)
        .unwrap_or(0)
}

/// 旧版本数据库升级：补齐后来新增的列，避免整表 SELECT 因缺列失败。
fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare("PRAGMA table_info(tracks)")?;
    let columns: HashSet<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .filter_map(Result::ok)
        .collect();
    drop(stmt);
    for (name, declaration) in MIGRATIONS {
        if !columns.contains(*name) {
            conn.execute_batch(&format!(
                "ALTER TABLE tracks ADD COLUMN {name} {declaration}"
            ))?;
        }
    }
    // 旧条目缺少入库时间：按 rowid 补单调时间，保持曲库排序稳定。
    let _ = conn.execute("UPDATE tracks SET added_at = rowid WHERE added_at = 0", []);
    Ok(())
}

/// 把 SQLite 行还原为核心曲目模型。
fn row_to_track(row: &Row<'_>) -> rusqlite::Result<Track> {
    let format = AudioFormat {
        container: row.get(11)?,
        codec: row.get(12)?,
        sample_rate: row.get::<_, i64>(13)? as u32,
        bit_depth: row.get::<_, i64>(14)? as u8,
        channels: row.get::<_, i64>(15)? as u8,
        is_dsd: row.get::<_, i64>(16)? != 0,
        dsd_rate: row.get::<_, Option<i64>>(17)?.map(|value| value as u32),
        bitrate: row.get::<_, Option<i64>>(18)?.map(|value| value as u32),
        lossless: row.get::<_, i64>(19)? != 0,
    };
    let duration_ms = row.get::<_, i64>(10)? as u64;
    let mut track = Track::new(
        &row.get::<_, String>(0)?,
        &row.get::<_, String>(5)?,
        &row.get::<_, String>(6)?,
        &row.get::<_, String>(7)?,
        duration_ms,
        format,
    );
    track.path = row.get(1)?;
    track.cue_index = row.get::<_, Option<i64>>(2)?.map(|value| value as u16);
    track.cue_start_ms = row.get::<_, Option<i64>>(3)?.map(|value| value as u64);
    track.cue_sheet = row.get(4)?;
    track.year = row.get::<_, Option<i64>>(8)?.map(|value| value as u32);
    track.genre = row.get(9)?;
    track.is_mqa = row.get::<_, i64>(20)? != 0;
    track.mqa_fold = row.get::<_, Option<i64>>(21)?.map(|value| value as u8);
    track.lyrics = row.get(22)?;
    track.added_at = row.get::<_, i64>(23)?.max(0) as u64;
    track.quality = judge_quality(&track.format, track.is_mqa);
    Ok(track)
}
