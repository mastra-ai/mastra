# LongMemEval Benchmark for Mastra

This package implements the [LongMemEval benchmark](https://arxiv.org/abs/2410.10813) ([+Github](https://github.com/xiaowu0162/LongMemEval)) for testing Mastra's long-term memory capabilities.

## About LongMemEval

LongMemEval is a comprehensive benchmark designed by researchers to evaluate the long-term memory capabilities of chat assistants. It was introduced in the paper:

**"LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory"**  
_Di Wu, Hongwei Wang, Wenhao Yu, Yuwei Zhang, Kai-Wei Chang, Dong Yu (ICLR 2025)_  
📄 [Paper](https://arxiv.org/abs/2410.10813) | 🌐 [Website](https://xiaowu0162.github.io/long-mem-eval/) | 🤗 [Dataset](https://huggingface.co/datasets/xiaowu0162/longmemeval)

### What LongMemEval Tests

The benchmark evaluates five core long-term memory abilities through 500 meticulously curated questions:

1. **Information Extraction** - Recalling specific information from extensive interactive histories
2. **Multi-Session Reasoning** - Synthesizing information across multiple history sessions
3. **Knowledge Updates** - Handling information that changes over time
4. **Temporal Reasoning** - Understanding time-based relationships in conversations
5. **Abstention** - Recognizing when information is not available

### Why This Matters

Current LLMs show a 30-60% performance drop when tested on LongMemEval, revealing significant challenges in maintaining coherent long-term memory. This benchmark helps identify and improve these limitations.

## Quick Start

The benchmark is its own pnpm project, outside the monorepo workspace. Build the Mastra packages it links, then install it:

```bash
# From the monorepo root
pnpm install
pnpm turbo build --filter @mastra/core --filter @mastra/memory --filter @mastra/rag --filter @mastra/libsql --filter @mastra/fastembed

cd explorations/longmemeval
pnpm install

# API keys for the models and the dataset download
export OPENAI_API_KEY=your_openai_key_here
export HF_TOKEN=your_huggingface_token_here

# Download the datasets, then prepare and run a quick 10-question benchmark
pnpm download
pnpm run prep semantic-recall
pnpm run bench semantic-recall
```

Get your HuggingFace token from https://huggingface.co/settings/tokens. Run `pnpm run prep` without arguments to list the memory configs and run variants.

## Manual Setup

### 1. Install Dependencies

The benchmark is its own pnpm project with its own lockfile. It links the Mastra packages from this repository, so build those first.

```bash
# From the monorepo root
pnpm install
pnpm turbo build --filter @mastra/core --filter @mastra/memory --filter @mastra/rag --filter @mastra/libsql --filter @mastra/fastembed

# Then install the benchmark
cd explorations/longmemeval
pnpm install
```

### 2. Download Dataset

```bash
# Set your HuggingFace token
export HF_TOKEN=your_token_here

# Download datasets (no Python or Git LFS required)
pnpm download
```

If automatic download fails, see [DATA_DOWNLOAD_GUIDE.md](./DATA_DOWNLOAD_GUIDE.md) for manual download instructions.

## Usage

### Run Benchmark

Each run first prepares data for a memory config (`pnpm run prep <config>`), then benchmarks it (`pnpm run bench <config>`). Pick the size of the run with `--variant` (default `quick`, 10 questions):

```bash
# From explorations/longmemeval

# Quick test run (10 questions)
pnpm run prep observational-memory
pnpm run bench observational-memory

# Full run over every question
pnpm run prep observational-memory --variant full
pnpm run bench observational-memory --variant full

# Override subset size or parallelism (bench only runs questions that were prepared)
pnpm run prep semantic-recall --subset 25
pnpm run bench semantic-recall --subset 25 --concurrency 20

# Resume a partial run
pnpm run bench semantic-recall --resume

# Graceful shutdown: Press Ctrl+C to stop and save progress
```

Run `pnpm run prep --help` or `pnpm run bench --help` for every option.

### View Dataset Statistics

```bash
pnpm exec tsx src/cli.ts stats --dataset longmemeval_s
```

### Evaluate Existing Results

```bash
pnpm exec tsx src/cli.ts evaluate --results ./results/run_12345/results.jsonl --dataset longmemeval_s
```

### Generate Report

```bash
pnpm exec tsx src/cli.ts report --results ./results/
```

## Memory Configurations

- **semantic-recall** (alias `semantic`): Use Mastra's semantic recall feature (requires vector store)
- **working-memory** (alias `working`): Use Mastra's working memory with template
- **combined**: Combination of semantic recall and working memory
- **observational-memory** (alias `om`): Use Mastra's observational memory, with many `om-*` variants

Run `pnpm run prep` without arguments for the full list.

## Output

Results are saved in the `results/` directory with:

- `results.jsonl`: Individual question results
- `hypotheses.json`: Model responses
- `questions.json`: Questions for reference
- `metrics.json`: Aggregated metrics and configuration

## Benchmark Datasets

LongMemEval provides three dataset variants:

- **longmemeval_s (Small)**: ~115k tokens per question (30-40 sessions)
  - Designed to fit within 128k context windows
  - Tests memory across dozens of conversation sessions
- **longmemeval_m (Medium)**: ~1.5M tokens per question (500 sessions)
  - Challenges even the largest context windows
  - Tests memory across hundreds of sessions
- **longmemeval_oracle**: Only evidence sessions included
  - Used as a control to verify models can answer when given only relevant context
  - Helps isolate memory retrieval issues from comprehension issues

## Citation

If you use this benchmark in your research, please cite the original paper:

```bibtex
@article{wu2024longmemeval,
  title={LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory},
  author={Wu, Di and Wang, Hongwei and Yu, Wenhao and Zhang, Yuwei and Chang, Kai-Wei and Yu, Dong},
  journal={arXiv preprint arXiv:2410.10813},
  year={2024}
}
```

## Extending the Benchmark

To add custom memory configurations:

1. Edit `src/benchmark/runner.ts` and add your configuration to `getMemoryConfig()`
2. Update the `MemoryConfigType` in `src/data/types.ts`
3. Implement the configuration logic in `src/memory-adapters/mastra-adapter.ts`
