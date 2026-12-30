use rusqlite::{params, Connection};
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub const PIPELINE_VER: u32 = 2;
pub const THUMB_SIZE: u32 = 400;
const DEFAULT_LIMIT: i64 = 2 * 1024 * 1024 * 1024;
/// meta.schema：2 = 已建 (last_hit_at, bytes) 覆盖索引
const SCHEMA_VER: i64 = 2;
/// 淘汰时每批删多少行。批次太小锁切换太频繁，太大单次持锁时间变长会卡到正在取图
const EVICT_BATCH: i64 = 200;
/// 已用超过上限的 90% 触发淘汰，淘汰到 70%
const EVICT_HIGH_PCT: i64 = 90;
const EVICT_LOW_PCT: i64 = 70;
/// 批与批之间让出锁的间隔
const EVICT_PAUSE_MS: u64 = 4;

static DB: OnceLock<Mutex<Option<Connection>>> = OnceLock::new();
static CUR_DIR: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

fn default_dir() -> PathBuf {
    let base = std::env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".into());
    PathBuf::from(base).join("AssetBrowser")
}

fn config_file() -> PathBuf {
    default_dir().join("datadir.txt")
}

fn slot() -> &'static Mutex<Option<Connection>> {
    DB.get_or_init(|| Mutex::new(None))
}

fn dir_slot() -> &'static Mutex<Option<PathBuf>> {
    CUR_DIR.get_or_init(|| Mutex::new(None))
}

const MEM_LIMIT_BYTES: usize = 64 * 1024 * 1024;

struct MemCache {
    map: HashMap<String, Vec<u8>>,
    order: VecDeque<String>,
    bytes: usize,
}

static MEM: OnceLock<Mutex<MemCache>> = OnceLock::new();
static HIT_TICK: AtomicUsize = AtomicUsize::new(0);

/// 已用字节数（内存计数，-1 表示尚未初始化）。
/// 存在的唯一理由：避免每次写缓存都去数据库做全表 SUM。
static TOTAL_BYTES: AtomicI64 = AtomicI64::new(-1);
/// 缓存上限（字节，0 表示尚未从库里读出来）。淘汰判断只读原子量，不锁库。
static LIMIT_BYTES: AtomicI64 = AtomicI64::new(0);
/// 同一时间只允许一个淘汰任务，避免重复删
static EVICTING: AtomicBool = AtomicBool::new(false);

fn mem() -> &'static Mutex<MemCache> {
    MEM.get_or_init(|| {
        Mutex::new(MemCache {
            map: HashMap::new(),
            order: VecDeque::new(),
            bytes: 0,
        })
    })
}

fn mem_get(key: &str) -> Option<Vec<u8>> {
    let m = mem().lock().ok()?;
    m.map.get(key).cloned()
}

fn mem_put(key: &str, data: Vec<u8>) {
    let Ok(mut m) = mem().lock() else {
        return;
    };
    if m.map.contains_key(key) {
        return;
    }
    let len = data.len();
    m.map.insert(key.to_string(), data);
    m.order.push_back(key.to_string());
    m.bytes += len;
    if m.bytes > MEM_LIMIT_BYTES {
        let drop_n = (m.order.len() / 4).max(1);
        for _ in 0..drop_n {
            let Some(k) = m.order.pop_front() else {
                break;
            };
            if let Some(v) = m.map.remove(&k) {
                m.bytes -= v.len();
            }
        }
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn current_dir() -> PathBuf {
    if let Ok(mut g) = dir_slot().lock() {
        if let Some(p) = g.as_ref() {
            return p.clone();
        }
        let p = std::fs::read_to_string(config_file())
            .ok()
            .map(|s| PathBuf::from(s.trim().to_string()))
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(default_dir);
        *g = Some(p.clone());
        return p;
    }
    default_dir()
}

fn open_at(dir: &PathBuf) -> Option<Connection> {
    std::fs::create_dir_all(dir).ok()?;
    let conn = Connection::open(dir.join("cache.db")).ok()?;
    let _ = conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA synchronous=NORMAL;
         PRAGMA busy_timeout=5000;
         PRAGMA cache_size=-8000;
         CREATE TABLE IF NOT EXISTS thumb (
           key TEXT PRIMARY KEY,
           data BLOB NOT NULL,
           bytes INTEGER NOT NULL,
           last_hit_at INTEGER NOT NULL
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS idx_thumb_lru ON thumb(last_hit_at);
         CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);",
    );
    Some(conn)
}

/// 老库（v1）只有 last_hit_at 单列索引。WITHOUT ROWID 表的行把 BLOB 直接内联在记录里，
/// 只查 bytes 也得顺着溢出页把整张图读一遍：3.6 万行时 SELECT SUM(bytes) 要 4.8 秒，
/// 而启动后第一次写缓存（切换到一个有未缓存文件的目录）就会卡在这上面，界面表现为转圈好几秒。
/// v2 换成 (last_hit_at, bytes) 覆盖索引：SUM / COUNT / 取 LRU 候选都变成纯索引扫描（毫秒级）；
/// 旧索引的 last_hit_at 是新索引的最左前缀，属于冗余，直接删掉减少写入成本。
/// 迁移只做一次（3.6 万行实测 0.8 秒），由启动时的后台线程完成。
fn ensure_schema(conn: &Connection) {
    let ver: i64 = conn
        .query_row("SELECT v FROM meta WHERE k='schema'", [], |r| {
            r.get::<_, String>(0)
        })
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(1);
    if ver >= SCHEMA_VER {
        return;
    }
    let r = conn.execute_batch(
        "BEGIN IMMEDIATE;
         DROP INDEX IF EXISTS idx_thumb_lru;
         CREATE INDEX IF NOT EXISTS idx_thumb_meta ON thumb(last_hit_at, bytes);
         INSERT OR REPLACE INTO meta(k,v) VALUES('schema','2');
         COMMIT;",
    );
    if r.is_err() {
        let _ = conn.execute_batch("ROLLBACK;");
    }
}

fn with_conn<T>(f: impl FnOnce(&Connection) -> T) -> Option<T> {
    let mut g = slot().lock().ok()?;
    if g.is_none() {
        let conn = open_at(&current_dir())?;
        ensure_schema(&conn);
        *g = Some(conn);
    }
    g.as_ref().map(f)
}

pub fn set_dir(dir: &str) -> Result<(), String> {
    let p = PathBuf::from(dir);
    if p.as_os_str().is_empty() {
        return Err("目录为空".into());
    }
    std::fs::create_dir_all(&p).map_err(|e| format!("无法创建目录: {}", e))?;
    // 先把 WAL 落盘，再释放连接，否则未 checkpoint 的数据会随连接关闭一起丢失
    if let Ok(mut g) = slot().lock() {
        if let Some(conn) = g.as_ref() {
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        }
        *g = None;
    }
    // 换库了，已用量计数作废，下次用时重新从新库统计
    TOTAL_BYTES.store(-1, Ordering::Relaxed);
    LIMIT_BYTES.store(0, Ordering::Relaxed);
    if let Ok(mut g) = dir_slot().lock() {
        *g = Some(p.clone());
    }
    let _ = std::fs::create_dir_all(default_dir());
    std::fs::write(config_file(), p.to_string_lossy().as_bytes())
        .map_err(|e| format!("无法保存配置: {}", e))?;
    Ok(())
}

fn get_limit(conn: &Connection) -> i64 {
    conn.query_row("SELECT v FROM meta WHERE k='limit'", [], |r| {
        r.get::<_, String>(0)
    })
    .ok()
    .and_then(|s| s.parse::<i64>().ok())
    .unwrap_or(DEFAULT_LIMIT)
}

/// 上限的内存缓存：淘汰判断的热路径不应该为了读一行 meta 去抢数据库锁
fn limit_bytes(conn: &Connection) -> i64 {
    let v = LIMIT_BYTES.load(Ordering::Relaxed);
    if v > 0 {
        return v;
    }
    let l = get_limit(conn);
    LIMIT_BYTES.store(l, Ordering::Relaxed);
    l
}

pub fn key_for(path: &str, mtime_ms: i64, size: i64) -> String {
    let mut h = blake3::Hasher::new();
    h.update(path.to_lowercase().as_bytes());
    h.update(&mtime_ms.to_le_bytes());
    h.update(&size.to_le_bytes());
    h.update(&THUMB_SIZE.to_le_bytes());
    h.update(&PIPELINE_VER.to_le_bytes());
    let hex = h.finalize().to_hex();
    hex[..32].to_string()
}

pub fn get(key: &str) -> Option<Vec<u8>> {
    // 热点文件直接走内存，不碰 SQLite、不写盘
    if let Some(v) = mem_get(key) {
        return Some(v);
    }
    let data = with_conn(|conn| {
        let mut stmt = conn
            .prepare_cached("SELECT data FROM thumb WHERE key=?1")
            .ok()?;
        let data: Option<Vec<u8>> = stmt.query_row(params![key], |r| r.get(0)).ok();
        if data.is_some() {
            // last_hit_at 只用于 LRU 淘汰，没必要每次命中都写一次盘
            // 节流到每 64 次才更新一次
            let t = HIT_TICK.fetch_add(1, Ordering::Relaxed);
            if t % 64 == 0 {
                let _ = conn.execute(
                    "UPDATE thumb SET last_hit_at=?1 WHERE key=?2",
                    params![now_ms(), key],
                );
            }
        }
        data
    })??;
    mem_put(key, data.clone());
    Some(data)
}

#[allow(dead_code)]
pub fn has(key: &str) -> bool {
    with_conn(|conn| {
        let Ok(mut stmt) = conn.prepare_cached("SELECT 1 FROM thumb WHERE key=?1") else {
            return false;
        };
        stmt.query_row(params![key], |_| Ok(())).is_ok()
    })
    .unwrap_or(false)
}

/// 批量读取已有缓存 key：走 idx_thumb_meta 覆盖索引（WITHOUT ROWID 二级索引内含主键 key），
/// 全程不读 BLOB 页，供预生成阶段在内存中 O(1) 过滤已缓存文件。
pub fn all_keys() -> HashSet<String> {
    with_conn(|conn| {
        let mut set = HashSet::new();
        let sql = "SELECT key FROM thumb INDEXED BY idx_thumb_meta";
        let fallback_sql = "SELECT key FROM thumb";
        let res = conn.prepare_cached(sql).or_else(|_| conn.prepare_cached(fallback_sql));
        if let Ok(mut stmt) = res {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                for k in rows.flatten() {
                    set.insert(k);
                }
            }
        }
        set
    })
    .unwrap_or_default()
}

pub fn put(key: &str, data: &[u8]) {
    mem_put(key, data.to_vec());
    put_disk_only(key, data);
}

/// 只写库、不往内存缓存塞。预生成用这个：
/// 批量生成时那些图短期不会被浏览，塞进 64MB 内存层只是白占内存 + 触发淘汰抖动。
pub fn put_disk_only(key: &str, data: &[u8]) {
    let n = data.len() as i64;
    let _ = with_conn(|conn| {
        if let Ok(mut stmt) = conn.prepare_cached(
            "INSERT OR REPLACE INTO thumb(key,data,bytes,last_hit_at) VALUES(?1,?2,?3,?4)",
        ) {
            let _ = stmt.execute(params![key, data, n, now_ms()]);
        }
    });
    if TOTAL_BYTES.load(Ordering::Relaxed) >= 0 {
        TOTAL_BYTES.fetch_add(n, Ordering::Relaxed);
    }
}

/// 批量写入磁盘缓存（单事务 + 预编译语句），显著降低预生成时的 WAL 提交和锁争抢开销。
pub fn put_batch_disk_only(items: &[(String, Vec<u8>)]) -> usize {
    if items.is_empty() {
        return 0;
    }
    let ts = now_ms();
    let mut written_bytes: i64 = 0;
    let written = with_conn(|conn| {
        if conn.execute_batch("BEGIN IMMEDIATE;").is_err() {
            return 0;
        }
        let mut count = 0usize;
        let ok = (|| -> bool {
            let Ok(mut stmt) = conn.prepare_cached(
                "INSERT OR REPLACE INTO thumb(key,data,bytes,last_hit_at) VALUES(?1,?2,?3,?4)",
            ) else {
                return false;
            };
            for (key, data) in items {
                let n = data.len() as i64;
                if stmt.execute(params![key, data.as_slice(), n, ts]).is_err() {
                    return false;
                }
                written_bytes += n;
                count += 1;
            }
            conn.execute_batch("COMMIT;").is_ok()
        })();
        if !ok {
            let _ = conn.execute_batch("ROLLBACK;");
            written_bytes = 0;
            return 0;
        }
        count
    })
    .unwrap_or(0);

    if written_bytes > 0 && TOTAL_BYTES.load(Ordering::Relaxed) >= 0 {
        TOTAL_BYTES.fetch_add(written_bytes, Ordering::Relaxed);
    }
    written
}

/// 已用量：优先读内存计数，未初始化时才查一次库。
/// 有覆盖索引以后这条 SUM 是纯索引扫描（几万行只要几毫秒），不再是启动卡顿的来源
fn total_bytes(conn: &Connection) -> i64 {
    let v = TOTAL_BYTES.load(Ordering::Relaxed);
    if v >= 0 {
        return v;
    }
    let t: i64 = conn
        .query_row("SELECT COALESCE(SUM(bytes),0) FROM thumb", [], |r| r.get(0))
        .unwrap_or(0);
    TOTAL_BYTES.store(t, Ordering::Relaxed);
    t
}

/// 写缓存之后调用：只读两个原子量就能判断，绝大多数时候连数据库都不碰。
/// 真到了水位线就把淘汰丢给后台线程——一次淘汰可能要删几万行（几秒到几十秒），
/// 放在取图/写图的调用链里会把整把数据库锁占死，界面就会「卡一会」。
pub fn evict_if_needed() -> i64 {
    let total = TOTAL_BYTES.load(Ordering::Relaxed);
    let limit = LIMIT_BYTES.load(Ordering::Relaxed);
    if total < 0 || limit <= 0 {
        return 0;
    }
    if total < limit * EVICT_HIGH_PCT / 100 {
        return 0;
    }
    if EVICTING.swap(true, Ordering::SeqCst) {
        return 0;
    }
    std::thread::spawn(|| {
        evict_run();
        EVICTING.store(false, Ordering::SeqCst);
    });
    0
}

/// 分批淘汰：每批一个短事务，删完立刻放锁并稍作停顿。
/// 正在浏览的取图请求最多只等一批（几十毫秒），不会被整段淘汰堵住。
/// 返回时已用字节数降到上限的 70% 以下（或表已删空）。
fn evict_run() {
    let mut started = false;
    loop {
        let mut stop = false;
        let step = with_conn(|conn| -> i64 {
            let limit = limit_bytes(conn);
            if limit <= 0 {
                stop = true;
                return 0;
            }
            let total = total_bytes(conn);
            if !started {
                if total < limit * EVICT_HIGH_PCT / 100 {
                    stop = true;
                    return 0;
                }
                started = true;
            }
            if total <= limit * EVICT_LOW_PCT / 100 {
                stop = true;
                return 0;
            }
            // 覆盖索引上的求和：不读 BLOB，只扫索引项
            let removed: i64 = conn
                .query_row(
                    "SELECT COALESCE(SUM(bytes),0) FROM (SELECT bytes FROM thumb ORDER BY last_hit_at ASC LIMIT ?1)",
                    params![EVICT_BATCH],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            if removed <= 0 {
                stop = true;
                return 0;
            }
            if conn.execute_batch("BEGIN IMMEDIATE;").is_err() {
                stop = true;
                return 0;
            }
            let del = conn.execute(
                "DELETE FROM thumb WHERE key IN (SELECT key FROM thumb ORDER BY last_hit_at ASC LIMIT ?1)",
                params![EVICT_BATCH],
            );
            if del.is_err() || conn.execute_batch("COMMIT;").is_err() {
                let _ = conn.execute_batch("ROLLBACK;");
                stop = true;
                return 0;
            }
            TOTAL_BYTES.fetch_sub(removed, Ordering::Relaxed);
            removed
        });
        match step {
            Some(n) if n > 0 && !stop => {
                std::thread::sleep(std::time::Duration::from_millis(EVICT_PAUSE_MS))
            }
            _ => break,
        }
    }
    // 淘汰后对齐一次真实总量（覆盖索引上的 SUM，几毫秒），顺便纠正长期累积的偏差
    let _ = with_conn(|conn| {
        let real: i64 = conn
            .query_row("SELECT COALESCE(SUM(bytes),0) FROM thumb", [], |r| {
                r.get(0)
            })
            .unwrap_or(0);
        TOTAL_BYTES.store(real, Ordering::Relaxed);
    });
}

/// 同步淘汰（设置面板改上限后用：点完就要看到新的占用）。
/// 后台淘汰线程在跑时先等它结束，避免两个线程同时删。
pub fn evict_now() {
    while EVICTING.swap(true, Ordering::SeqCst) {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let _ = with_conn(|conn| {
        let _ = total_bytes(conn);
        let _ = limit_bytes(conn);
    });
    evict_run();
    EVICTING.store(false, Ordering::SeqCst);
}

/// 启动时在后台线程里调用：打开库、做一次性索引迁移、读出总量和上限。
/// 做完这些，界面第一次取图就不用再等迁移和统计。
pub fn warm_up() {
    let _ = with_conn(|conn| {
        let _ = total_bytes(conn);
        let _ = limit_bytes(conn);
    });
    evict_if_needed();
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub count: i64,
    pub bytes: i64,
    pub limit: i64,
    pub dir: String,
    pub default_dir: String,
}

pub fn stats() -> CacheStats {
    let dir = current_dir().to_string_lossy().to_string();
    let ddir = default_dir().to_string_lossy().to_string();
    let (count, bytes, limit) = with_conn(|conn| {
        // 两条都是覆盖索引上的扫描，几万行只要几毫秒（之前 SUM 要回表读 BLOB，要 4.8 秒）
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM thumb", [], |r| r.get(0))
            .unwrap_or(0);
        let bytes: i64 = conn
            .query_row("SELECT COALESCE(SUM(bytes),0) FROM thumb", [], |r| {
                r.get(0)
            })
            .unwrap_or(0);
        let limit = limit_bytes(conn);
        // 顺手校准内存计数，消除长期累积的偏差
        TOTAL_BYTES.store(bytes, Ordering::Relaxed);
        (count, bytes, limit)
    })
    .unwrap_or((0, 0, DEFAULT_LIMIT));

    CacheStats {
        count,
        bytes,
        limit,
        dir,
        default_dir: ddir,
    }
}

pub fn set_limit(bytes: i64) {
    let _ = with_conn(|conn| {
        let _ = conn.execute(
            "INSERT OR REPLACE INTO meta(k,v) VALUES('limit',?1)",
            params![bytes.to_string()],
        );
    });
    LIMIT_BYTES.store(bytes, Ordering::Relaxed);
}

pub fn clear() {
    let _ = with_conn(|conn| {
        let _ = conn.execute("DELETE FROM thumb", []);
        let _ = conn.execute("PRAGMA wal_checkpoint(TRUNCATE);", []);
        let _ = conn.execute("VACUUM", []);
    });
    TOTAL_BYTES.store(0, Ordering::Relaxed);
}
