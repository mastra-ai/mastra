---
'@mastra/workstation': minor
'mastra': minor
---

Bring your own Neovim config to the Workstation's sandbox editor. Start with `mastra workstation --nvim-config` to use your local `~/.config/nvim`, pass a directory (`--nvim-config ~/dotfiles/nvim`), or set `MASTRA_WORKSTATION_NVIM_CONFIG`. The config is copied into the sandbox, again only when it changes, and runs in place of the Workstation's VS Code-style profile; `:Ask` and `<leader>a` still send code to Mastra Code.
