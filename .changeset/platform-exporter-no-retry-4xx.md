---
'@mastra/observability': patch
---

The Mastra platform exporter no longer re-sends a batch that the collector rejected with a non-transient 4xx status, such as 413 for an oversized batch. Resending those batches multiplied upload traffic on exactly the batches that had failed. The exporter still retries 408, 425, 429 and 5xx responses. When it drops a batch, the log line now says whether the collector rejected the batch or the retries ran out.
