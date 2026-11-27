# TokenWing Exporter & Artifacts (Tauri v2 GUI)

A desktop GUI for converting GGUF MoE models into TokenWing formats and generating performance artifacts, using the existing `tokenwing-tools/` scripts and (optionally) `llama-moe-trace`.

## Features

### Export
- **Single TokenWing model file** (`tokenwing model v1`, for `--moe-stream model`): runs `tokenwing-tools/experts/make_model_file.py` with optional `--correction`, `--vram-list`, `--usage-seed`, `--layer-order`, and `--no-check`.
- **Experts sidecar**: runs `expert_index.py` → `expert_repack.py` → `verify_sidecar.py` and produces `<out>.experts` + `<out>.experts.json`.

### Trace / recordings
- Runs `llama-moe-trace` (auto-detected under `build/bin*` or user-specified) to produce routing recordings (`-o` prefix → `.bin`/`.json`).
- Supports prompt file/text, `-n/-c/-b`, `--moe-stream` for large models, and extra args (e.g. `--no-warmup`, `-ngl`).
- **Preset corpus**: 51 built-in prompts across twelve topics in the test models' `<role>…</role>` chat format (`llama-moe-trace` tokenises prompts as-is — adapt the wrapper for other chat templates). Pick one to fill the inline prompt, or **Batch presets** to record the whole (topic-filtered) corpus as `<prefix>-p01 … -pNN`; Cancel stops the batch.
- Finished recordings are automatically appended to the VRAM list and Usage seed recording inputs.

### Performance artifacts
- **VRAM expert list** (`make_vram_list.py`): ranks per-layer experts by reply picks from one or more recording prefixes (`[tokens][MoE layers][experts per token]` recordings); `--top N`. Feeds `--moe-stream-vram-experts-file` or can be embedded in a TokenWing model file.
- **Usage seed** (`make_usage_seed.py`): builds `tokenwing usage v1` seed from recordings (reply picks) for `--moe-stream-idle-load`; place next to experts/model as `<name>.usage-seed.json` (or embed in TokenWing model).
- **Layer order**: writes `tokenwing layer order v1` JSON (`arch` + ordered streamed layer indices) for whole-layer VRAM placement.
- **Correction**: UI to run `make_correction.py` and `check_correction.py` (reproduce/selftest) with configurable arguments.

The GUI shells out to tools in a **TokenWing checkout**; the authoritative docs for formats and behavior live there: `docs/adding-a-model.md`, `docs/architecture.md`, `docs/how-it-works.md`, `docs/settings.md`, `tokenwing-tools/experts/make_vram_list.py` and `tokenwing-tools/experts/make_usage_seed.py` (https://github.com/runmyai/tokenwing). This repo contains only the GUI.

## One-click automation

The **Optimize all** pane automates steps 2–8 of the workflow below: give it a source GGUF, a prompt source (*Preset corpus* — up to *Max prompts* of a topic — or a *Folder of .txt prompts*), a chat format, and an output folder; press *Run all*. It inspects the model with `expert_index.py` (arch, MoE layers, experts/layer), exports the base file if needed, traces every prompt with `--moe-stream model`, builds the VRAM list, usage seed and layer order, re-exports with all three embedded, and writes `run-optimized.cmd` with the final server command. Cancel stops the whole pipeline. An optional checkbox adds correction training: special recordings with router logits, a train list and a topics→kinds map, then attaches the trained correction (embedded in a re-export, or beside an existing TokenWing file).

The **chat format** selector in both Optimize all and the Trace preset picker applies `<role>…` (test models), LFM2.5 ChatML (with `<think>`), plain ChatML, or **DeepSeek V4.1** (DeepSeek-V4.1-Flash-1017) to every preset before tracing, and the two selectors stay in sync. DeepSeek V4.1 uses the model's own encoding (`<｜System｜>`/`<｜User｜>`/`<｜Assistant｜>`, text-only, thinking mode, effort 75); BOS is left to llama.cpp. If a GGUF's embedded Jinja template is rejected when serving, pass a rewritten one with `--chat-template-file` — tracing never needs it. You can also add **custom formats** in Settings: give one a name and a template made of `[PREFIX]`, `[SYSTEM]`, `[USER]`, `[ASSISTANT]` and `[GEN]` blocks, with `{text}` for the message text and `[GEN]` marking where generation starts. Custom formats are saved in the browser and appear in both selectors; multi-turn presets repeat the USER/ASSISTANT blocks and end at `[GEN]`. Set **Context length** (`-c`) to the size the final server should use — it goes into `run-optimized.cmd`. Leave it empty to use a safe `-c 4096` — omitting `-c` on a model with a huge default context (e.g. DeepSeek V4.1's 1M) makes the engine allocate oversized compute buffers and run out of VRAM; a launcher such as runmyai can still override the flag. **Preview plan** shows the derived paths, context, prompt list and run command without starting anything; **Resume** skips prompts that already have both a `.bin` and a `.json`; the final **verify** step loads the model with all artifact flags for one token so a bad artifact is caught before you trust the script; **Reveal output** opens the generated files in File Explorer.

Outputs are derived from the model name in the output folder: `recordings/p01…`, VRAM/usage/layer-order JSONs, `run-optimized.cmd`, and — only when starting from a base GGUF — `NAME.tokenwing.gguf` and `NAME.tokenwing+artifacts.gguf`. Pointing it at an existing **TokenWing file skips both exports**, and a `NAME.tokenwing.gguf` beside a base GGUF is reused the same way when it is newer than the source: it traces that file, writes artifacts beside it under the names the engine reads (`<model>.usage-seed.json`, `<model>.layer-order.json`, …), and the run script references those files directly. The **Skip export** option forces this mode with an explicit TokenWing path. The pipeline refuses to start if the chosen chat format renders empty prompts (a custom format needs `[USER]` and `[GEN]` blocks).

## Full optimization workflow

The complete path from a plain GGUF to one self-contained file that streams fast. Every step runs in the GUI; the console shows the exact commands. The same walkthrough is on the app's **Guide** page, and **Optimize all** runs it for you.

1. **Prepare prompts in the model's own chat format.** `llama-moe-trace` tokenises the prompt as-is — no chat template is applied. Use 10–30 varied prompts (chat, maths, code, structured JSON, creative writing) with `-n` 256–512 so there are reply tokens: the VRAM list ignores prompt tokens. The 51 bundled presets use the `<role>…</role>` format of the repo's test models and are only correct for models with that template; write prompt files in your model's format otherwise. LFM2.5 uses a ChatML-like reasoning format:

   ```
   <|im_start|>system
   You are a helpful assistant trained by Liquid AI.<|im_end|>
   <|im_start|>user
   Explain what a mixture-of-experts model is in three sentences.<|im_end|>
   <|im_start|>assistant
   <think>
   ```

   Do not include `<|startoftext|>`: llama.cpp adds the model's BOS token when tokenising, so an explicit one yields two BOS tokens.

2. **Export the base TokenWing file** (Export model → TokenWing model file): source = your GGUF, output = `MODEL.tokenwing.gguf`, optional inputs empty. Low RAM, no GPU, ~1 min for a 13.5 GB file with full read-back verification. Keep the source file.

3. **Trace one recording per prompt** (Trace routing): Model GGUF = the TokenWing file, prefix = `rec/p01`, `p02`, …; *Streamed experts* = the literal word `model` so streamed layers are recorded. Run once per prompt; Batch presets does the whole topic as `<prefix>-p01 … -pNN` when the preset format matches the model. Each finished prefix is appended to both artifact panes automatically.

4. **VRAM expert list** (VRAM list): output `MODEL.vram-experts.json`, *Top* = experts per layer (64 for LFM2.5-24B-A2B), Generate list. Ranks experts by reply picks for `--moe-stream-vram-experts-file`.

5. **Usage seed** (Usage seed): output `MODEL.usage-seed.json`, Generate seed. Counts picks over prompt + reply; `--moe-stream-idle-load 1` uses it to preload idle RAM slots so the first request is warm, then maintains its own live table.

6. **Layer order** (Layer order): arch = exact architecture name from the export log (e.g. `lfm2moe`), streamed layers = comma-separated MoE layer indices (LFM2.5-24B-A2B: 38 layers, first two blocks dense → `2,3,…,39`), output `MODEL.layer-order.json`, Write JSON. Only Ling has a built-in order; otherwise layers default to shallowest-first with a warning.

7. **Re-export with artifacts attached** (Export model → TokenWing model file): same GGUF, a **new** output path (e.g. `MODEL.tokenwing+artifacts.gguf`), and attach the VRAM list, usage seed and layer order under *Optional inputs*. Wait for the read-back check before using the new file.

8. **Run the optimized file:**

   ```bash
   llama-server -m MODEL.tokenwing+artifacts.gguf --moe-stream model \
     --moe-stream-vram-experts-file model --moe-stream-vram-experts 8 \
     --moe-stream-idle-load 1 --moe-stream-gpu-layers-mode hot -c 4096
   ```

   Start `--moe-stream-vram-experts` at 4–8 and raise it until VRAM stops fitting (it changes the rounding of those experts). `--moe-stream-plan-only` prints slots/pool RAM/streamed layers before loading; `--moe-stream-verify` is on by default. Plain llama.cpp opens the file without `--moe-stream`.

9. **Optional: correction.** Train a fix for the router's next-layer guess from its own recordings (`--moe-stream-record DIR --moe-stream-pred-input DIR.pi --moe-stream-pred-input-every 1`, `MOE_STREAM_TEST_REC_RLOGITS=1`). Correction → make: Model = GGUF, Train list = one recording directory per line (order defines cross-validation folds), Kinds = JSON map of recording names to `math`/`code`/`chat`/`json`/`story` (pairs are only written if they help every kind), Output = `.bin`. Re-export with *Correction file* attached and run with `--moe-stream-correction model --moe-stream-pred-shared 1`; `check_correction.py` reproduces/self-tests. CPU-only offline training — do it last.

**Worked example:** LFM2.5-24B-A2B-Q4_0 exports as arch `lfm2moe`, 428 tensors, 38 MoE layers × 64 experts, 13.58 GB, verified in ~60 s. Use ChatML prompts, VRAM *Top 64*, layer order `2..39` (the first two blocks are dense), and start with 8 VRAM experts. Before trusting a new setting, compare streamed vs plain with `tokenwing-tools/testing/compare.py` (same text, KLD and top-1 agreement).

## Requirements

- **Rust** (stable) and **Node.js/npm** (for Tauri v2 dev/build).
- **Python 3** in `PATH` (or set in UI). Scripts run from `tokenwing-tools/` in a TokenWing repo checkout (repo includes `gguf-py`).
- **Repo root:** set to this repository if not auto-detected (must contain `tokenwing-tools/experts`).
- **For tracing:** a built `llama-moe-trace` binary (`build/bin/llama-moe-trace` or `.exe`) and a runnable model.
- **For correction training:** recordings prepared in the format expected by `make_correction.py` (e.g. recorded with `--moe-stream-record`, `--moe-stream-pred-input`, `--moe-stream-pred-input-every 1` and `MOE_STREAM_TEST_REC_RLOGITS=1` as documented in `tokenwing-tools/correction/make_correction.py`).

## Resource notes

- **File conversion/packaging (export, verify, list/seed/layer-order JSON generation):** CPU + disk bound, streamed/chunked, **low RAM and no VRAM**. Ensure disk space: sidecar ≈ routed experts size; TokenWing model file ≈ original model size plus a temp file during creation. Use a fast NVMe SSD.
  - Split GGUFs are supported when all routed experts are in shard 1 (e.g. DeepSeek-V4.1, where later shards hold the engram table): select `NAME-00001-of-N.gguf` and the GUI suggests a matching TokenWing output name; the other shards are linked beside it. Models with experts in later shards still need `llama-gguf-split --merge`. Expert slices must be 512-byte multiples (4096-byte slices read directly).
- **Tracing/recording and correction training:** inference/offline-training workloads that may require significant **RAM/VRAM/CPU** and time depending on model, prompts, and setup (tracing can use `--moe-stream` for models larger than RAM).

## Run in development

```bash
npm install
npm run tauri dev
```

The sidebar switches panes; use Settings (gear) for repo root and Python executable. Run each pane's primary action and watch live logs. **Cancel** (top-right, global) aborts the active child process (best-effort).

## Build

```bash
npm install
npm run tauri build
```

## Notes

- The GUI shells out to existing tools and streams their logs; validation/correctness come from those tools.
- **Run buttons stay disabled** until required fields are filled (the reason shows beside the button); **Ctrl+Enter** runs the visible pane.
- **Fields are remembered** between launches (paths, prompts, flags, mode); output paths are suggested beside the source model (e.g. `big.gguf` → `big.tokenwing.gguf`, `big.experts`).
- **Check environment** (Settings) verifies repo root, `python --version`, and the trace binary before your first run.
- **Toasts** confirm completion. Status pills (in the action rows) let you jump back to a pane.
- A **Cancel** button sends termination to the active child process (best-effort).
- Long operations (large exports, traces, correction training) can take significant time; keep the app open until completion.
- Layer order has no upstream generator in `tokenwing-tools/`; the GUI writes the documented JSON format directly.
- **Performance:** speed depends on how many MoE layers fit whole in VRAM. A model whose routed experts mix quant types (e.g. Q4_K and Q6_K in different layers) makes the engine turn the VRAM expert pool off and run those experts on the CPU — it still works, but much slower than a uniform-quant model. `tokenwing-tools/testing/compare.py` in the TokenWing repo is the way to compare streamed vs plain output quality.
