---
'@mastra/workstation': minor
---

The Workstation section now has an editor: Ctrl+E swaps the thread for Neovim running in the project's coding sandbox, and Ctrl+\ swaps back with the thread and its draft as they were. Neovim gets every other key except Ctrl+Q, plus mouse input and resizes. While a coding run works, Neovim follows each file it writes, but leaves a buffer with unsaved changes, or one you're typing in, where it is. Ctrl+D opens each file the latest run changed as a side-by-side diff against `HEAD`, one tab per file. Unsaved Neovim buffers make quit ask first.

The editor connects through the Platform's sandbox SSH lease with an ed25519 key kept in `assistant.coding.editor.sshDir`. Only the public half is sent, and host keys stay out of `~/.ssh/known_hosts`. Neovim is installed into a sandbox that lacks it on first open, only when the archive matches its pinned SHA-256; `assistant.coding.editor.nvim` names another release with its digests, and `assistant.coding.editor.connect` replaces the SSH transport.
