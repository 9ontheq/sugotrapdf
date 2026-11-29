// Where the app keeps what it remembers.
//
//   <config>/settings.json   preferences. Rust only reads and writes the text
//                            (atomically); the UI owns the schema, defaults
//                            and version migration (app/src/settings.ts).
//   <data>/library.db        SQLite: recent files with their reading state
//                            and pins, and small key/value state (session).
//
//   Windows: <config> = %APPDATA%\SugotraPDF, <data> = %LOCALAPPDATA%\SugotraPDF
//   Linux:   ~/.config/sugotrapdf, ~/.local/share/sugotrapdf
//
// SumatraPDF kept all of this in one hand-edited text file, which grew with
// the history and was easy to break. Here the hand-editable part (settings)
// stays small, and the history is in a database.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

const APP_DIR_WIN: &str = "SugotraPDF";
const APP_DIR_UNIX: &str = "sugotrapdf";
const SETTINGS_FILE: &str = "settings.json";
const DB_FILE: &str = "library.db";
const SECRETS_FILE: &str = "secrets.json";

static SETTINGS_LOCK: Mutex<()> = Mutex::new(());
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[cfg(unix)]
fn set_dir_private(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
}

#[cfg(not(unix))]
fn set_dir_private(_path: &Path) {}

#[cfg(unix)]
fn set_file_private(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn set_file_private(_path: &Path) {}

fn env_dir(var: &str) -> Option<PathBuf> {
    std::env::var_os(var).map(PathBuf::from)
}

fn home() -> Option<PathBuf> {
    env_dir("HOME")
}

pub fn config_dir() -> Option<PathBuf> {
    if cfg!(windows) {
        return env_dir("APPDATA").map(|d| d.join(APP_DIR_WIN));
    }
    env_dir("XDG_CONFIG_HOME")
        .or_else(|| home().map(|h| h.join(".config")))
        .map(|d| d.join(APP_DIR_UNIX))
}

pub fn data_dir() -> Option<PathBuf> {
    if cfg!(windows) {
        return env_dir("LOCALAPPDATA").map(|d| d.join(APP_DIR_WIN));
    }
    env_dir("XDG_DATA_HOME")
        .or_else(|| home().map(|h| h.join(".local/share")))
        .map(|d| d.join(APP_DIR_UNIX))
}

pub fn settings_path() -> Option<PathBuf> {
    config_dir().map(|d| d.join(SETTINGS_FILE))
}

// ---- settings.json ----

pub fn read_settings() -> Option<String> {
    fs::read_to_string(settings_path()?).ok()
}

// writes a unique temp file next to it, then renames over: a crash or
// concurrent write leaves a complete file, never half a file
pub fn write_settings(json: &str) -> Result<(), String> {
    let _guard = SETTINGS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = settings_path().ok_or("no config directory")?;
    write_atomic(&path, json.as_bytes()).map_err(|e| e.to_string())
}

fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
        set_dir_private(dir);
    }
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = path.with_file_name(format!(".{name}.{pid}.{seq}.tmp"));
    {
        let mut f = fs::File::create(&tmp)?;
        set_file_private(&tmp);
        f.write_all(data)?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)?;
    set_file_private(path);
    Ok(())
}

// modification time of settings.json in ms, to notice edits made by hand
pub fn settings_mtime() -> Option<u64> {
    let m = fs::metadata(settings_path()?).ok()?.modified().ok()?;
    Some(m.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64)
}

// ---- library.db ----

pub struct Library {
    db: Mutex<Connection>,
}

// one recent file; view is the UI's JSON (layout, zoom, rotation)
#[derive(Serialize, Deserialize, Clone)]
pub struct Recent {
    pub path: String,
    pub page: i64,
    pub pages: i64,
    pub opened: i64,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view: Option<serde_json::Value>,
    #[serde(default)]
    pub open_count: i64,
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS recent (
    path TEXT PRIMARY KEY,
    page INTEGER NOT NULL DEFAULT 1,
    pages INTEGER NOT NULL DEFAULT 0,
    opened INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    view TEXT,
    open_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS bookmarks (
    id INTEGER PRIMARY KEY,
    path TEXT NOT NULL,
    fp TEXT NOT NULL DEFAULT '',
    page INTEGER NOT NULL,
    y REAL NOT NULL DEFAULT 0,
    name TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS bookmarks_path ON bookmarks (path);
CREATE INDEX IF NOT EXISTS bookmarks_fp ON bookmarks (fp);
CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
";

// a bookmark (しおり): a place in a file. y is how far down the page (0..1)
#[derive(Serialize, Deserialize, Clone)]
pub struct Bookmark {
    #[serde(default)]
    pub id: i64,
    pub path: String,
    #[serde(default)]
    pub fp: String,
    pub page: i64,
    #[serde(default)]
    pub y: f64,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub created: i64,
}

// recent files beyond this (unpinned) are forgotten
const MAX_RECENT: i64 = 200;

impl Library {
    pub fn open() -> Result<Library, String> {
        let conn = match data_dir() {
            Some(dir) => {
                fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                set_dir_private(&dir);
                let db_path = dir.join(DB_FILE);
                let c = Connection::open(&db_path).map_err(|e| e.to_string())?;
                set_file_private(&db_path);
                c
            }
            // nowhere to keep it: remember for this run only
            None => Connection::open_in_memory().map_err(|e| e.to_string())?,
        };
        conn.execute_batch(
            "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;",
        )
        .map_err(|e| e.to_string())?;
        conn.execute_batch(SCHEMA).map_err(|e| e.to_string())?;
        Ok(Library {
            db: Mutex::new(conn),
        })
    }

    // the fallback when the database can't be opened
    pub fn open_memory() -> Library {
        let conn = Connection::open_in_memory().expect("in-memory sqlite");
        let _ = conn.execute_batch(SCHEMA);
        Library {
            db: Mutex::new(conn),
        }
    }

    fn with<R>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<R>) -> Result<R, String> {
        let db = self.db.lock().map_err(|e| e.to_string())?;
        f(&db).map_err(|e| e.to_string())
    }

    // pinned first, then newest
    pub fn recent(&self) -> Result<Vec<Recent>, String> {
        self.with(|db| {
            let mut st = db.prepare(
                "SELECT path, page, pages, opened, pinned, view, open_count FROM recent
                 ORDER BY pinned DESC, opened DESC",
            )?;
            let rows = st.query_map([], |r| {
                let view: Option<String> = r.get(5)?;
                Ok(Recent {
                    path: r.get(0)?,
                    page: r.get(1)?,
                    pages: r.get(2)?,
                    opened: r.get(3)?,
                    pinned: r.get::<_, i64>(4)? != 0,
                    view: view.and_then(|v| serde_json::from_str(&v).ok()),
                    open_count: r.get(6)?,
                })
            })?;
            rows.collect()
        })
    }

    // a file was opened (opened = true) or its position moved
    pub fn touch(
        &self,
        path: &str,
        page: i64,
        pages: i64,
        view: Option<String>,
        opened: bool,
    ) -> Result<(), String> {
        let now = now_ms();
        self.with(|db| {
            db.execute(
                "INSERT INTO recent (path, page, pages, opened, view, open_count) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(path) DO UPDATE SET page = ?2, pages = ?3, opened = ?4,
                   view = COALESCE(?5, view), open_count = open_count + ?6",
                params![path, page, pages, now, view, opened as i64],
            )?;
            // forget the oldest unpinned ones
            db.execute(
                "DELETE FROM recent WHERE pinned = 0 AND path NOT IN
                   (SELECT path FROM recent WHERE pinned = 0 ORDER BY opened DESC LIMIT ?1)",
                params![MAX_RECENT],
            )?;
            Ok(())
        })
    }

    pub fn set_pinned(&self, path: &str, pinned: bool) -> Result<(), String> {
        self.with(|db| {
            db.execute(
                "UPDATE recent SET pinned = ?2 WHERE path = ?1",
                params![path, pinned as i64],
            )
        })
        .map(|_| ())
    }

    pub fn forget(&self, path: Option<&str>) -> Result<(), String> {
        self.with(|db| match path {
            Some(p) => db.execute("DELETE FROM recent WHERE path = ?1", params![p]),
            None => db.execute("DELETE FROM recent WHERE pinned = 0", []),
        })
        .map(|_| ())
    }

    // adds entries we don't have yet (imports never overwrite newer state)
    pub fn import(&self, items: &[Recent]) -> Result<usize, String> {
        let mut db = self.db.lock().map_err(|e| e.to_string())?;
        let tx = db.transaction().map_err(|e| e.to_string())?;
        let mut n = 0;
        for r in items {
            let view = r.view.as_ref().map(|v| v.to_string());
            n += tx
                .execute(
                    "INSERT OR IGNORE INTO recent (path, page, pages, opened, pinned, view, open_count)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![r.path, r.page, r.pages, r.opened, r.pinned as i64, view, r.open_count],
                )
                .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(n)
    }

    // ---- bookmarks ----

    // a file's bookmarks, in page order. None at path but some with the same
    // fingerprint: the file was moved or renamed; they follow it.
    pub fn bookmarks(&self, path: &str, fp: &str) -> Result<Vec<Bookmark>, String> {
        let list = |db: &Connection, col: &str, v: &str| -> rusqlite::Result<Vec<Bookmark>> {
            let mut st = db.prepare(&format!(
                "SELECT id, path, fp, page, y, name, note, created FROM bookmarks WHERE {col} = ?1 ORDER BY page, y"
            ))?;
            let rows = st.query_map(params![v], |r| {
                Ok(Bookmark {
                    id: r.get(0)?,
                    path: r.get(1)?,
                    fp: r.get(2)?,
                    page: r.get(3)?,
                    y: r.get(4)?,
                    name: r.get(5)?,
                    note: r.get(6)?,
                    created: r.get(7)?,
                })
            })?;
            rows.collect()
        };
        self.with(|db| {
            let mut found = list(db, "path", path)?;
            if found.is_empty() && !fp.is_empty() {
                // only bookmarks whose file is gone: a copy that still sits
                // at its old path keeps its own
                found = list(db, "fp", fp)?;
                found.retain(|b| !Path::new(&b.path).exists());
                for b in &mut found {
                    db.execute(
                        "UPDATE bookmarks SET path = ?1 WHERE id = ?2",
                        params![path, b.id],
                    )?;
                    b.path = path.to_string();
                }
            } else if !fp.is_empty() {
                // older entries (imported) learn the fingerprint
                db.execute(
                    "UPDATE bookmarks SET fp = ?2 WHERE path = ?1 AND fp = ''",
                    params![path, fp],
                )?;
            }
            Ok(found)
        })
    }

    pub fn add_bookmark(&self, b: &Bookmark) -> Result<i64, String> {
        let now = now_ms();
        self.with(|db| {
            db.execute(
                "INSERT INTO bookmarks (path, fp, page, y, name, note, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![b.path, b.fp, b.page, b.y, b.name, b.note, now],
            )?;
            Ok(db.last_insert_rowid())
        })
    }

    pub fn edit_bookmark(&self, id: i64, name: &str, note: &str) -> Result<(), String> {
        self.with(|db| {
            db.execute(
                "UPDATE bookmarks SET name = ?2, note = ?3 WHERE id = ?1",
                params![id, name, note],
            )
        })
        .map(|_| ())
    }

    pub fn delete_bookmark(&self, id: i64) -> Result<(), String> {
        self.with(|db| db.execute("DELETE FROM bookmarks WHERE id = ?1", params![id]))
            .map(|_| ())
    }

    // every file's bookmarks, newest first (for the palette)
    pub fn all_bookmarks(&self) -> Result<Vec<Bookmark>, String> {
        self.with(|db| {
            let mut st = db.prepare(
                "SELECT id, path, fp, page, y, name, note, created FROM bookmarks ORDER BY created DESC LIMIT 500",
            )?;
            let rows = st.query_map([], |r| {
                Ok(Bookmark {
                    id: r.get(0)?,
                    path: r.get(1)?,
                    fp: r.get(2)?,
                    page: r.get(3)?,
                    y: r.get(4)?,
                    name: r.get(5)?,
                    note: r.get(6)?,
                    created: r.get(7)?,
                })
            })?;
            rows.collect()
        })
    }

    // SumatraPDF's favorites: skipped when that file already has one on that page
    pub fn import_bookmarks(&self, items: &[Bookmark]) -> Result<usize, String> {
        let mut db = self.db.lock().map_err(|e| e.to_string())?;
        let tx = db.transaction().map_err(|e| e.to_string())?;
        let mut n = 0;
        for b in items {
            let exists: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM bookmarks WHERE path = ?1 AND page = ?2)",
                    params![b.path, b.page],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            if exists {
                continue;
            }
            tx.execute(
                "INSERT INTO bookmarks (path, fp, page, y, name, note, created) VALUES (?1, '', ?2, 0, ?3, '', ?4)",
                params![b.path, b.page, b.name, b.created],
            )
            .map_err(|e| e.to_string())?;
            n += 1;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(n)
    }

    pub fn get(&self, key: &str) -> Result<Option<String>, String> {
        self.with(|db| {
            db.query_row("SELECT value FROM kv WHERE key = ?1", params![key], |r| {
                r.get(0)
            })
            .optional()
        })
    }

    pub fn set(&self, key: &str, value: &str) -> Result<(), String> {
        self.with(|db| {
            db.execute(
                "INSERT INTO kv (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2",
                params![key, value],
            )
        })
        .map(|_| ())
    }

    pub fn delete(&self, key: &str) -> Result<(), String> {
        self.with(|db| db.execute("DELETE FROM kv WHERE key = ?1", params![key]))
            .map(|_| ())
    }
}

// ---- secrets (API keys; never stored in library.db) ----
// Windows: encrypted with DPAPI (CryptProtectData, current user) and stored in
//   %LOCALAPPDATA%\SugotraPDF\secrets.json
// Unix: stored in ~/.local/share/sugotrapdf/secrets.json with 0600 permissions
//   inside a 0700 directory.

static SECRETS_LOCK: Mutex<()> = Mutex::new(());

fn secrets_path() -> Option<PathBuf> {
    data_dir().map(|d| d.join(SECRETS_FILE))
}

#[cfg(windows)]
fn protect_secret(plain: &str) -> Result<String, String> {
    use base64::Engine;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let mut input_bytes = plain.as_bytes().to_vec();
    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: input_bytes.len() as u32,
        pbData: input_bytes.as_mut_ptr(),
    };
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptProtectData(
            &in_blob,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };
    input_bytes.zeroize();
    if ok == 0 || out_blob.pbData.is_null() {
        return Err("dpapi protect failed".into());
    }
    let enc = unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) };
    let b64 = format!(
        "dpapi:{}",
        base64::engine::general_purpose::STANDARD.encode(enc)
    );
    unsafe { LocalFree(out_blob.pbData as _) };
    Ok(b64)
}

#[cfg(windows)]
fn unprotect_secret(stored: &str) -> Result<String, String> {
    use base64::Engine;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let Some(b64) = stored.strip_prefix("dpapi:") else {
        return Ok(stored.to_string());
    };
    let mut enc = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|e| e.to_string())?;
    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: enc.len() as u32,
        pbData: enc.as_mut_ptr(),
    };
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptUnprotectData(
            &in_blob,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };
    if ok == 0 || out_blob.pbData.is_null() {
        return Err("dpapi unprotect failed".into());
    }
    let slice =
        unsafe { std::slice::from_raw_parts_mut(out_blob.pbData, out_blob.cbData as usize) };
    let out = String::from_utf8_lossy(slice).into_owned();
    slice.zeroize();
    unsafe { LocalFree(out_blob.pbData as _) };
    Ok(out)
}

#[cfg(not(windows))]
fn protect_secret(plain: &str) -> Result<String, String> {
    Ok(plain.to_string())
}

#[cfg(not(windows))]
fn unprotect_secret(stored: &str) -> Result<String, String> {
    Ok(stored.to_string())
}

fn read_secrets_map() -> std::collections::BTreeMap<String, String> {
    let Some(path) = secrets_path() else {
        return Default::default();
    };
    let Ok(text) = fs::read_to_string(&path) else {
        return Default::default();
    };
    serde_json::from_str(&text).unwrap_or_default()
}

pub fn secret_get(key: &str) -> Option<String> {
    let _g = SECRETS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let map = read_secrets_map();
    let stored = map.get(key)?;
    let val = unprotect_secret(stored).ok()?;
    (!val.is_empty()).then_some(val)
}

pub fn secret_set(key: &str, value: &str) -> Result<(), String> {
    let _g = SECRETS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = secrets_path().ok_or("no data directory")?;
    let mut map = read_secrets_map();
    if value.trim().is_empty() {
        map.remove(key);
    } else {
        map.insert(key.to_string(), protect_secret(value.trim())?);
    }
    let mut json = serde_json::to_string_pretty(&map).map_err(|e| e.to_string())?;
    let res = write_atomic(&path, json.as_bytes()).map_err(|e| e.to_string());
    json.zeroize();
    res
}

// One-time migration: move any legacy plaintext API key out of library.db
pub fn migrate_secret_from_db(lib: &Library, key: &str) {
    if let Ok(Some(val)) = lib.get(key) {
        if !val.trim().is_empty() && secret_get(key).is_none() {
            let _ = secret_set(key, &val);
        }
        let _ = lib.delete(key);
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// identifies a file's content cheaply, to follow it when it's moved:
// FNV-1a over its size and its first and last 64 KB, e.g. "3f2a…-1048576"
pub fn fingerprint(path: &str) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    const CHUNK: u64 = 64 * 1024;
    let mut f = fs::File::open(path).ok()?;
    let size = f.metadata().ok()?.len();
    let mut h: u64 = 0xcbf29ce484222325;
    let mut feed = |bytes: &[u8]| {
        for b in bytes {
            h ^= *b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
    };
    let mut buf = vec![0u8; CHUNK as usize];
    let n = f.read(&mut buf).ok()?;
    feed(&buf[..n]);
    if size > CHUNK {
        f.seek(SeekFrom::Start(size.saturating_sub(CHUNK).max(CHUNK)))
            .ok()?;
        let n = f.read(&mut buf).ok()?;
        feed(&buf[..n]);
    }
    Some(format!("{h:016x}-{size}"))
}
