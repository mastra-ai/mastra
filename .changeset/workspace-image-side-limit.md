---
'@mastra/core': patch
---

Reading a PNG, JPEG, GIF, or WebP image wider or taller than 8000 pixels with `read_file`, `skill_read`, or a computer screenshot no longer breaks the thread. Anthropic rejects such an image, and because the tool result is stored, every later message in the thread failed with "At least one of the image dimensions exceed max allowed size". The tool now returns the file's size and pixel dimensions as text instead, and `read_file` asks the agent to read a downscaled copy. The same applies to any image over 10 MB once base64-encoded (7,500,000 bytes as a file), which Anthropic also rejects and which the 10 MiB `maxMediaBytes` default let through. Raising `maxMediaBytes` doesn't lift either image limit. Both apply with every model, since the tool doesn't know which provider will receive the image.
