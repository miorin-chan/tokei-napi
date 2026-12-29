use ignore::{WalkBuilder, WalkState};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Instant, UNIX_EPOCH};
use tokei::{Config as TokeiConfig, LanguageType};

const DEFAULT_MAX_FILES: usize = 50_000;

/// Thread-safe cancellation flag shared between JavaScript AbortSignal and Rust scan tasks.
#[napi]
pub struct CancellationToken {
    flag: Arc<AtomicBool>,
}

impl Default for CancellationToken {
    fn default() -> Self {
        Self::new()
    }
}

#[napi]
impl CancellationToken {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            flag: Arc::new(AtomicBool::new(false)),
        }
    }

    #[napi]
    pub fn cancel(&self) {
        self.flag.store(true, Ordering::Relaxed);
    }

    #[napi]
    pub fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::Relaxed)
    }
}

/// Options controlling directory traversal and tokei counting semantics.
#[napi(object)]
#[derive(Clone, Default)]
pub struct ScanOptions {
    pub include_hidden: Option<bool>,
    pub respect_ignore: Option<bool>,
    pub respect_parents: Option<bool>,
    pub treat_doc_strings_as_comments: Option<bool>,
    pub exclude: Option<Vec<String>>,
    pub max_files: Option<u32>,
}

/// Line breakdown for one embedded language block (for example fenced code inside Markdown).
#[napi(object)]
#[derive(Clone)]
pub struct EmbeddedBlobStat {
    pub language: String,
    pub code: u32,
    pub comments: u32,
    pub blanks: u32,
}

/// Per-file lexical line statistics returned by both full scans and incremental parses.
#[napi(object)]
#[derive(Clone)]
pub struct FileCodeStat {
    pub path: String,
    pub language: String,
    pub code: u32,
    pub comments: u32,
    pub blanks: u32,
    pub blobs: Vec<EmbeddedBlobStat>,
    pub mtime_ms: f64,
    pub size_bytes: f64,
}

/// Result of scanning an entire workspace directory.
#[napi(object)]
pub struct WorkspaceScanResult {
    pub root: String,
    pub files: Vec<FileCodeStat>,
    pub duration_ms: f64,
    pub truncated: bool,
    pub skipped_unrecognized: u32,
}

/// Result of incrementally reparsing a set of workspace-relative file paths.
#[napi(object)]
pub struct ParsedFileBatch {
    pub files: Vec<FileCodeStat>,
    pub removed: Vec<String>,
}

#[derive(Clone)]
struct NormalizedOptions {
    include_hidden: bool,
    respect_ignore: bool,
    respect_parents: bool,
    treat_doc_strings_as_comments: bool,
    exclude_names: Vec<String>,
    exclude_prefixes: Vec<String>,
    max_files: usize,
}

impl NormalizedOptions {
    fn from_opt(opt: Option<ScanOptions>) -> Self {
        let opt = opt.unwrap_or_default();
        let mut exclude_names = Vec::new();
        let mut exclude_prefixes = Vec::new();
        if let Some(raw_excludes) = opt.exclude {
            for item in raw_excludes {
                let cleaned = item
                    .trim()
                    .replace('\\', "/")
                    .trim_start_matches("./")
                    .trim_matches('/')
                    .to_string();
                if cleaned.is_empty() {
                    continue;
                }
                if cleaned.contains('/') {
                    exclude_prefixes.push(cleaned);
                } else {
                    exclude_names.push(cleaned);
                }
            }
        }
        let max_files = opt
            .max_files
            .map(|n| n as usize)
            .filter(|n| *n > 0)
            .unwrap_or(DEFAULT_MAX_FILES);
        let respect_ignore = opt.respect_ignore.unwrap_or(true);
        Self {
            include_hidden: opt.include_hidden.unwrap_or(false),
            respect_ignore,
            respect_parents: opt.respect_parents.unwrap_or(true),
            treat_doc_strings_as_comments: opt.treat_doc_strings_as_comments.unwrap_or(false),
            exclude_names,
            exclude_prefixes,
            max_files,
        }
    }

    fn tokei_config(&self) -> TokeiConfig {
        let mut cfg = TokeiConfig::default();
        cfg.treat_doc_strings_as_comments = Some(self.treat_doc_strings_as_comments);
        cfg
    }

    fn is_excluded(&self, rel: &str) -> bool {
        if rel.split('/').any(|seg| seg == ".git") {
            return true;
        }
        if !self.exclude_names.is_empty()
            && rel
                .split('/')
                .any(|seg| self.exclude_names.iter().any(|name| name == seg))
        {
            return true;
        }
        for prefix in &self.exclude_prefixes {
            if rel == prefix
                || rel
                    .strip_prefix(prefix.as_str())
                    .is_some_and(|rest| rest.starts_with('/'))
            {
                return true;
            }
        }
        false
    }
}

fn to_u32(value: usize) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}

fn normalize_relative_display(path: &Path) -> String {
    let mut parts = Vec::new();
    for component in path.components() {
        if let Component::Normal(seg) = component {
            parts.push(seg.to_string_lossy().into_owned());
        }
    }
    parts.join("/")
}

fn display_root(path: &Path) -> String {
    let s = path.to_string_lossy();
    #[cfg(windows)]
    if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        return rest.to_string();
    }
    s.into_owned()
}

fn validate_and_canonicalize_root(root: &str) -> Result<PathBuf> {
    if root.is_empty() || root.contains('\0') {
        return Err(Error::new(
            Status::InvalidArg,
            format!("ERR_ROOT_NOT_FOUND: invalid root path: {root:?}"),
        ));
    }
    let path = Path::new(root);
    let meta = fs::metadata(path).map_err(|err| {
        Error::new(
            Status::GenericFailure,
            format!("ERR_ROOT_NOT_FOUND: cannot access root {root:?}: {err}"),
        )
    })?;
    if !meta.is_dir() {
        return Err(Error::new(
            Status::InvalidArg,
            format!("ERR_NOT_DIRECTORY: root path is not a directory: {root:?}"),
        ));
    }
    fs::canonicalize(path).map_err(|err| {
        Error::new(
            Status::GenericFailure,
            format!("ERR_ROOT_NOT_FOUND: cannot canonicalize root {root:?}: {err}"),
        )
    })
}

fn metadata_fields(meta: &fs::Metadata) -> (f64, f64) {
    let size_bytes = meta.len() as f64;
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0);
    (mtime_ms, size_bytes)
}

fn collect_blobs(blobs: &BTreeMap<LanguageType, tokei::CodeStats>) -> Vec<EmbeddedBlobStat> {
    blobs
        .iter()
        .map(|(lang, stats)| EmbeddedBlobStat {
            language: lang.name().to_string(),
            code: to_u32(stats.code),
            comments: to_u32(stats.comments),
            blanks: to_u32(stats.blanks),
        })
        .collect()
}

fn parse_single_file(
    path: &Path,
    rel_path: String,
    meta: &fs::Metadata,
    cfg: &TokeiConfig,
) -> Option<FileCodeStat> {
    let lang = LanguageType::from_path(path, cfg)?;
    let report = lang.parse(path.to_path_buf(), cfg).ok()?;
    let (mtime_ms, size_bytes) = metadata_fields(meta);
    let blobs = collect_blobs(&report.stats.blobs);
    Some(FileCodeStat {
        path: rel_path,
        language: lang.name().to_string(),
        code: to_u32(report.stats.code),
        comments: to_u32(report.stats.comments),
        blanks: to_u32(report.stats.blanks),
        blobs,
        mtime_ms,
        size_bytes,
    })
}

fn validate_relative_input(raw: &str) -> Result<String> {
    if raw.is_empty() || raw.contains('\0') {
        return Err(Error::new(
            Status::InvalidArg,
            format!("ERR_PATH_OUTSIDE_ROOT: invalid relative path: {raw:?}"),
        ));
    }
    let normalized_sep = raw.replace('\\', "/");
    let candidate = Path::new(&normalized_sep);
    let mut parts = Vec::new();
    for component in candidate.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(seg) => parts.push(seg.to_string_lossy().into_owned()),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(Error::new(
                    Status::InvalidArg,
                    format!("ERR_PATH_OUTSIDE_ROOT: path escapes root: {raw:?}"),
                ));
            }
        }
    }
    if parts.is_empty() {
        return Err(Error::new(
            Status::InvalidArg,
            format!("ERR_PATH_OUTSIDE_ROOT: empty relative path: {raw:?}"),
        ));
    }
    Ok(parts.join("/"))
}

pub struct ScanDirectoryTask {
    root: String,
    options: NormalizedOptions,
    cancelled: Arc<AtomicBool>,
}

#[napi]
impl Task for ScanDirectoryTask {
    type Output = WorkspaceScanResult;
    type JsValue = WorkspaceScanResult;

    fn compute(&mut self) -> Result<Self::Output> {
        let start = Instant::now();
        if self.cancelled.load(Ordering::Relaxed) {
            return Err(Error::new(
                Status::Cancelled,
                "ERR_ABORTED: scan cancelled before start",
            ));
        }
        let canon_root = validate_and_canonicalize_root(&self.root)?;
        let opts = self.options.clone();
        let cancelled = Arc::clone(&self.cancelled);
        let truncated = Arc::new(AtomicBool::new(false));
        let seen_files = Arc::new(AtomicUsize::new(0));
        let skipped_unrecognized = Arc::new(AtomicUsize::new(0));
        let results: Arc<Mutex<Vec<FileCodeStat>>> = Arc::new(Mutex::new(Vec::new()));
        let root_for_filter = canon_root.clone();
        let opts_for_filter = opts.clone();

        let mut builder = WalkBuilder::new(&canon_root);
        builder
            .hidden(!opts.include_hidden)
            .git_ignore(opts.respect_ignore)
            .git_global(opts.respect_ignore)
            .git_exclude(opts.respect_ignore)
            .ignore(opts.respect_ignore)
            .parents(opts.respect_ignore && opts.respect_parents)
            .add_custom_ignore_filename(".tokeignore")
            .follow_links(false)
            .filter_entry(move |entry| {
                if entry.depth() == 0 {
                    return true;
                }
                let Ok(rel) = entry.path().strip_prefix(&root_for_filter) else {
                    return false;
                };
                let rel_str = normalize_relative_display(rel);
                if rel_str.is_empty() {
                    return true;
                }
                !opts_for_filter.is_excluded(&rel_str)
            });

        let tokei_cfg = Arc::new(opts.tokei_config());
        let max_files = opts.max_files;

        struct ThreadBatch {
            local: Vec<FileCodeStat>,
            skipped: usize,
            results: Arc<Mutex<Vec<FileCodeStat>>>,
            skipped_total: Arc<AtomicUsize>,
        }

        impl Drop for ThreadBatch {
            fn drop(&mut self) {
                if !self.local.is_empty() {
                    if let Ok(mut guard) = self.results.lock() {
                        guard.append(&mut self.local);
                    }
                }
                if self.skipped > 0 {
                    self.skipped_total.fetch_add(self.skipped, Ordering::Relaxed);
                    self.skipped = 0;
                }
            }
        }

        builder.build_parallel().run(|| {
            let cancelled = Arc::clone(&cancelled);
            let truncated = Arc::clone(&truncated);
            let seen_files = Arc::clone(&seen_files);
            let root = canon_root.clone();
            let cfg = Arc::clone(&tokei_cfg);
            let mut batch = ThreadBatch {
                local: Vec::with_capacity(64),
                skipped: 0,
                results: Arc::clone(&results),
                skipped_total: Arc::clone(&skipped_unrecognized),
            };

            Box::new(move |entry_res| {
                if cancelled.load(Ordering::Relaxed) {
                    return WalkState::Quit;
                }
                let Ok(entry) = entry_res else {
                    return WalkState::Continue;
                };
                let Some(file_type) = entry.file_type() else {
                    return WalkState::Continue;
                };
                if !file_type.is_file() {
                    return WalkState::Continue;
                }
                let count = seen_files.fetch_add(1, Ordering::Relaxed);
                if count >= max_files {
                    truncated.store(true, Ordering::Relaxed);
                    return WalkState::Quit;
                }
                let Ok(rel) = entry.path().strip_prefix(&root) else {
                    return WalkState::Continue;
                };
                let rel_str = normalize_relative_display(rel);
                let Ok(meta) = entry.metadata() else {
                    return WalkState::Continue;
                };
                match parse_single_file(entry.path(), rel_str, &meta, &cfg) {
                    Some(stat) => {
                        batch.local.push(stat);
                        if batch.local.len() >= 128 {
                            if let Ok(mut guard) = batch.results.lock() {
                                guard.append(&mut batch.local);
                            }
                        }
                    }
                    None => {
                        batch.skipped += 1;
                        if batch.skipped >= 128 {
                            batch.skipped_total.fetch_add(batch.skipped, Ordering::Relaxed);
                            batch.skipped = 0;
                        }
                    }
                }
                WalkState::Continue
            })
        });

        if self.cancelled.load(Ordering::Relaxed) {
            return Err(Error::new(
                Status::Cancelled,
                "ERR_ABORTED: scan cancelled",
            ));
        }

        let mut files = results
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "ERR_LOCK_POISONED"))?
            .drain(..)
            .collect::<Vec<_>>();
        files.sort_by(|a, b| a.path.cmp(&b.path));

        Ok(WorkspaceScanResult {
            root: display_root(&canon_root),
            files,
            duration_ms: start.elapsed().as_secs_f64() * 1000.0,
            truncated: truncated.load(Ordering::Relaxed),
            skipped_unrecognized: to_u32(skipped_unrecognized.load(Ordering::Relaxed)),
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct ParseFilesTask {
    root: String,
    relative_paths: Vec<String>,
    options: NormalizedOptions,
}

#[napi]
impl Task for ParseFilesTask {
    type Output = ParsedFileBatch;
    type JsValue = ParsedFileBatch;

    fn compute(&mut self) -> Result<Self::Output> {
        let canon_root = validate_and_canonicalize_root(&self.root)?;
        let cfg = self.options.tokei_config();
        let mut files_by_path: BTreeMap<String, FileCodeStat> = BTreeMap::new();
        let mut removed_set: BTreeSet<String> = BTreeSet::new();

        for raw in &self.relative_paths {
            let rel = validate_relative_input(raw)?;
            let target = rel.split('/').fold(canon_root.clone(), |mut acc, seg| {
                acc.push(seg);
                acc
            });

            let Ok(resolved) = fs::canonicalize(&target) else {
                // Missing file or broken symlink.
                removed_set.insert(rel);
                continue;
            };
            let Ok(stripped) = resolved.strip_prefix(&canon_root) else {
                return Err(Error::new(
                    Status::InvalidArg,
                    format!("ERR_PATH_OUTSIDE_ROOT: resolved path escapes root: {raw:?}"),
                ));
            };
            let canon_rel = normalize_relative_display(stripped);
            if canon_rel.is_empty() {
                removed_set.insert(rel);
                continue;
            }
            let Ok(meta) = fs::metadata(&resolved) else {
                if canon_rel != rel {
                    removed_set.insert(canon_rel);
                }
                removed_set.insert(rel);
                continue;
            };
            if !meta.is_file() {
                if canon_rel != rel {
                    removed_set.insert(canon_rel);
                }
                removed_set.insert(rel);
                continue;
            }
            match parse_single_file(&resolved, canon_rel.clone(), &meta, &cfg) {
                Some(stat) => {
                    if canon_rel != rel {
                        removed_set.insert(rel);
                    }
                    files_by_path.insert(canon_rel, stat);
                }
                None => {
                    if canon_rel != rel {
                        removed_set.insert(canon_rel);
                    }
                    removed_set.insert(rel);
                }
            }
        }

        for present in files_by_path.keys() {
            removed_set.remove(present);
        }
        let files = files_by_path.into_values().collect();
        let removed = removed_set.into_iter().collect();

        Ok(ParsedFileBatch { files, removed })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

/// Scan a directory asynchronously on the Node-API worker pool with cooperative cancellation.
#[napi]
pub fn scan_directory_native(
    root: String,
    options: Option<ScanOptions>,
    token: Option<&CancellationToken>,
) -> AsyncTask<ScanDirectoryTask> {
    let cancelled = token
        .map(|t| Arc::clone(&t.flag))
        .unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
    AsyncTask::new(ScanDirectoryTask {
        root,
        options: NormalizedOptions::from_opt(options),
        cancelled,
    })
}

/// Incrementally reparse known workspace-relative paths with strict root containment checks.
#[napi]
pub fn parse_files_native(
    root: String,
    relative_paths: Vec<String>,
    options: Option<ScanOptions>,
) -> AsyncTask<ParseFilesTask> {
    AsyncTask::new(ParseFilesTask {
        root,
        relative_paths,
        options: NormalizedOptions::from_opt(options),
    })
}
