use serde::Serialize;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};
use std::sync::mpsc::{sync_channel, RecvTimeoutError};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_FILES: usize = 200_000;
const WRITER_CHANNEL_CAP: usize = 128;
const WRITER_BATCH_SIZE: usize = 64;
const WRITER_FLUSH_MS: u64 = 120;

const OK_EXTS: &[&str] = &[
    "psd", "psb", "jpg", "jpeg", "jfif", "png", "webp", "bmp", "gif", "ico", "tif", "tiff",
];

const SKIP_DIRS: &[&str] = &[
    "node_modules",
    "$RECYCLE.BIN",
    "System Volume Information",
    ".git",
    ".svn",
];

fn default_workers() -> usize {
    let cpus = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(8);
    (cpus / 2).clamp(4, 12)
}

#[cfg(windows)]
fn lower_thread_priority() {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentThread() -> isize;
        fn SetThreadPriority(h_thread: isize, n_priority: i32) -> i32;
    }
    const THREAD_PRIORITY_BELOW_NORMAL: i32 = -1;
    unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    }
}

#[cfg(not(windows))]
fn lower_thread_priority() {}

struct WorkItem {
    path: String,
    key: String,
}

pub struct Ctl {
    running: AtomicBool,
    paused: AtomicBool,
    cancel: AtomicBool,
    total: AtomicUsize,
    done: AtomicUsize,
    skipped: AtomicUsize,
    failed: AtomicUsize,
    path: Mutex<String>,
    roots: Mutex<Vec<String>>,
    workers: AtomicUsize,
}

static CTL: OnceLock<Arc<Ctl>> = OnceLock::new();

fn ctl() -> &'static Arc<Ctl> {
    CTL.get_or_init(|| {
        Arc::new(Ctl {
            running: AtomicBool::new(false),
            paused: AtomicBool::new(false),
            cancel: AtomicBool::new(false),
            total: AtomicUsize::new(0),
            done: AtomicUsize::new(0),
            skipped: AtomicUsize::new(0),
            failed: AtomicUsize::new(0),
            path: Mutex::new(String::new()),
            roots: Mutex::new(Vec::new()),
            workers: AtomicUsize::new(default_workers()),
        })
    })
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub running: bool,
    pub paused: bool,
    pub total: usize,
    pub done: usize,
    pub skipped: usize,
    pub failed: usize,
    pub path: String,
    pub roots: Vec<String>,
    pub workers: usize,
}

pub fn status() -> Status {
    let c = ctl();
    Status {
        running: c.running.load(Ordering::Relaxed),
        paused: c.paused.load(Ordering::Relaxed),
        total: c.total.load(Ordering::Relaxed),
        done: c.done.load(Ordering::Relaxed),
        skipped: c.skipped.load(Ordering::Relaxed),
        failed: c.failed.load(Ordering::Relaxed),
        path: c.path.lock().map(|s| s.clone()).unwrap_or_default(),
        roots: c.roots.lock().map(|v| v.clone()).unwrap_or_default(),
        workers: c.workers.load(Ordering::Relaxed),
    }
}

fn collect(
    root: &str,
    existing: &HashSet<String>,
    cancel: &AtomicBool,
    out: &mut Vec<WorkItem>,
    seen: &mut HashSet<String>,
    total_found: &mut usize,
    pre_skipped: &mut usize,
    limit: usize,
) {
    let mut stack: Vec<PathBuf> = vec![PathBuf::from(root)];

    while let Some(dir) = stack.pop() {
        if cancel.load(Ordering::Relaxed) {
            return;
        }
        let rd = match std::fs::read_dir(&dir) {
            Ok(r) => r,
            Err(_) => continue,
        };
        for item in rd.flatten() {
            if cancel.load(Ordering::Relaxed) {
                return;
            }
            let name = item.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || SKIP_DIRS.iter().any(|s| s.eq_ignore_ascii_case(&name)) {
                continue;
            }
            let p = item.path();
            let md = match item.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            if md.is_dir() {
                stack.push(p);
                continue;
            }
            let ext = p
                .extension()
                .map(|e| e.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            if !OK_EXTS.contains(&ext.as_str()) {
                continue;
            }
            let full = p.to_string_lossy().to_string();
            if !seen.insert(full.to_lowercase()) {
                continue;
            }
            *total_found += 1;

            // 直接复用遍历拿到的 metadata 计算 key，省掉每个文件一次重复 stat
            if let Ok(modified) = md.modified() {
                if let Ok(dur) = modified.duration_since(UNIX_EPOCH) {
                    let key = crate::cache::key_for(&full, dur.as_millis() as i64, md.len() as i64);
                    if existing.contains(&key) {
                        *pre_skipped += 1;
                    } else {
                        out.push(WorkItem { path: full, key });
                    }
                }
            }
            if *total_found >= limit {
                return;
            }
        }
    }
}

/// 收集多个根目录的待生成文件，同时在内存中跳过已缓存 key 并跨目录去重
fn collect_many(
    roots: &[String],
    limit: usize,
    existing: &HashSet<String>,
    cancel: &AtomicBool,
) -> (Vec<WorkItem>, usize, usize) {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut total_found = 0usize;
    let mut pre_skipped = 0usize;
    for r in roots {
        collect(
            r,
            existing,
            cancel,
            &mut out,
            &mut seen,
            &mut total_found,
            &mut pre_skipped,
            limit,
        );
        if total_found >= limit || cancel.load(Ordering::Relaxed) {
            break;
        }
    }
    (out, total_found, pre_skipped)
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AutoStatus {
    pub enabled: bool,
    pub interval_min: usize,
    pub paths: Vec<String>,
    pub last_run: i64,
    pub next_run: i64,
}

pub struct AutoCtl {
    enabled: AtomicBool,
    interval_min: AtomicUsize,
    last_run: AtomicI64,
    next_run: AtomicI64,
    paths: Mutex<Vec<String>>,
}

static AUTO: OnceLock<Arc<AutoCtl>> = OnceLock::new();

fn auto() -> &'static Arc<AutoCtl> {
    AUTO.get_or_init(|| {
        let c = Arc::new(AutoCtl {
            enabled: AtomicBool::new(false),
            interval_min: AtomicUsize::new(5),
            last_run: AtomicI64::new(0),
            next_run: AtomicI64::new(0),
            paths: Mutex::new(Vec::new()),
        });
        let worker = c.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(15));
            let c = &worker;
            if !c.enabled.load(Ordering::Relaxed) {
                continue;
            }
            let now = now_ms();
            if now < c.next_run.load(Ordering::Relaxed) {
                continue;
            }
            let interval = (c.interval_min.load(Ordering::Relaxed).max(1) as i64) * 60_000;
            c.next_run.store(now + interval, Ordering::Relaxed);
            let paths = c.paths.lock().map(|p| p.clone()).unwrap_or_default();
            if paths.is_empty() {
                continue;
            }
            // 已有任务在跑就跳过这一轮
            if ctl().running.load(Ordering::Relaxed) {
                continue;
            }
            c.last_run.store(now, Ordering::Relaxed);
            let _ = start(paths, default_workers(), 0);
        });
        c
    })
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn auto_status() -> AutoStatus {
    let a = auto();
    AutoStatus {
        enabled: a.enabled.load(Ordering::Relaxed),
        interval_min: a.interval_min.load(Ordering::Relaxed),
        paths: a.paths.lock().map(|p| p.clone()).unwrap_or_default(),
        last_run: a.last_run.load(Ordering::Relaxed),
        next_run: a.next_run.load(Ordering::Relaxed),
    }
}

pub fn auto_set(enabled: bool, interval_min: usize, paths: Vec<String>) -> AutoStatus {
    let a = auto();
    a.enabled.store(enabled, Ordering::Relaxed);
    a.interval_min
        .store(interval_min.clamp(1, 240), Ordering::Relaxed);
    if let Ok(mut p) = a.paths.lock() {
        *p = paths;
    }
    let now = now_ms();
    a.next_run
        .store(now + (interval_min.max(1) as i64) * 60_000, Ordering::Relaxed);
    auto_status()
}

pub fn start(paths: Vec<String>, workers: usize, limit: usize) -> Status {
    let c = ctl();
    if c.running.load(Ordering::Relaxed) {
        return status();
    }
    if paths.is_empty() {
        return status();
    }

    let workers = workers.clamp(1, 24);
    let cap = if limit == 0 {
        MAX_FILES
    } else {
        limit.min(MAX_FILES)
    };

    c.cancel.store(false, Ordering::Relaxed);
    c.paused.store(false, Ordering::Relaxed);
    c.done.store(0, Ordering::Relaxed);
    c.skipped.store(0, Ordering::Relaxed);
    c.failed.store(0, Ordering::Relaxed);
    c.total.store(0, Ordering::Relaxed);
    c.workers.store(workers, Ordering::Relaxed);
    if let Ok(mut p) = c.path.lock() {
        *p = paths[0].clone();
    }
    if let Ok(mut r) = c.roots.lock() {
        *r = paths.clone();
    }
    c.running.store(true, Ordering::Relaxed);

    std::thread::spawn(move || {
        // 一次性读取已有缓存 key（走覆盖索引不读 BLOB），后续全部在内存中 O(1) 跳过
        let existing = crate::cache::all_keys();
        let (work_items, total_found, pre_skipped) =
            collect_many(&paths, cap, &existing, &c.cancel);
        drop(existing);

        c.total.store(total_found, Ordering::Relaxed);
        c.skipped.store(pre_skipped, Ordering::Relaxed);

        if work_items.is_empty() || c.cancel.load(Ordering::Relaxed) {
            c.running.store(false, Ordering::Relaxed);
            c.paused.store(false, Ordering::Relaxed);
            return;
        }

        let (tx, rx) = sync_channel::<(String, Vec<u8>)>(WRITER_CHANNEL_CAP);

        // 单个写库线程按批提交事务，解码线程全程零 SQLite 锁竞争
        let writer_handle = std::thread::spawn(move || {
            lower_thread_priority();
            let mut batch: Vec<(String, Vec<u8>)> = Vec::with_capacity(WRITER_BATCH_SIZE);
            let flush = |b: &mut Vec<(String, Vec<u8>)>| {
                if b.is_empty() {
                    return;
                }
                let n = crate::cache::put_batch_disk_only(b);
                b.clear();
                if n > 0 {
                    ctl().done.fetch_add(n, Ordering::Relaxed);
                    let _ = crate::cache::evict_if_needed();
                }
            };

            loop {
                match rx.recv_timeout(Duration::from_millis(WRITER_FLUSH_MS)) {
                    Ok(item) => {
                        batch.push(item);
                        if batch.len() >= WRITER_BATCH_SIZE {
                            flush(&mut batch);
                        }
                    }
                    Err(RecvTimeoutError::Timeout) => {
                        flush(&mut batch);
                    }
                    Err(RecvTimeoutError::Disconnected) => {
                        flush(&mut batch);
                        break;
                    }
                }
            }
        });

        let work_items = Arc::new(work_items);
        let cursor = Arc::new(AtomicUsize::new(0));
        let spawn_n = workers.min(work_items.len());
        let mut handles = Vec::with_capacity(spawn_n);

        for _ in 0..spawn_n {
            let items = work_items.clone();
            let cursor = cursor.clone();
            let tx = tx.clone();
            handles.push(std::thread::spawn(move || {
                lower_thread_priority();
                loop {
                    let c = ctl();
                    if c.cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    while c.paused.load(Ordering::Relaxed) && !c.cancel.load(Ordering::Relaxed) {
                        std::thread::sleep(Duration::from_millis(120));
                    }
                    if c.cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    let i = cursor.fetch_add(1, Ordering::Relaxed);
                    if i >= items.len() {
                        break;
                    }
                    let item = &items[i];
                    match crate::commands::render_thumb_record(&item.path) {
                        Ok(buf) => {
                            if tx.send((item.key.clone(), buf)).is_err() {
                                break;
                            }
                        }
                        Err(_) => {
                            c.failed.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                }
            }));
        }
        drop(tx);

        for h in handles {
            let _ = h.join();
        }
        let _ = writer_handle.join();

        let c = ctl();
        c.running.store(false, Ordering::Relaxed);
        c.paused.store(false, Ordering::Relaxed);
    });

    status()
}

pub fn pause() -> Status {
    let c = ctl();
    if c.running.load(Ordering::Relaxed) {
        c.paused.store(true, Ordering::Relaxed);
    }
    status()
}

pub fn resume() -> Status {
    let c = ctl();
    c.paused.store(false, Ordering::Relaxed);
    status()
}

pub fn stop() -> Status {
    let c = ctl();
    c.cancel.store(true, Ordering::Relaxed);
    c.paused.store(false, Ordering::Relaxed);
    status()
}
