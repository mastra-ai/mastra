# LongMemEval Usage Guide

Install the benchmark first; see the Quick Start in [README.md](./README.md).

## Quick Start

### 1. Prepare Data (Required First)

The prepare step processes the dataset through mock agents to populate the storage:

```bash
# Quick test with 10 questions
pnpm run prep semantic-recall

# Every question, for different memory configs
pnpm run prep semantic-recall --variant full
pnpm run prep working-memory --variant full
pnpm run prep combined --variant full
pnpm run prep observational-memory --variant full
```

### 2. Run Benchmark

After preparing data, run the benchmark with the same config and variant:

```bash
# Quick test
pnpm run bench semantic-recall

# Full runs
pnpm run bench semantic-recall --variant full
pnpm run bench working-memory --variant full
```

Run `pnpm run prep` without arguments to list every memory config and run variant, and `pnpm run prep --help` or `pnpm run bench --help` for all options.

## Memory Configurations

- **semantic-recall** (alias `semantic`): Uses embeddings to find relevant messages (requires OPENAI_API_KEY)
- **working-memory** (alias `working`): Maintains a summary of user context
- **combined**: Semantic recall + working memory
- **observational-memory** (alias `om`): Observational memory, with many `om-*` variants

Run `pnpm run prep` without arguments for the full list.

## Environment Variables

```bash
# Required for running benchmarks
export OPENAI_API_KEY=your-key-here

# Optional for downloading datasets
export HF_TOKEN=your-huggingface-token
```

## Example Workflow

```bash
# 1. Test with small subset first
pnpm run prep semantic-recall
pnpm run bench semantic-recall

# 2. Run full benchmark with semantic recall
pnpm run prep semantic-recall --variant full
pnpm run bench semantic-recall --variant full
```

## Viewing Results

Results are saved in `./results/run_<timestamp>/`:

- `results.jsonl`: Raw evaluation results
- `metrics.json`: Aggregated metrics

```bash
# View all runs
pnpm exec tsx src/cli.ts report -r ./results

# Check specific metrics
cat results/run_*/metrics.json | jq '.overall_accuracy'
```
