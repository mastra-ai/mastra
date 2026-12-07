---
'@mastra/memory': patch
---

Fixed Observational Memory loading a thread's entire history the first time it observes a long thread. Before, turning on Observational Memory for a thread (or resource) that already had thousands of messages read every message into memory and sent the whole history to the Observer, which could take minutes or fail ([#29012](https://github.com/mastra-ai/mastra/issues/29012)). Now the first read takes only the newest messages, stopping once they reach about the observation threshold (or `blockAfter`, if larger), and observes those. Older messages are left out of the prompt and are not observed.
