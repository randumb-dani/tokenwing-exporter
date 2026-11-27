use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Default, Clone)]
struct RunState {
    child_pid: Arc<Mutex<Option<u32>>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportRequest {
    repo_root: Option<String>,
    source_gguf: String,
    python_exe: String,
    mode: String, // "model" | "sidecar"
    // model mode
    out_model: Option<String>,
    correction: Option<String>,
    vram_list: Option<String>,
    usage_seed: Option<String>,
    layer_order: Option<String>,
    no_check: Option<bool>,
    // sidecar mode
    out_sidecar: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VramListRequest {
    repo_root: Option<String>,
    python_exe: String,
    out_path: String,
    recordings: Vec<String>,
    top: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsageSeedRequest {
    repo_root: Option<String>,
    python_exe: String,
    out_path: String,
    recordings: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LayerOrderRequest {
    out_path: String,
    arch: String,
    order: Vec<i32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TraceRequest {
    repo_root: Option<String>,
    trace_bin: Option<String>,
    model: String,
    out_prefix: String,
    prompt_file: Option<String>,
    prompt_text: Option<String>,
    n_tokens: Option<i32>,
    ctx: Option<i32>,
    batch: Option<i32>,
    extra_args: Option<String>,
    moe_stream: Option<String>,
    record_correction: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CorrectionRequest {
    repo_root: Option<String>,
    python_exe: String,
    action: String, // "make" | "check_reproduce" | "check_selftest"
    model: Option<String>,
    train: Option<String>,
    kinds: Option<String>,
    out: Option<String>,
    out_all: Option<String>,
    pairs: Option<String>,
    work: Option<String>,
    group: Option<i32>,
    // check args (passed as extra)
    extra_args: Option<String>,
}

fn non_empty(opt: &Option<String>) -> Option<String> {
    opt.as_ref().and_then(|s| {
        let t = s.trim();
        if t.is_empty() { None } else { Some(t.to_string()) }
    })
}

fn find_repo_root(app: &AppHandle, provided: &Option<String>) -> Option<PathBuf> {
    if let Some(p) = non_empty(provided) {
        let pb = PathBuf::from(p);
        if pb.join("tokenwing-tools/experts/make_model_file.py").exists() {
            return Some(pb);
        }
    }
    // try cwd
    if let Ok(cwd) = std::env::current_dir() {
        let mut cur = Some(cwd.as_path());
        while let Some(c) = cur {
            if c.join("tokenwing-tools/experts/make_model_file.py").exists() {
                return Some(c.to_path_buf());
            }
            cur = c.parent();
        }
    }
    // try executable dir ancestors
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent();
        while let Some(c) = cur {
            if c.join("tokenwing-tools/experts/make_model_file.py").exists() {
                return Some(c.to_path_buf());
            }
            cur = c.parent();
        }
    }
    // try resource dir
    if let Ok(res) = app.path().resource_dir() {
        if res.join("tokenwing-tools/experts/make_model_file.py").exists() {
            return Some(res);
        }
    }
    None
}

fn emit_line(app: &AppHandle, line: String) {
    let _ = app.emit("export-log", line);
}

fn shell_quote_join(program: &str, args: &[String]) -> String {
    let mut parts = vec![program.to_string()];
    for a in args {
        if a.contains(' ') || a.contains('"') { parts.push(format!("\"{}\"", a.replace('"', "\\\""))); } else { parts.push(a.clone()); }
    }
    parts.join(" ")
}

fn run_command(app: &AppHandle, state: &RunState, program: &str, args: &[String], cwd: &Path) -> Result<(), String> {
    run_command_env(app, state, program, args, cwd, &[])
}

fn run_command_env(app: &AppHandle, state: &RunState, program: &str, args: &[String], cwd: &Path, envs: &[(&str, &str)]) -> Result<(), String> {
    emit_line(app, format!("$ {}", shell_quote_join(program, args)));

    let mut cmd = Command::new(program);
    for (k, v) in envs { cmd.env(k, v); }
    let mut child = cmd
        .args(args)
        .current_dir(cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to start '{}': {}", program, e))?;

    {
        let mut pid = state.child_pid.lock().unwrap();
        *pid = Some(child.id());
    }

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let app_out = app.clone();
    let h_out = thread::spawn(move || {
        if let Some(out) = stdout {
            let reader = BufReader::new(out);
            for line in reader.lines().map_while(Result::ok) {
                let _ = app_out.emit("export-log", line);
            }
        }
    });
    let app_err = app.clone();
    let h_err = thread::spawn(move || {
        if let Some(err) = stderr {
            let reader = BufReader::new(err);
            for line in reader.lines().map_while(Result::ok) {
                let _ = app_err.emit("export-log", line);
            }
        }
    });

    let _ = h_out.join();
    let _ = h_err.join();
    let status = child.wait().map_err(|e| format!("Failed to wait for process: {}", e))?;
    {
        let mut pid = state.child_pid.lock().unwrap();
        *pid = None;
    }
    if status.success() { Ok(()) } else { Err(format!("Command exited with status {}", status)) }
}

fn split_extra_args(s: &Option<String>) -> Vec<String> {
    // simple whitespace split with basic quote support
    let mut out = Vec::new();
    let Some(src) = s.as_ref() else { return out; };
    let mut cur = String::new();
    let mut chars = src.chars().peekable();
    let mut in_q: Option<char> = None;
    while let Some(c) = chars.next() {
        match in_q {
            Some(q) if c == q => { in_q = None; }
            Some(_) => cur.push(c),
            None if c == '"' || c == '\'' => { in_q = Some(c); }
            None if c.is_whitespace() => { if !cur.is_empty() { out.push(std::mem::take(&mut cur)); } }
            None => cur.push(c),
        }
    }
    if !cur.is_empty() { out.push(cur); }
    out
}

fn scripts_dir(repo: &Path, sub: &str) -> PathBuf {
    repo.join("tokenwing-tools").join(sub)
}

fn resolve_trace_bin(repo: &Path, provided: &Option<String>) -> Option<PathBuf> {
    if let Some(p) = non_empty(provided) {
        let pb = PathBuf::from(&p);
        if pb.exists() { return Some(pb); }
    }
    let names = if cfg!(windows) { vec!["llama-moe-trace.exe", "llama-moe-trace"] } else { vec!["llama-moe-trace"] };
    let dirs = [
        repo.join("build/bin"),
        repo.join("build/bin/Release"),
        repo.join("build/bin/RelWithDebInfo"),
        repo.join("build/bin/Debug"),
        repo.join("build/Release/bin"),
    ];
    for d in dirs {
        for n in &names {
            let p = d.join(n);
            if p.exists() { return Some(p); }
        }
    }
    None
}

fn do_export(app: &AppHandle, state: &RunState, req: ExportRequest) -> Result<String, String> {
    // log input summary (paths only, not contents)
    emit_line(app, format!("Source: {}", req.source_gguf));
    emit_line(app, format!("Mode: {}", req.mode));
    if let Some(v) = non_empty(&req.correction) { emit_line(app, format!("Correction: {}", v)); }
    if let Some(v) = non_empty(&req.vram_list) { emit_line(app, format!("VRAM list: {}", v)); }
    if let Some(v) = non_empty(&req.usage_seed) { emit_line(app, format!("Usage seed: {}", v)); }
    if let Some(v) = non_empty(&req.layer_order) { emit_line(app, format!("Layer order: {}", v)); }
    let repo = find_repo_root(app, &req.repo_root)
        .ok_or_else(|| "Could not find repo root. Set 'Repo root' to the TokenWing repository directory (it must contain tokenwing-tools/experts).".to_string())?;
    emit_line(app, format!("Using repo root: {}", repo.display()));

    let src = PathBuf::from(&req.source_gguf);
    if !src.exists() { return Err(format!("Source GGUF not found: {}", src.display())); }

    let py = req.python_exe.trim();
    let py = if py.is_empty() { "python" } else { py };
    let tools = scripts_dir(&repo, "experts");

    match req.mode.as_str() {
        "model" => {
            let out = non_empty(&req.out_model).ok_or_else(|| "Output model file is required".to_string())?;
            let script = tools.join("make_model_file.py");
            if !script.exists() { return Err(format!("Script not found: {}", script.display())); }
            let mut args: Vec<String> = vec![script.to_string_lossy().to_string(), req.source_gguf.clone(), "-o".to_string(), out.clone()];
            if let Some(v) = non_empty(&req.correction) { args.push("--correction".into()); args.push(v); }
            if let Some(v) = non_empty(&req.vram_list) { args.push("--vram-list".into()); args.push(v); }
            if let Some(v) = non_empty(&req.usage_seed) { args.push("--usage-seed".into()); args.push(v); }
            if let Some(v) = non_empty(&req.layer_order) { args.push("--layer-order".into()); args.push(v); }
            if req.no_check.unwrap_or(false) { args.push("--no-check".into()); }
            run_command(app, state, py, &args, &repo)?;
            Ok(format!("\nDone. TokenWing model written to: {}", out))
        }
        "sidecar" => {
            let out = non_empty(&req.out_sidecar).ok_or_else(|| "Output sidecar path is required".to_string())?;
            let out_path = PathBuf::from(&out);
            let index_path = out_path.with_extension("index.json");
            let sidecar_json = {
                let s = out_path.to_string_lossy().to_string();
                if s.ends_with(".json") { PathBuf::from(s) } else { PathBuf::from(format!("{}.json", s)) }
            };
            let idx_script = tools.join("expert_index.py");
            let repack_script = tools.join("expert_repack.py");
            let verify_script = tools.join("verify_sidecar.py");
            for s in [&idx_script, &repack_script, &verify_script] {
                if !s.exists() { return Err(format!("Script not found: {}", s.display())); }
            }
            emit_line(app, "\n--- Step 1/3: expert_index.py ---".into());
            run_command(app, state, py, &[idx_script.to_string_lossy().to_string(), req.source_gguf.clone(), "-o".into(), index_path.to_string_lossy().to_string()], &repo)?;
            emit_line(app, "\n--- Step 2/3: expert_repack.py ---".into());
            run_command(app, state, py, &[repack_script.to_string_lossy().to_string(), req.source_gguf.clone(), "--index".into(), index_path.to_string_lossy().to_string(), "-o".into(), out.clone()], &repo)?;
            emit_line(app, "\n--- Step 3/3: verify_sidecar.py ---".into());
            run_command(app, state, py, &[verify_script.to_string_lossy().to_string(), index_path.to_string_lossy().to_string(), sidecar_json.to_string_lossy().to_string()], &repo)?;
            Ok(format!("\nDone. Sidecar written: {} (metadata: {})", out, sidecar_json.display()))
        }
        other => Err(format!("Unknown mode: {}", other)),
    }
}

fn do_vram_list(app: &AppHandle, state: &RunState, req: VramListRequest) -> Result<String, String> {
    let repo = find_repo_root(app, &req.repo_root).ok_or_else(|| "Could not find repo root (needs tokenwing-tools/experts).".to_string())?;
    let py = if req.python_exe.trim().is_empty() { "python" } else { req.python_exe.trim() };
    let script = scripts_dir(&repo, "experts").join("make_vram_list.py");
    if !script.exists() { return Err(format!("Script not found: {}", script.display())); }
    let recs: Vec<String> = req.recordings.into_iter().filter(|s| !s.trim().is_empty()).collect();
    if recs.is_empty() { return Err("At least one recording prefix is required".into()); }
    let mut args = vec![script.to_string_lossy().to_string(), req.out_path.clone()];
    args.extend(recs);
    if let Some(t) = req.top { args.push("--top".into()); args.push(t.to_string()); }
    run_command(app, state, py, &args, &repo)?;
    Ok(format!("\nDone. VRAM expert list written to: {}", req.out_path))
}

fn do_usage_seed(app: &AppHandle, state: &RunState, req: UsageSeedRequest) -> Result<String, String> {
    let repo = find_repo_root(app, &req.repo_root).ok_or_else(|| "Could not find repo root (needs tokenwing-tools/experts).".to_string())?;
    let py = if req.python_exe.trim().is_empty() { "python" } else { req.python_exe.trim() };
    let script = scripts_dir(&repo, "experts").join("make_usage_seed.py");
    if !script.exists() { return Err(format!("Script not found: {}", script.display())); }
    let recs: Vec<String> = req.recordings.into_iter().filter(|s| !s.trim().is_empty()).collect();
    if recs.is_empty() { return Err("At least one recording prefix is required".into()); }
    let mut args = vec![script.to_string_lossy().to_string(), req.out_path.clone()];
    args.extend(recs);
    run_command(app, state, py, &args, &repo)?;
    Ok(format!("\nDone. Usage seed written to: {}", req.out_path))
}

fn do_layer_order(_app: &AppHandle, req: LayerOrderRequest) -> Result<String, String> {
    if req.arch.trim().is_empty() { return Err("Architecture name is required".into()); }
    if req.order.is_empty() { return Err("Layer order list is required (comma/space separated streamed layer indices)".into()); }
    let obj = serde_json::json!({
        "format": "tokenwing layer order v1",
        "arch": req.arch.trim(),
        "order": req.order
    });
    let text = serde_json::to_string_pretty(&obj).map_err(|e| e.to_string())? + "\n";
    if let Some(parent) = Path::new(&req.out_path).parent() { if !parent.as_os_str().is_empty() { std::fs::create_dir_all(parent).map_err(|e| format!("Failed to create output directory: {}", e))?; } }
    std::fs::write(&req.out_path, text).map_err(|e| format!("Failed to write {}: {}", req.out_path, e))?;
    Ok(format!("\nDone. Layer order written to: {}", req.out_path))
}

fn do_trace(app: &AppHandle, state: &RunState, req: TraceRequest) -> Result<String, String> {
    let repo = find_repo_root(app, &req.repo_root).ok_or_else(|| "Could not find repo root. Set the repo root in Settings to a TokenWing checkout (must contain tokenwing-tools/).".to_string())?;
    let bin = resolve_trace_bin(&repo, &req.trace_bin).ok_or_else(|| "llama-moe-trace binary not found. Set its path or build it (e.g. build/bin/llama-moe-trace[.exe]).".to_string())?;
    if req.model.trim().is_empty() { return Err("Model path is required".into()); }
    if req.out_prefix.trim().is_empty() { return Err("Output recording prefix (-o) is required".into()); }
    if let Some(parent) = Path::new(&req.out_prefix).parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| format!("Failed to create recording directory {}: {}", parent.display(), e))?;
        }
    }
    if non_empty(&req.prompt_file).is_none() && non_empty(&req.prompt_text).is_none() {
        return Err("Provide a prompt file (-f) or prompt text (-p)".into());
    }
    let mut args: Vec<String> = vec!["-m".into(), req.model.clone(), "-o".into(), req.out_prefix.clone()];
    if let Some(f) = non_empty(&req.prompt_file) { args.push("-f".into()); args.push(f); }
    if let Some(p) = non_empty(&req.prompt_text) { args.push("-p".into()); args.push(p); }
    if let Some(n) = req.n_tokens { args.push("-n".into()); args.push(n.to_string()); }
    if let Some(c) = req.ctx { args.push("-c".into()); args.push(c.to_string()); }
    if let Some(b) = req.batch { args.push("-b".into()); args.push(b.to_string()); }
    if let Some(ms) = non_empty(&req.moe_stream) { args.push("--moe-stream".into()); args.push(ms); }
    args.extend(split_extra_args(&req.extra_args));

    let bin_s = bin.to_string_lossy().to_string();
    if req.record_correction.unwrap_or(false) {
        run_command_env(app, state, &bin_s, &args, &repo, &[("MOE_STREAM_TEST_REC_RLOGITS", "1")])?;
    } else {
        run_command(app, state, &bin_s, &args, &repo)?;
    }
    Ok(format!("\nDone. Recording written with prefix: {}", req.out_prefix))
}

fn do_correction(app: &AppHandle, state: &RunState, req: CorrectionRequest) -> Result<String, String> {
    let repo = find_repo_root(app, &req.repo_root).ok_or_else(|| "Could not find repo root".to_string())?;
    let py = if req.python_exe.trim().is_empty() { "python" } else { req.python_exe.trim() };
    let cdir = scripts_dir(&repo, "correction");
    match req.action.as_str() {
        "make" => {
            let script = cdir.join("make_correction.py");
            if !script.exists() { return Err(format!("Script not found: {}", script.display())); }
            let model = non_empty(&req.model).ok_or_else(|| "--model is required".to_string())?;
            let train = non_empty(&req.train).ok_or_else(|| "--train (recording list file) is required".to_string())?;
            let kinds = non_empty(&req.kinds).ok_or_else(|| "--kinds is required".to_string())?;
            let out = non_empty(&req.out).ok_or_else(|| "--out is required".to_string())?;
            let mut args = vec![script.to_string_lossy().to_string(), "--model".into(), model, "--train".into(), train, "--kinds".into(), kinds, "--out".into(), out.clone()];
            if let Some(v) = non_empty(&req.out_all) { args.push("--out-all".into()); args.push(v); }
            if let Some(v) = non_empty(&req.pairs) { args.push("--pairs".into()); args.push(v); }
            if let Some(v) = non_empty(&req.work) { args.push("--work".into()); args.push(v); }
            if let Some(g) = req.group { args.push("--group".into()); args.push(g.to_string()); }
            args.extend(split_extra_args(&req.extra_args));
            run_command(app, state, py, &args, &repo)?;
            Ok(format!("\nDone. Correction file written to: {}", out))
        }
        "check_reproduce" | "check_selftest" => {
            let script = cdir.join("check_correction.py");
            if !script.exists() { return Err(format!("Script not found: {}", script.display())); }
            let sub = if req.action == "check_selftest" { "selftest" } else { "reproduce" };
            let mut args = vec![script.to_string_lossy().to_string(), sub.into()];
            args.extend(split_extra_args(&req.extra_args));
            run_command(app, state, py, &args, &repo)?;
            Ok("\nDone.".into())
        }
        other => Err(format!("Unknown correction action: {}", other)),
    }
}

#[tauri::command]
fn detect_repo_root(app: AppHandle) -> Option<String> {
    find_repo_root(&app, &None).map(|p| p.to_string_lossy().to_string())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct EnvInfo {
    repo_path: Option<String>,
    python_version: Option<String>,
    trace_bin: Option<String>,
}

#[tauri::command]
fn check_env(app: AppHandle, repo_root: Option<String>, python_exe: String, trace_bin: Option<String>) -> EnvInfo {
    let repo = find_repo_root(&app, &repo_root);
    let py = if python_exe.trim().is_empty() { "python" } else { python_exe.trim() };
    let python_version = Command::new(py)
        .arg("--version")
        .output()
        .ok()
        .and_then(|o| {
            let text = String::from_utf8_lossy(if o.stdout.is_empty() { &o.stderr } else { &o.stdout });
            let first = text.lines().next().unwrap_or("").trim();
            if o.status.success() && !first.is_empty() { Some(first.to_string()) } else { None }
        });
    let trace = repo.as_ref().and_then(|r| resolve_trace_bin(r, &trace_bin)).map(|p| p.to_string_lossy().to_string());
    EnvInfo {
        repo_path: repo.map(|p| p.to_string_lossy().to_string()),
        python_version,
        trace_bin: trace,
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ModelInfo {
    arch: String,
    n_expert: i64,
    n_expert_used: i64,
    moe_layers: Vec<i32>,
    split: bool,
    path: String,
}

#[tauri::command]
fn inspect_model(app: AppHandle, model: String, repo_root: Option<String>, python_exe: String) -> Result<ModelInfo, String> {
    let repo = find_repo_root(&app, &repo_root).ok_or_else(|| "Could not find TokenWing repo root".to_string())?;
    let script = scripts_dir(&repo, "experts").join("expert_index.py");
    if !script.exists() { return Err(format!("Script not found: {}", script.display())); }
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis();
    let tmp = std::env::temp_dir().join(format!("tokenwing-index-{}-{}.json", std::process::id(), stamp));
    let py = if python_exe.trim().is_empty() { "python" } else { python_exe.trim() };
    let output = Command::new(py)
        .arg(&script)
        .arg(&model)
        .arg("-o")
        .arg(&tmp)
        .output()
        .map_err(|e| format!("Failed to run '{}': {}", py, e))?;
    let text = std::fs::read_to_string(&tmp).unwrap_or_default();
    let _ = std::fs::remove_file(&tmp);
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        let first = err.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("expert_index.py failed");
        return Err(first.to_string());
    }
    let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| format!("Bad index from expert_index.py: {}", e))?;
    let meta = &v["model"];
    let arch = meta["arch"].as_str().unwrap_or("").to_string();
    if arch.is_empty() { return Err("No architecture in the GGUF header".into()); }
    let moe_layers: Vec<i32> = meta["moe_layers"].as_array()
        .map(|a| a.iter().filter_map(|x| x.as_i64()).map(|x| x as i32).collect())
        .unwrap_or_default();
    if moe_layers.is_empty() { return Err("No routed MoE layers in this model — nothing to stream".into()); }
    Ok(ModelInfo {
        arch,
        n_expert: meta["n_expert"].as_i64().unwrap_or(0),
        n_expert_used: meta["n_expert_used"].as_i64().unwrap_or(0),
        moe_layers,
        split: meta["split"].as_bool().unwrap_or(false),
        path: model,
    })
}

#[tauri::command]
fn write_text_file(path: String, text: String) -> Result<(), String> {
    if let Some(parent) = Path::new(&path).parent() {
        if !parent.as_os_str().is_empty() { std::fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
    }
    std::fs::write(&path, text).map_err(|e| format!("Failed to write {}: {}", path, e))
}

#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| format!("Failed to read {}: {}", path, e))
}

/// A TokenWing file beside the source GGUF, if it exists and is at least as new.
#[tauri::command]
fn find_existing_tokenwing(source: String) -> Option<String> {
    let p = PathBuf::from(&source);
    if !p.is_file() { return None; }
    let name = p.file_name()?.to_string_lossy().to_string();
    if name.len() < 6 || !name[name.len() - 5..].eq_ignore_ascii_case(".gguf") { return None; }
    // A split source is named NAME-00001-of-NNNNN.gguf; the TokenWing output keeps
    // that suffix as NAME.tokenwing-00001-of-NNNNN.gguf.
    let stem = &name[..name.len() - 5];
    let candidate = if let Some((base, suffix)) = stem.rfind("-00001-of-").map(|i| (&stem[..i], &stem[i..])) {
        p.with_file_name(format!("{}.tokenwing{}.gguf", base, suffix))
    } else {
        p.with_file_name(format!("{}.tokenwing.gguf", stem))
    };
    if !candidate.is_file() { return None; }
    let src_time = p.metadata().ok()?.modified().ok()?;
    let tw_time = candidate.metadata().ok()?.modified().ok()?;
    if tw_time >= src_time { Some(candidate.to_string_lossy().to_string()) } else { None }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VerifyRequest {
    repo_root: Option<String>,
    trace_bin: Option<String>,
    model: String,
    vram_file: String,
    correction: Option<String>,
}

/// Loads the optimized model with every artifact flag for one token, so a bad
/// artifact name or format is caught before the user trusts the run script.
#[tauri::command]
fn verify_optimized(app: AppHandle, req: VerifyRequest) -> Result<String, String> {
    let repo = find_repo_root(&app, &req.repo_root).ok_or_else(|| "Could not find repo root".to_string())?;
    let bin = resolve_trace_bin(&repo, &req.trace_bin).ok_or_else(|| "llama-moe-trace binary not found".to_string())?;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis();
    let prefix = std::env::temp_dir().join(format!("tokenwing-verify-{}-{}", std::process::id(), stamp));
    let mut args: Vec<String> = vec![
        "-m".into(), req.model.clone(),
        "-o".into(), prefix.to_string_lossy().to_string(),
        "-p".into(), "hi".into(),
        "-n".into(), "1".into(), "-c".into(), "128".into(),
        "--moe-stream".into(), "model".into(),
        "--moe-stream-vram-experts-file".into(), req.vram_file.clone(),
        "--moe-stream-idle-load".into(), "1".into(),
        "--moe-stream-gpu-layers-mode".into(), "hot".into(),
    ];
    if let Some(c) = non_empty(&req.correction) {
        args.push("--moe-stream-correction".into()); args.push(c);
        args.push("--moe-stream-pred-shared".into()); args.push("1".into());
    }
    let output = Command::new(&bin).args(&args).output().map_err(|e| format!("Failed to run '{}': {}", bin.display(), e))?;
    for ext in ["bin", "json", "hin.bin"] {
        let mut p = prefix.clone().into_os_string();
        p.push("."); p.push(ext);
        let _ = std::fs::remove_file(PathBuf::from(p));
    }
    if !output.status.success() {
        let text = String::from_utf8_lossy(&output.stderr);
        let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
        let tail = lines.iter().rev().take(4).rev().copied().collect::<Vec<_>>().join("\n");
        return Err(if tail.is_empty() { "engine check failed".into() } else { tail });
    }
    Ok("engine accepted the model and artifacts (one-token check)".into())
}

#[tauri::command]
fn find_server_bin(app: AppHandle, repo_root: Option<String>) -> Option<String> {
    let repo = find_repo_root(&app, &repo_root)?;
    let names = if cfg!(windows) { vec!["llama-server.exe", "llama-server"] } else { vec!["llama-server"] };
    let dirs = [
        repo.join("build/bin/Release"),
        repo.join("build/bin/RelWithDebInfo"),
        repo.join("build/bin/Debug"),
        repo.join("build/bin"),
        repo.join("build/Release/bin"),
    ];
    for d in dirs {
        for n in &names {
            let p = d.join(n);
            if p.exists() { return Some(p.to_string_lossy().to_string()); }
        }
    }
    None
}

#[tauri::command]
fn reveal_path(path: String) -> Result<(), String> {
    #[cfg(windows)]
    Command::new("explorer").arg(format!("/select,{}", path.replace('/', "\\")))
        .spawn().map_err(|e| format!("Failed to open explorer: {}", e))?;
    #[cfg(not(windows))]
    {
        let program = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        let target = if path.ends_with('\\') || path.ends_with('/') { path.clone() } else {
            Path::new(&path).parent().map(|p| p.to_string_lossy().to_string()).unwrap_or(path.clone())
        };
        Command::new(program).arg(target).spawn().map_err(|e| format!("Failed to open: {}", e))?;
    }
    Ok(())
}

fn spawn_task<F>(app: AppHandle, state: RunState, job: F)
where
    F: FnOnce(&AppHandle, &RunState) -> Result<String, String> + Send + 'static,
{
    thread::spawn(move || match job(&app, &state) {
        Ok(msg) => { let _ = app.emit("task-done", msg); }
        Err(e) => { let _ = app.emit("task-error", format!("\nError: {}", e)); }
    });
}

#[tauri::command]
async fn run_export(app: AppHandle, state: State<'_, RunState>, req: ExportRequest) -> Result<(), String> {
    let st = RunState { child_pid: state.child_pid.clone() };
    spawn_task(app, st, move |app, st| do_export(app, st, req));
    Ok(())
}

#[tauri::command]
fn list_files(app: AppHandle, targetId: String, count: usize, filter: bool, save_mode: Option<bool>) -> Result<Vec<String>, String> {
    // Best-effort candidate list for the Export/pick datalists: the target path itself plus
    // up to `count` entries matching an extension in likely directories (or last file if save_mode).
    use std::fs;
    let save_mode = save_mode.unwrap_or(false);
    let mut out: Vec<String> = Vec::new();
    let push = |p: PathBuf, out: &mut Vec<String>| {
        let is_ok = if save_mode {
            p.exists() && !p.is_dir() && p.extension().map(|e| e == "gguf").unwrap_or(false)
        } else {
            p.is_file() && (!filter || p.extension().map(|e| e == "gguf").unwrap_or(false))
        };
        if is_ok && out.len() < count { out.push(p.to_string_lossy().to_string()); }
    };

    let t = PathBuf::from(&targetId);
    let parent = if t.is_dir() { t.clone() } else { t.parent().map(|p| p.to_path_buf()).unwrap_or_default() };
    if !parent.as_os_str().is_empty() {
        if let Ok(rd) = fs::read_dir(&parent) {
            let mut ent: Vec<_> = rd.flatten().map(|e| e.path()).collect();
            ent.sort();
            for p in ent { push(p, &mut out); }
        }
    }

    let repo = find_repo_root(&app, &None);
    let cwd = std::env::current_dir().unwrap_or_default();
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(r) = repo { dirs.push(r.join("models")); dirs.push(r); }
    dirs.push(cwd.join("models")); dirs.push(cwd);

    for d in dirs {
        if out.len() >= count { break; }
        if let Ok(rd) = fs::read_dir(&d) {
            let mut ent: Vec<_> = rd.flatten().map(|e| e.path()).collect();
            ent.sort();
            for p in ent { push(p, &mut out); }
        }
    }
    if out.is_empty() && !t.as_os_str().is_empty() { out.push(t.to_string_lossy().to_string()); }
    Ok(out)
}

#[tauri::command]
async fn run_vram_list(app: AppHandle, state: State<'_, RunState>, req: VramListRequest) -> Result<(), String> {
    let st = RunState { child_pid: state.child_pid.clone() };
    spawn_task(app, st, move |app, st| do_vram_list(app, st, req));
    Ok(())
}

#[tauri::command]
async fn run_usage_seed(app: AppHandle, state: State<'_, RunState>, req: UsageSeedRequest) -> Result<(), String> {
    let st = RunState { child_pid: state.child_pid.clone() };
    spawn_task(app, st, move |app, st| do_usage_seed(app, st, req));
    Ok(())
}

#[tauri::command]
async fn run_layer_order(app: AppHandle, req: LayerOrderRequest) -> Result<(), String> {
    let app2 = app.clone();
    thread::spawn(move || match do_layer_order(&app2, req) {
        Ok(msg) => { let _ = app2.emit("task-done", msg); }
        Err(e) => { let _ = app2.emit("task-error", format!("\nError: {}", e)); }
    });
    Ok(())
}

#[tauri::command]
async fn run_trace(app: AppHandle, state: State<'_, RunState>, req: TraceRequest) -> Result<(), String> {
    let st = RunState { child_pid: state.child_pid.clone() };
    spawn_task(app, st, move |app, st| do_trace(app, st, req));
    Ok(())
}

#[tauri::command]
async fn run_correction(app: AppHandle, state: State<'_, RunState>, req: CorrectionRequest) -> Result<(), String> {
    let st = RunState { child_pid: state.child_pid.clone() };
    spawn_task(app, st, move |app, st| do_correction(app, st, req));
    Ok(())
}

#[tauri::command]
fn cancel_running(state: State<'_, RunState>) -> bool {
    let pid = { *state.child_pid.lock().unwrap() };
    if let Some(pid) = pid {
        #[cfg(windows)]
        {
            let _ = Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).status();
        }
        #[cfg(not(windows))]
        {
            let _ = Command::new("kill").args(["-TERM", &pid.to_string()]).status();
        }
        true
    } else {
        false
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(RunState::default())
        .invoke_handler(tauri::generate_handler![
            detect_repo_root,
            check_env,
            inspect_model,
            write_text_file,
            read_text_file,
            find_existing_tokenwing,
            verify_optimized,
            reveal_path,
            find_server_bin,
            run_export,
            run_vram_list,
            run_usage_seed,
            run_layer_order,
            run_trace,
            run_correction,
            cancel_running,
            list_files
        ])
        .run(tauri::generate_context!())
        .expect("error while running TokenWing Exporter");
}
