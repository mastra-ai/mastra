---
'@mastra/playground-ui': patch
---

Fixed the initial shown by `<Avatar name="…">` when there is no image: it now scales with the avatar size, in a medium weight, and stays centered, instead of a fixed 14px letter that overflowed small avatars and looked lost in large ones.
