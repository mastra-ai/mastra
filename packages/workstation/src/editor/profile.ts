import { createHash } from 'node:crypto';

/** The OSC number the profile reports on, so the pane can tell its messages from a program's own. */
export const PROFILE_OSC = 5379;

/**
 * The Workstation's Neovim profile, loaded with `-u` in place of a config. Platform syntax colors,
 * completion, a file explorer and finder, git signs and line blame, and "ask the agent" about a
 * selection, which it reports to the pane as `OSC 5379 ; ask ; <base64 JSON>`. A config of the
 * user's own still loads after it. Kept to Neovim's built-ins so nothing is downloaded.
 */
export const NVIM_PROFILE = String.raw`-- Mastra Workstation's Neovim profile. Your own init.lua (or init.vim) still loads at the end.
local api, fn, uv = vim.api, vim.fn, vim.uv or vim.loop
local M = {}
_G.MastraWorkstation = M

vim.g.mapleader = ' '
vim.g.maplocalleader = ' '
vim.g.loaded_netrwPlugin = 1

local o = vim.opt
o.termguicolors = true
o.number = true
o.signcolumn = 'yes'
o.cursorline = true
o.mouse = 'a'
o.splitright = true
o.splitbelow = true
o.ignorecase = true
o.smartcase = true
o.updatetime = 300
o.scrolloff = 4
o.laststatus = 3
o.showmode = false
o.undofile = true
o.autoread = true
o.expandtab = true
o.shiftwidth = 2
o.tabstop = 2
o.showtabline = 2
-- The arrow keys run on past the end of a line onto the next, as in VS Code.
o.whichwrap:append('<,>,[,]')
o.list = true
o.listchars = { tab = '  ', trail = '·', nbsp = '␣' }
o.fillchars = { eob = ' ', diff = '╱', vert = '│', fold = ' ' }
o.completeopt = { 'menuone', 'noselect', 'popup', 'fuzzy' }
o.pumheight = 12
o.shortmess:append('cI')
o.diffopt = { 'internal', 'filler', 'closeoff', 'algorithm:histogram', 'indent-heuristic', 'linematch:60' }
for _, set in ipairs({
  function() o.diffopt:append('inline:word') end,
  function() vim.o.autocomplete = true end,
  function() vim.o.complete = '.,w,b,o' end,
  function() vim.o.pumborder = 'rounded' end,
  function() vim.o.winborder = 'rounded' end,
}) do pcall(set) end

-- Colors: the Platform's syntax roles (playground-ui's --syntax-*), on the Workstation's theme.
local palettes = {
  dark = {
    bg = 'NONE', fg = '#fafafa', dim = '#d9d9dc', muted = '#8c8c94', faint = '#52525b', border = '#3f3f46',
    line = '#18181b', sel = '#262626', visual = '#23382b', float = '#111113', accent = '#62f69d',
    string = '#89d298', keyword = '#fa6865', literal = '#fec851', name = '#7acce0', def = '#629dff',
    warn = '#f59e0b', err = '#ef4444', info = '#60a5fa', hint = '#c084fc', ink = '#0a0a0a',
    add = '#12261a', change = '#2a2410', delete = '#2a1416', text = '#45391a',
  },
  light = {
    bg = '#ffffff', fg = '#18181b', dim = '#38383e', muted = '#595961', faint = '#a1a1aa', border = '#d4d4d8',
    line = '#f4f4f5', sel = '#e4e4e7', visual = '#d7f0de', float = '#fafafa', accent = '#0d8020',
    string = '#016e30', keyword = '#d8122c', literal = '#964d0c', name = '#004e5c', def = '#1368e9',
    warn = '#b45309', err = '#dc2626', info = '#2563eb', hint = '#7c3aed', ink = '#ffffff',
    add = '#e3f5e8', change = '#fdf3dc', delete = '#fde8e8', text = '#f6dc9a',
  },
}
local theme = os.getenv('MASTRA_WORKSTATION_THEME') == 'light' and 'light' or 'dark'
local c = palettes[theme]
M.colors = c

local function hl(group, spec) api.nvim_set_hl(0, group, spec) end
local function link(group, target) api.nvim_set_hl(0, group, { link = target }) end

function M.colorscheme()
  vim.cmd('highlight clear')
  vim.o.background = theme
  vim.g.colors_name = 'mastra'
  local groups = {
    Normal = { fg = c.fg, bg = c.bg }, NormalNC = { fg = c.fg, bg = c.bg },
    NormalFloat = { fg = c.fg, bg = c.float }, FloatBorder = { fg = c.border, bg = c.float },
    FloatTitle = { fg = c.accent, bg = c.float, bold = true }, FloatFooter = { fg = c.muted, bg = c.float },
    Comment = { fg = c.muted, italic = true }, Delimiter = { fg = c.muted },
    String = { fg = c.string }, Character = { fg = c.string },
    Number = { fg = c.name }, Float = { fg = c.name },
    Boolean = { fg = c.literal }, Constant = { fg = c.literal }, Special = { fg = c.literal }, SpecialChar = { fg = c.literal },
    Keyword = { fg = c.keyword }, Statement = { fg = c.keyword }, Conditional = { fg = c.keyword },
    Repeat = { fg = c.keyword }, Label = { fg = c.keyword }, Exception = { fg = c.keyword },
    Include = { fg = c.keyword }, PreProc = { fg = c.keyword }, Define = { fg = c.keyword },
    Macro = { fg = c.keyword }, StorageClass = { fg = c.keyword }, Operator = { fg = c.keyword }, Tag = { fg = c.keyword },
    Identifier = { fg = c.name }, Function = { fg = c.def }, Type = { fg = c.def }, Typedef = { fg = c.def },
    Structure = { fg = c.def }, Title = { fg = c.def, bold = true }, Underlined = { fg = c.def, underline = true },
    Directory = { fg = c.def, bold = true }, Todo = { fg = c.ink, bg = c.literal, bold = true },
    Error = { fg = c.err }, ErrorMsg = { fg = c.err, bold = true }, WarningMsg = { fg = c.warn },
    MoreMsg = { fg = c.accent }, Question = { fg = c.accent }, ModeMsg = { fg = c.accent, bold = true },
    LineNr = { fg = c.faint }, CursorLineNr = { fg = c.accent, bold = true }, CursorLine = { bg = c.line },
    CursorColumn = { bg = c.line }, ColorColumn = { bg = c.line }, SignColumn = { bg = c.bg },
    Visual = { bg = c.visual }, Search = { fg = c.ink, bg = c.literal }, IncSearch = { fg = c.ink, bg = c.accent },
    CurSearch = { fg = c.ink, bg = c.accent, bold = true }, Substitute = { fg = c.ink, bg = c.keyword },
    MatchParen = { fg = c.accent, bold = true, underline = true },
    Pmenu = { fg = c.dim, bg = c.float }, PmenuSel = { fg = c.fg, bg = c.sel, bold = true },
    PmenuSbar = { bg = c.float }, PmenuThumb = { bg = c.border }, PmenuBorder = { fg = c.border, bg = c.float },
    PmenuMatch = { fg = c.accent, bold = true }, PmenuMatchSel = { fg = c.accent, bg = c.sel, bold = true },
    PmenuKind = { fg = c.hint }, PmenuExtra = { fg = c.muted },
    StatusLine = { fg = c.dim, bg = c.line }, StatusLineNC = { fg = c.muted, bg = c.line },
    WinSeparator = { fg = c.border }, VertSplit = { fg = c.border },
    TabLine = { fg = c.muted, bg = c.line }, TabLineFill = { bg = c.line }, TabLineSel = { fg = c.fg, bg = c.bg, bold = true },
    NonText = { fg = c.faint }, Whitespace = { fg = c.faint }, EndOfBuffer = { fg = c.bg == 'NONE' and c.faint or c.bg },
    Folded = { fg = c.muted, bg = c.line }, FoldColumn = { fg = c.faint }, Conceal = { fg = c.muted },
    SpecialKey = { fg = c.faint }, WildMenu = { fg = c.ink, bg = c.accent }, QuickFixLine = { bg = c.sel },
    DiffAdd = { bg = c.add }, DiffChange = { bg = c.change }, DiffDelete = { fg = c.faint, bg = c.delete },
    DiffText = { bg = c.text, bold = true }, DiffTextAdd = { bg = c.text, bold = true },
    Added = { fg = c.accent }, Changed = { fg = c.warn }, Removed = { fg = c.err },
    DiagnosticError = { fg = c.err }, DiagnosticWarn = { fg = c.warn }, DiagnosticInfo = { fg = c.info },
    DiagnosticHint = { fg = c.hint }, DiagnosticOk = { fg = c.accent },
    DiagnosticUnderlineError = { undercurl = true, sp = c.err }, DiagnosticUnderlineWarn = { undercurl = true, sp = c.warn },
    DiagnosticUnderlineInfo = { undercurl = true, sp = c.info }, DiagnosticUnderlineHint = { undercurl = true, sp = c.hint },
    DiagnosticVirtualTextError = { fg = c.err, italic = true }, DiagnosticVirtualTextWarn = { fg = c.warn, italic = true },
    DiagnosticVirtualTextInfo = { fg = c.info, italic = true }, DiagnosticVirtualTextHint = { fg = c.hint, italic = true },
    LspReferenceText = { bg = c.sel }, LspReferenceRead = { bg = c.sel }, LspReferenceWrite = { bg = c.sel, underline = true },
    LspInlayHint = { fg = c.faint, italic = true },
    MastraAccent = { fg = c.accent, bold = true }, MastraMuted = { fg = c.muted }, MastraFaint = { fg = c.faint },
    MastraBlame = { fg = c.faint, italic = true },
    MastraGitAdd = { fg = c.accent }, MastraGitChange = { fg = c.warn }, MastraGitDelete = { fg = c.err },
    MastraMatch = { fg = c.accent, bold = true }, MastraPicked = { bg = c.sel, bold = true },
    MastraModeNormal = { fg = c.ink, bg = c.accent, bold = true }, MastraModeInsert = { fg = c.ink, bg = c.def, bold = true },
    MastraModeVisual = { fg = c.ink, bg = c.hint, bold = true }, MastraModeReplace = { fg = c.ink, bg = c.keyword, bold = true },
    MastraModeCommand = { fg = c.ink, bg = c.literal, bold = true },
    MastraStatus = { fg = c.dim, bg = c.line }, MastraStatusFile = { fg = c.fg, bg = c.line, bold = true },
    MastraStatusMuted = { fg = c.muted, bg = c.line }, MastraStatusAccent = { fg = c.accent, bg = c.line, bold = true },
    MastraStatusAdd = { fg = c.accent, bg = c.line }, MastraStatusChange = { fg = c.warn, bg = c.line },
    MastraStatusDelete = { fg = c.err, bg = c.line }, MastraStatusHint = { fg = c.hint, bg = c.line },
    MastraExplorerRoot = { fg = c.accent, bold = true }, MastraExplorerCurrent = { fg = c.accent, bold = true, underline = true },
    MastraDashTitle = { fg = c.fg, bold = true }, MastraDashKey = { fg = c.ink, bg = c.accent, bold = true },
    WinBar = { fg = c.dim, bg = c.bg }, WinBarNC = { fg = c.muted, bg = c.bg },
    MastraCrumb = { fg = c.muted, bg = c.bg }, MastraCrumbFile = { fg = c.fg, bg = c.bg, bold = true },
    MastraSidebarTitle = { fg = c.muted, bg = c.line, bold = true },
    MastraTabDir = { fg = c.faint, bg = c.line }, MastraTabDirSel = { fg = c.muted, bg = c.bg },
    MastraTabClose = { fg = c.faint, bg = c.line }, MastraTabCloseSel = { fg = c.muted, bg = c.bg },
    MastraTabDot = { fg = c.accent, bg = c.line }, MastraTabDotSel = { fg = c.accent, bg = c.bg },
  }
  for group, spec in pairs(groups) do hl(group, spec) end
  for group, target in pairs({
    ['@comment'] = 'Comment', ['@punctuation'] = 'Delimiter', ['@string'] = 'String', ['@string.regexp'] = 'String',
    ['@string.escape'] = 'SpecialChar', ['@string.special'] = 'SpecialChar', ['@character'] = 'Character',
    ['@number'] = 'Number', ['@number.float'] = 'Float', ['@boolean'] = 'Boolean', ['@constant'] = 'Constant',
    ['@constant.builtin'] = 'Boolean', ['@keyword'] = 'Keyword', ['@keyword.return'] = 'Keyword',
    ['@operator'] = 'Operator', ['@variable'] = 'Identifier', ['@variable.builtin'] = 'Boolean',
    ['@variable.parameter'] = 'Identifier', ['@variable.member'] = 'Identifier', ['@property'] = 'Identifier',
    ['@function'] = 'Function', ['@function.call'] = 'Function', ['@function.builtin'] = 'Function',
    ['@function.method'] = 'Function', ['@function.method.call'] = 'Identifier', ['@constructor'] = 'Type',
    ['@type'] = 'Type', ['@type.builtin'] = 'Type', ['@module'] = 'Type', ['@tag'] = 'Tag',
    ['@tag.attribute'] = 'Function', ['@tag.delimiter'] = 'Delimiter', ['@markup.heading'] = 'Title',
    ['@markup.link'] = 'Underlined', ['@markup.link.url'] = 'Underlined', ['@markup.raw'] = 'String',
    ['@markup.quote'] = 'String', ['@markup.list'] = 'Keyword', ['@diff.plus'] = 'Added',
    ['@diff.minus'] = 'Removed', ['@diff.delta'] = 'Changed',
  }) do link(group, target) end
  hl('@markup.italic', { italic = true })
  hl('@markup.strong', { bold = true })
  hl('@markup.strikethrough', { strikethrough = true })
end
M.colorscheme()
vim.cmd('syntax on')
vim.cmd('filetype plugin indent on')

local group = api.nvim_create_augroup('MastraWorkstation', { clear = true })
local function on(events, opts) opts.group = group; api.nvim_create_autocmd(events, opts) end
local function map(modes, lhs, rhs, desc, opts)
  opts = opts or {}
  opts.desc = desc
  vim.keymap.set(modes, lhs, rhs, opts)
end

-- Treesitter where Neovim ships the parser; legacy syntax everywhere else.
on('FileType', { callback = function(args) pcall(vim.treesitter.start, args.buf) end })
on('TextYankPost', { callback = function() pcall((vim.hl or vim.highlight).on_yank, { higroup = 'IncSearch', timeout = 180 }) end })
-- Agents edit these files too: pick their changes up as soon as there's a moment.
on({ 'FocusGained', 'BufEnter', 'CursorHold' }, { command = 'silent! checktime' })

-- Completion: as you type, from buffers and a language server when the sandbox has one.
vim.diagnostic.config({
  severity_sort = true,
  virtual_text = { prefix = '●', spacing = 2 },
  float = { border = 'rounded', source = 'if_many' },
  signs = { text = { [vim.diagnostic.severity.ERROR] = '✕', [vim.diagnostic.severity.WARN] = '▲',
    [vim.diagnostic.severity.INFO] = '●', [vim.diagnostic.severity.HINT] = '◆' } },
})
local servers = {
  ts_ls = { cmd = { 'typescript-language-server', '--stdio' }, root_markers = { 'tsconfig.json', 'package.json', '.git' },
    filetypes = { 'typescript', 'typescriptreact', 'javascript', 'javascriptreact' } },
  pyright = { cmd = { 'pyright-langserver', '--stdio' }, filetypes = { 'python' }, root_markers = { 'pyproject.toml', '.git' } },
  rust_analyzer = { cmd = { 'rust-analyzer' }, filetypes = { 'rust' }, root_markers = { 'Cargo.toml', '.git' } },
  gopls = { cmd = { 'gopls' }, filetypes = { 'go', 'gomod' }, root_markers = { 'go.mod', '.git' } },
  lua_ls = { cmd = { 'lua-language-server' }, filetypes = { 'lua' }, root_markers = { '.luarc.json', '.git' } },
}
M.servers = {}
if vim.lsp.config then
  for name, config in pairs(servers) do
    if fn.executable(config.cmd[1]) == 1 then
      vim.lsp.config(name, config)
      vim.lsp.enable(name)
      table.insert(M.servers, name)
    end
  end
end
on('LspAttach', { callback = function(args)
  local client = vim.lsp.get_client_by_id(args.data.client_id)
  if client and client:supports_method('textDocument/completion') then
    vim.lsp.completion.enable(true, client.id, args.buf, { autotrigger = true })
  end
  map('n', 'gd', vim.lsp.buf.definition, 'Go to definition', { buffer = args.buf })
end })
local pum = function(yes, no) return function() return fn.pumvisible() == 1 and yes or no end end
map('i', '<Tab>', pum('<C-n>', '<Tab>'), 'Next completion', { expr = true })
map('i', '<S-Tab>', pum('<C-p>', '<S-Tab>'), 'Previous completion', { expr = true })
map('i', '<CR>', function()
  if fn.pumvisible() == 1 and fn.complete_info({ 'selected' }).selected ~= -1 then return '<C-y>' end
  -- A new line starts a new undo step, so Ctrl+Z doesn't take back everything typed since the file opened.
  return '<C-g>u<CR>'
end, 'Accept completion', { expr = true })

-- Small helpers.
local function run(cmd, opts, done)
  vim.system(cmd, vim.tbl_extend('force', { text = true }, opts or {}), function(result)
    vim.schedule(function() done(result) end)
  end)
end
local function ago(seconds)
  local delta = os.time() - seconds
  for _, unit in ipairs({ { 31536000, 'year' }, { 2592000, 'month' }, { 604800, 'week' }, { 86400, 'day' }, { 3600, 'hour' }, { 60, 'minute' } }) do
    local n = math.floor(delta / unit[1])
    if n >= 1 then return n .. ' ' .. unit[2] .. (n > 1 and 's' or '') .. ' ago' end
  end
  return 'just now'
end
local function split_path(path) return fn.fnamemodify(path, ':h'), fn.fnamemodify(path, ':t') end
local function float(lines, opts)
  local buf = api.nvim_create_buf(false, true)
  api.nvim_buf_set_lines(buf, 0, -1, false, lines)
  vim.bo[buf].modifiable = false
  vim.bo[buf].bufhidden = 'wipe'
  local width = opts.width or 20
  for _, line in ipairs(lines) do width = math.max(width, fn.strdisplaywidth(line) + 2) end
  width = math.min(width, vim.o.columns - 4)
  local height = math.min(#lines, vim.o.lines - 6)
  local win = api.nvim_open_win(buf, opts.enter ~= false, {
    relative = opts.relative or 'editor', row = opts.row or math.floor((vim.o.lines - height) / 2) - 1,
    col = opts.col or math.floor((vim.o.columns - width) / 2), width = width, height = math.max(height, 1),
    style = 'minimal', border = 'rounded', title = opts.title and (' ' .. opts.title .. ' ') or nil, title_pos = 'center',
  })
  for _, key in ipairs({ 'q', '<Esc>' }) do
    vim.keymap.set('n', key, function() pcall(api.nvim_win_close, win, true) end, { buffer = buf, nowait = true })
  end
  return buf, win
end

-- Git: signs beside changed lines, hunk preview and reset, and GitLens-style blame on the line.
local git = { base = {}, hunks = {}, timers = {} }
M.git = git
local gitns = api.nvim_create_namespace('mastra.git')
local blamens = api.nvim_create_namespace('mastra.blame')
local diff = vim.text and vim.text.diff or vim.diff

local function buf_path(buf)
  if not api.nvim_buf_is_valid(buf) or vim.bo[buf].buftype ~= '' then return nil end
  local name = api.nvim_buf_get_name(buf)
  if name == '' or fn.filereadable(name) == 0 then return nil end
  return name
end

function git.signs(buf)
  if not api.nvim_buf_is_valid(buf) then return end
  api.nvim_buf_clear_namespace(buf, gitns, 0, -1)
  local base = git.base[buf]
  if base == nil then git.hunks[buf] = nil return end
  local lines = api.nvim_buf_get_lines(buf, 0, -1, false)
  local current = table.concat(lines, '\n') .. '\n'
  local found = diff(base, current, { result_type = 'indices', algorithm = 'histogram' }) or {}
  local base_lines = vim.split(base, '\n', { plain = true })
  local hunks, count = {}, #lines
  for _, h in ipairs(found) do
    local sa, ca, sb, cb = h[1], h[2], h[3], h[4]
    local kind = ca == 0 and 'add' or cb == 0 and 'delete' or 'change'
    local first = cb == 0 and math.max(sb, 1) or sb
    local last = cb == 0 and first or sb + cb - 1
    table.insert(hunks, { kind = kind, first = first, last = last, old = vim.list_slice(base_lines, sa, sa + ca - 1),
      new = cb > 0 and vim.list_slice(lines, sb, sb + cb - 1) or {} })
    for line = first, math.min(last, count) do
      local added = kind == 'add' or (kind == 'change' and line - sb >= ca)
      api.nvim_buf_set_extmark(buf, gitns, line - 1, 0, {
        sign_text = kind == 'delete' and (sb == 0 and '▔' or '▁') or '▎',
        sign_hl_group = kind == 'delete' and 'MastraGitDelete' or added and 'MastraGitAdd' or 'MastraGitChange',
        priority = 5,
      })
    end
  end
  git.hunks[buf] = hunks
  vim.cmd('redrawstatus')
end

function git.refresh(buf)
  local path = buf_path(buf)
  if not path then return end
  local dir, name = split_path(path)
  run({ 'git', '-C', dir, 'show', 'HEAD:./' .. name }, {}, function(result)
    if result.code == 0 then git.base[buf] = result.stdout
    elseif (result.stderr or ''):match('not a git repository') then git.base[buf] = nil
    elseif (result.stderr or ''):match('exists on disk') or (result.stderr or ''):match('does not exist in') then git.base[buf] = ''
    else git.base[buf] = nil end
    git.signs(buf)
  end)
end

function git.schedule(buf)
  local timer = git.timers[buf] or uv.new_timer()
  git.timers[buf] = timer
  timer:stop()
  timer:start(150, 0, vim.schedule_wrap(function() git.signs(buf) end))
end

function git.hunk_at(buf, line)
  for _, h in ipairs(git.hunks[buf] or {}) do
    if line >= h.first and line <= math.max(h.last, h.first) then return h end
  end
end

function git.jump(direction)
  local buf, line = api.nvim_get_current_buf(), api.nvim_win_get_cursor(0)[1]
  local hunks = git.hunks[buf] or {}
  local target
  for i = direction > 0 and 1 or #hunks, direction > 0 and #hunks or 1, direction do
    local h = hunks[i]
    if (direction > 0 and h.first > line) or (direction < 0 and h.first < line) then target = h break end
  end
  target = target or hunks[direction > 0 and 1 or #hunks]
  if not target then return vim.notify('No changes since HEAD in this file', vim.log.levels.INFO) end
  api.nvim_win_set_cursor(0, { math.min(target.first, api.nvim_buf_line_count(buf)), 0 })
end

function git.preview()
  local buf = api.nvim_get_current_buf()
  local h = git.hunk_at(buf, api.nvim_win_get_cursor(0)[1])
  if not h then return vim.notify('No change under the cursor', vim.log.levels.INFO) end
  local lines = {}
  for _, l in ipairs(h.old) do table.insert(lines, '- ' .. l) end
  for _, l in ipairs(h.new) do table.insert(lines, '+ ' .. l) end
  local fbuf = float(lines, { relative = 'cursor', row = 1, col = 0, enter = false, title = h.kind .. ' since HEAD' })
  for i, l in ipairs(lines) do
    api.nvim_buf_set_extmark(fbuf, gitns, i - 1, 0, { line_hl_group = l:sub(1, 1) == '-' and 'DiffDelete' or 'DiffAdd' })
  end
  on({ 'CursorMoved', 'InsertEnter' }, { once = true, buffer = buf, callback = function()
    for _, win in ipairs(api.nvim_list_wins()) do
      if api.nvim_win_get_buf(win) == fbuf then pcall(api.nvim_win_close, win, true) end
    end
  end })
end

function git.reset()
  local buf = api.nvim_get_current_buf()
  local h = git.hunk_at(buf, api.nvim_win_get_cursor(0)[1])
  if not h then return vim.notify('No change under the cursor', vim.log.levels.INFO) end
  if h.kind == 'delete' then api.nvim_buf_set_lines(buf, h.first, h.first, false, h.old)
  else api.nvim_buf_set_lines(buf, h.first - 1, h.first - 1 + #h.new, false, h.old) end
  git.signs(buf)
end

function git.diff_head()
  local buf = api.nvim_get_current_buf()
  local base = git.base[buf]
  if base == nil then return vim.notify('This file is not in a git repository', vim.log.levels.WARN) end
  local ft = vim.bo[buf].filetype
  vim.cmd('diffthis')
  vim.cmd('leftabove vnew')
  local head = api.nvim_get_current_buf()
  api.nvim_buf_set_lines(head, 0, -1, false, vim.split(base:gsub('\n$', ''), '\n', { plain = true }))
  vim.bo[head].buftype, vim.bo[head].bufhidden, vim.bo[head].modifiable, vim.bo[head].filetype = 'nofile', 'wipe', false, ft
  pcall(api.nvim_buf_set_name, head, 'HEAD:' .. fn.fnamemodify(api.nvim_buf_get_name(buf), ':t'))
  vim.cmd('diffthis')
  vim.cmd('wincmd p')
end

git.blame_on = true
function git.blame()
  local buf = api.nvim_get_current_buf()
  api.nvim_buf_clear_namespace(buf, blamens, 0, -1)
  local path = buf_path(buf)
  if not git.blame_on or not path or git.base[buf] == nil or not api.nvim_get_mode().mode:match('^[ni]$') then return end
  local line = api.nvim_win_get_cursor(0)[1]
  local dir, name = split_path(path)
  local stdin = table.concat(api.nvim_buf_get_lines(buf, 0, -1, false), '\n') .. '\n'
  run({ 'git', '-C', dir, 'blame', '--porcelain', '--contents', '-', '-L', line .. ',' .. line, '--', name }, { stdin = stdin }, function(result)
    if result.code ~= 0 or not api.nvim_buf_is_valid(buf) or api.nvim_get_current_buf() ~= buf then return end
    if api.nvim_win_get_cursor(0)[1] ~= line then return end
    local out = result.stdout
    local sha = out:match('^(%x+)')
    local text
    if not sha or sha:match('^0+$') then text = 'You · not committed yet'
    else
      local author, time, summary = out:match('\nauthor ([^\n]*)'), tonumber(out:match('\nauthor%-time (%d+)')), out:match('\nsummary ([^\n]*)')
      text = string.format('%s, %s · %s', author or '?', time and ago(time) or '?', summary or '')
    end
    api.nvim_buf_clear_namespace(buf, blamens, 0, -1)
    api.nvim_buf_set_extmark(buf, blamens, line - 1, 0, { virt_text = { { '    ' .. text, 'MastraBlame' } }, virt_text_pos = 'eol', hl_mode = 'combine' })
  end)
end

on({ 'BufReadPost', 'BufWritePost', 'FileChangedShellPost' }, { callback = function(args) git.refresh(args.buf) end })
on('FocusGained', { callback = function() for _, b in ipairs(api.nvim_list_bufs()) do if api.nvim_buf_is_loaded(b) then git.refresh(b) end end end })
on({ 'TextChanged', 'TextChangedI' }, { callback = function(args) git.schedule(args.buf) end })
on('CursorHold', { callback = git.blame })
on({ 'CursorMoved', 'CursorMovedI', 'TextChangedI', 'InsertEnter', 'BufLeave' }, { callback = function(args) api.nvim_buf_clear_namespace(args.buf, blamens, 0, -1) end })
on({ 'BufDelete', 'BufWipeout' }, { callback = function(args)
  git.base[args.buf], git.hunks[args.buf] = nil, nil
  if git.timers[args.buf] then git.timers[args.buf]:close() git.timers[args.buf] = nil end
end })

-- The status bar, laid out like VS Code's: branch, changes and problems on the left; the cursor's place,
-- indentation, encoding, line endings and language on the right. In Vim mode it starts with the mode.
local branch = {}
local function refresh_branch()
  local cwd = fn.getcwd()
  run({ 'git', '-C', cwd, 'branch', '--show-current' }, {}, function(result)
    branch[cwd] = result.code == 0 and vim.trim(result.stdout) or ''
    vim.cmd('redrawstatus')
  end)
end
on({ 'VimEnter', 'DirChanged', 'FocusGained', 'BufWritePost' }, { callback = refresh_branch })
local modes = {
  n = { 'NORMAL', 'Normal' }, i = { 'INSERT', 'Insert' }, v = { 'VISUAL', 'Visual' }, V = { 'V-LINE', 'Visual' },
  ['\22'] = { 'V-BLOCK', 'Visual' }, R = { 'REPLACE', 'Replace' }, c = { 'COMMAND', 'Command' }, t = { 'TERMINAL', 'Insert' },
  s = { 'SELECT', 'Visual' }, S = { 'SELECT', 'Visual' },
}
local languages = {
  typescript = 'TypeScript', typescriptreact = 'TypeScript JSX', javascript = 'JavaScript', javascriptreact = 'JavaScript JSX',
  json = 'JSON', jsonc = 'JSON with Comments', markdown = 'Markdown', lua = 'Lua', python = 'Python', rust = 'Rust', go = 'Go',
  yaml = 'YAML', toml = 'TOML', sh = 'Shell Script', bash = 'Shell Script', zsh = 'Shell Script', css = 'CSS', scss = 'SCSS',
  html = 'HTML', sql = 'SQL', dockerfile = 'Dockerfile', vim = 'Vim Script', gitcommit = 'Git Commit', diff = 'Diff', text = 'Plain Text',
}
local function selecting() return api.nvim_get_mode().mode:match('^[vVsS\22\19]') ~= nil end
function M.statusline()
  local win = M.editor_win() or api.nvim_get_current_win()
  local buf = api.nvim_win_get_buf(win)
  local parts = {}
  if M.vim then
    local mode = modes[api.nvim_get_mode().mode:sub(1, 1)] or modes.n
    table.insert(parts, '%#MastraMode' .. mode[2] .. '# ' .. mode[1] .. ' ')
  end
  local b = branch[fn.getcwd()]
  if b and b ~= '' then table.insert(parts, '%#MastraStatusAccent# ⎇ ' .. b:gsub('%%', '%%%%') .. ' ') end
  local add, change, del = 0, 0, 0
  for _, h in ipairs(git.hunks[buf] or {}) do
    if h.kind == 'add' then add = add + #h.new
    elseif h.kind == 'delete' then del = del + #h.old
    else
      change = change + math.min(#h.old, #h.new)
      add = add + math.max(#h.new - #h.old, 0)
      del = del + math.max(#h.old - #h.new, 0)
    end
  end
  if add + change + del > 0 then
    table.insert(parts, '%#MastraStatusAdd# +' .. add .. '%#MastraStatusChange# ~' .. change .. '%#MastraStatusDelete# -' .. del .. ' ')
  end
  local counts = vim.diagnostic.count(buf)
  local e, w = counts[vim.diagnostic.severity.ERROR] or 0, counts[vim.diagnostic.severity.WARN] or 0
  table.insert(parts, (e > 0 and '%#MastraStatusDelete#' or '%#MastraStatusMuted#') .. ' ✕ ' .. e
    .. (w > 0 and '%#MastraStatusChange#' or '%#MastraStatusMuted#') .. ' ▲ ' .. w .. ' ')
  table.insert(parts, '%#MastraStatus#%=')
  local line = api.nvim_win_get_cursor(win)[1]
  local place = ('Ln %d, Col %d'):format(line, api.nvim_win_call(win, function() return fn.virtcol('.') end))
  if selecting() then
    local chars = fn.wordcount().visual_chars or 0
    if chars > 0 then place = place .. ' (' .. chars .. ' selected)' end
  end
  table.insert(parts, place .. '   ')
  if vim.bo[buf].buftype == '' then
    local encoding = vim.bo[buf].fileencoding ~= '' and vim.bo[buf].fileencoding or vim.o.encoding
    table.insert(parts, (vim.bo[buf].expandtab and 'Spaces: ' or 'Tab Size: ') .. fn.shiftwidth() .. '   '
      .. encoding:upper() .. '   ' .. (vim.bo[buf].fileformat == 'dos' and 'CRLF' or 'LF') .. '   ')
  end
  if #vim.lsp.get_clients({ bufnr = buf }) > 0 then table.insert(parts, '%#MastraStatusHint#◆ ') end
  local ft = vim.bo[buf].filetype
  if ft ~= '' then table.insert(parts, '%#MastraStatusMuted#' .. (languages[ft] or (ft:sub(1, 1):upper() .. ft:sub(2))) .. ' ') end
  return table.concat(parts)
end
o.statusline = '%!v:lua.MastraWorkstation.statusline()'

-- The file explorer's state; its functions follow the tab line.
local ex = { open = {}, hidden = false, status = {}, rows = {}, width = 30 }
M.explorer = ex

-- The window files open in: the current one, unless that's the explorer or a float.
local function editor_win()
  local function usable(win)
    return win ~= 0 and api.nvim_win_is_valid(win) and win ~= ex.win and api.nvim_win_get_config(win).relative == ''
  end
  local current = api.nvim_get_current_win()
  if usable(current) then return current end
  local previous = fn.win_getid(fn.winnr('#'))
  if usable(previous) then return previous end
  for _, win in ipairs(api.nvim_tabpage_list_wins(0)) do if usable(win) then return win end end
end
local function to_editor()
  local win = editor_win()
  if win then api.nvim_set_current_win(win) else vim.cmd('rightbelow vnew') end
end
M.to_editor = to_editor
M.editor_win = editor_win
-- Opens a file in the editor, or goes to it when it's open already.
local function open_file(path)
  to_editor()
  local buf = fn.bufadd(fn.fnamemodify(path, ':p'))
  vim.bo[buf].buflisted = true
  api.nvim_set_current_buf(buf)
end

-- Tabs, as in VS Code: one per open file, a dot while it has unsaved changes and × to close it, under the
-- explorer's title while it's open. The Workstation's diff opens a Neovim tab per changed file: those are listed then.
local function tab_files()
  local files = {}
  for _, buf in ipairs(api.nvim_list_bufs()) do
    if vim.bo[buf].buflisted and (api.nvim_buf_get_name(buf) ~= '' or vim.bo[buf].modified) then table.insert(files, buf) end
  end
  return files
end
M.tab_files = tab_files
function M.tab_click(buf, _, button)
  if not api.nvim_buf_is_valid(buf) then return end
  if button == 'm' then return M.close_tab(buf) end
  to_editor()
  api.nvim_set_current_buf(buf)
end
function M.tab_close(buf) if api.nvim_buf_is_valid(buf) then M.close_tab(buf) end end

local function escape(text) return (text:gsub('%%', '%%%%')) end
function M.tabline()
  local parts = {}
  if ex.is_open() and api.nvim_win_get_tabpage(ex.win) == api.nvim_get_current_tabpage() then
    local title = ' EXPLORER'
    table.insert(parts, '%#MastraSidebarTitle#' .. title .. string.rep(' ', api.nvim_win_get_width(ex.win) + 1 - #title))
  end
  if #api.nvim_list_tabpages() > 1 then
    for i, tab in ipairs(api.nvim_list_tabpages()) do
      local win = api.nvim_tabpage_get_win(tab)
      for _, w in ipairs(api.nvim_tabpage_list_wins(tab)) do
        if api.nvim_win_get_buf(win) ~= ex.buf then break end
        win = w
      end
      local name = api.nvim_buf_get_name(api.nvim_win_get_buf(win))
      local label = name == '' and 'Untitled' or fn.fnamemodify(name, ':t')
      local diffing = vim.wo[win].diff and ' ±' or ''
      local active = tab == api.nvim_get_current_tabpage()
      table.insert(parts, (active and '%#TabLineSel#' or '%#TabLine#') .. '%' .. i .. 'T ' .. i .. ' ' .. escape(label) .. diffing .. ' ')
    end
    return table.concat(parts) .. '%#TabLineFill#%T'
  end
  local shown = api.nvim_win_get_buf(editor_win() or 0)
  local files, tails = tab_files(), {}
  local function tail(buf)
    local name = api.nvim_buf_get_name(buf)
    return name == '' and 'Untitled' or fn.fnamemodify(name, ':t')
  end
  for _, buf in ipairs(files) do tails[tail(buf)] = (tails[tail(buf)] or 0) + 1 end
  for _, buf in ipairs(files) do
    local active, name = buf == shown, api.nvim_buf_get_name(buf)
    local sel, base = active and 'Sel' or '', active and '%#TabLineSel#' or '%#TabLine#'
    -- Two files of one name: each says which folder it's in.
    local dir = tails[tail(buf)] > 1 and name ~= '' and (' ' .. fn.fnamemodify(name, ':h:t')) or ''
    table.insert(parts, '%' .. buf .. '@v:lua.MastraWorkstation.tab_click@' .. base .. ' ' .. escape(tail(buf))
      .. '%#MastraTabDir' .. sel .. '#' .. escape(dir) .. base .. ' %X')
    local mark = vim.bo[buf].modified and ('%#MastraTabDot' .. sel .. '#●') or ('%#MastraTabClose' .. sel .. '#×')
    table.insert(parts, '%' .. buf .. '@v:lua.MastraWorkstation.tab_close@' .. mark .. base .. ' %X')
  end
  return table.concat(parts) .. '%#TabLineFill#'
end
o.tabline = '%!v:lua.MastraWorkstation.tabline()'

-- Breadcrumbs above each file, as in VS Code: its folders, then its name.
function M.winbar()
  local name = fn.fnamemodify(api.nvim_buf_get_name(0), ':~:.')
  local crumbs = vim.split(name, '/', { plain = true, trimempty = true })
  local file = table.remove(crumbs) or name
  local parts = { '%#MastraCrumb# ' }
  for _, dir in ipairs(crumbs) do table.insert(parts, escape(dir) .. ' › ') end
  table.insert(parts, '%#MastraCrumbFile#' .. escape(file))
  if vim.bo.modified then table.insert(parts, '%#MastraTabDotSel# ●') end
  return table.concat(parts)
end
local function crumbs(win)
  if not api.nvim_win_is_valid(win) then return end
  local buf = api.nvim_win_get_buf(win)
  local file = api.nvim_win_get_config(win).relative == '' and buf ~= ex.buf and api.nvim_buf_get_name(buf) ~= ''
    and vim.bo[buf].buftype ~= 'quickfix' and vim.bo[buf].buftype ~= 'terminal'
  vim.wo[win].winbar = file and '%{%v:lua.MastraWorkstation.winbar()%}' or ''
end
on({ 'BufWinEnter', 'BufFilePost', 'WinNew', 'WinEnter' }, { callback = function() crumbs(api.nvim_get_current_win()) end })

-- File explorer: a tree beside the editor, with git status and the open file revealed.
local exns = api.nvim_create_namespace('mastra.explorer')
local kinds = { ts = 'Function', tsx = 'Function', js = 'Boolean', jsx = 'Boolean', mjs = 'Boolean', json = 'String',
  md = 'Title', mdx = 'Title', lua = 'Identifier', py = 'Identifier', go = 'Identifier', rs = 'Keyword', css = 'Keyword',
  html = 'Keyword', yml = 'String', yaml = 'String', toml = 'String', sh = 'Boolean', lock = 'Comment' }

local function list(dir)
  local items = {}
  for name, kind in vim.fs.dir(dir) do
    if name ~= '.git' and (ex.hidden or name:sub(1, 1) ~= '.') then
      table.insert(items, { name = name, path = dir .. '/' .. name, dir = kind == 'directory' })
    end
    if #items >= 500 then break end
  end
  table.sort(items, function(a, b)
    if a.dir ~= b.dir then return a.dir end
    return a.name:lower() < b.name:lower()
  end)
  return items
end

function ex.git_status()
  local root = fn.getcwd()
  run({ 'git', '-C', root, 'status', '--porcelain=v1', '-uall' }, {}, function(result)
    ex.status = {}
    if result.code ~= 0 then return ex.render() end
    run({ 'git', '-C', root, 'rev-parse', '--show-toplevel' }, {}, function(top)
      -- git names files under its real path; the tree uses the working directory as given.
      local base = vim.trim(top.stdout or '')
      local real = uv.fs_realpath(root) or root
      if real ~= root and base:sub(1, #real) == real then base = root .. base:sub(#real + 1) end
      for line in (result.stdout or ''):gmatch('[^\n]+') do
        local code, rel = line:sub(1, 2), line:sub(4):gsub('^.* %-> ', '')
        local mark = code == '??' and '+' or code:match('D') and '−' or code:match('A') and '+' or '~'
        local path = base .. '/' .. rel
        ex.status[path] = mark
        local parent = fn.fnamemodify(path, ':h')
        while #parent >= #root and parent ~= '/' do
          ex.status[parent] = ex.status[parent] or '•'
          parent = fn.fnamemodify(parent, ':h')
        end
      end
      ex.render()
    end)
  end)
end

function ex.render()
  if not ex.buf or not api.nvim_buf_is_valid(ex.buf) then return end
  local root = fn.getcwd()
  local lines, rows = { ' ▣ ' .. fn.fnamemodify(root, ':t') }, { false }
  local function walk(dir, depth)
    for _, item in ipairs(list(dir)) do
      local twig = item.dir and (ex.open[item.path] and '▾ ' or '▸ ') or '  '
      table.insert(lines, string.rep('  ', depth) .. ' ' .. twig .. item.name .. (item.dir and '/' or ''))
      table.insert(rows, item)
      if item.dir and ex.open[item.path] then walk(item.path, depth + 1) end
    end
  end
  walk(root, 0)
  ex.rows = rows
  vim.bo[ex.buf].modifiable = true
  api.nvim_buf_set_lines(ex.buf, 0, -1, false, lines)
  vim.bo[ex.buf].modifiable, vim.bo[ex.buf].modified = false, false
  api.nvim_buf_clear_namespace(ex.buf, exns, 0, -1)
  api.nvim_buf_set_extmark(ex.buf, exns, 0, 0, { end_col = #lines[1], hl_group = 'MastraExplorerRoot' })
  for i, item in ipairs(rows) do
    if item then
      local start = #lines[i] - #item.name - (item.dir and 1 or 0)
      local ext = item.name:match('%.([%w]+)$')
      local hl_group = item.dir and 'Directory' or item.path == ex.current and 'MastraExplorerCurrent' or kinds[ext or ''] or 'Normal'
      api.nvim_buf_set_extmark(ex.buf, exns, i - 1, start, { end_col = #lines[i], hl_group = hl_group })
      api.nvim_buf_set_extmark(ex.buf, exns, i - 1, 0, { end_col = start, hl_group = 'MastraFaint' })
      local mark = ex.status[item.path]
      if mark then
        local hl_mark = mark == '+' and 'MastraGitAdd' or mark == '−' and 'MastraGitDelete' or mark == '•' and 'MastraMuted' or 'MastraGitChange'
        api.nvim_buf_set_extmark(ex.buf, exns, i - 1, 0, { virt_text = { { mark .. ' ', hl_mark } }, virt_text_pos = 'right_align' })
      end
    end
  end
end

function ex.is_open() return ex.win and api.nvim_win_is_valid(ex.win) end

function ex.reveal(path)
  ex.current = path
  if not ex.is_open() or not path then return end
  local root = fn.getcwd()
  if path:sub(1, #root + 1) ~= root .. '/' then return ex.render() end
  local parent = fn.fnamemodify(path, ':h')
  while #parent > #root do ex.open[parent] = true parent = fn.fnamemodify(parent, ':h') end
  ex.render()
  for i, item in ipairs(ex.rows) do
    if item and item.path == path then pcall(api.nvim_win_set_cursor, ex.win, { i, 0 }) end
  end
end

function ex.activate()
  local item = ex.rows[api.nvim_win_get_cursor(ex.win)[1]]
  if not item then return end
  if item.dir then ex.open[item.path] = not ex.open[item.path] return ex.render() end
  open_file(item.path)
end

function ex.collapse()
  local line = api.nvim_win_get_cursor(ex.win)[1]
  local item = ex.rows[line]
  if not item then return end
  if item.dir and ex.open[item.path] then ex.open[item.path] = nil return ex.render() end
  local parent = fn.fnamemodify(item.path, ':h')
  for i, row in ipairs(ex.rows) do
    if row and row.path == parent then
      ex.open[parent] = nil
      ex.render()
      return api.nvim_win_set_cursor(ex.win, { i, 0 })
    end
  end
end

function ex.create()
  local item = ex.rows[api.nvim_win_get_cursor(ex.win)[1]]
  local dir = item and (item.dir and item.path or fn.fnamemodify(item.path, ':h')) or fn.getcwd()
  vim.ui.input({ prompt = 'New file in ' .. fn.fnamemodify(dir, ':~:.') .. '/: ' }, function(name)
    if not name or name == '' then return end
    local path = dir .. '/' .. name
    if name:sub(-1) == '/' then fn.mkdir(path, 'p') ex.open[path:sub(1, -2)] = true ex.git_status() return end
    fn.mkdir(fn.fnamemodify(path, ':h'), 'p')
    open_file(path)
  end)
end

-- Opens or closes the explorer. It opens beside the editor, as Ctrl+B does in VS Code, or in focus to pick from.
function ex.toggle(focus)
  if ex.is_open() then
    if #api.nvim_tabpage_list_wins(api.nvim_win_get_tabpage(ex.win)) == 1 then vim.cmd('rightbelow vnew') end
    api.nvim_win_close(ex.win, true)
    ex.win = nil
    return
  end
  local previous = api.nvim_get_current_buf()
  if not ex.buf or not api.nvim_buf_is_valid(ex.buf) then
    ex.buf = api.nvim_create_buf(false, true)
    api.nvim_buf_set_name(ex.buf, 'mastra://explorer')
    vim.bo[ex.buf].filetype = 'mastra-explorer'
    vim.bo[ex.buf].bufhidden = 'hide'
    local function row() return ex.rows[api.nvim_win_get_cursor(ex.win)[1]] end
    local keys = {
      ['<CR>'] = ex.activate, l = ex.activate, o = ex.activate, h = ex.collapse, ['<Left>'] = ex.collapse,
      -- One click opens a file or folder, as in VS Code; Right opens a folder.
      ['<LeftRelease>'] = function() if fn.getmousepos().winid == ex.win then ex.activate() end end,
      ['<Right>'] = function()
        local item = row()
        if item and not (item.dir and ex.open[item.path]) then ex.activate() end
      end,
      R = function() ex.git_status() end, q = ex.toggle, a = ex.create,
      ['.'] = function() ex.hidden = not ex.hidden ex.render() end,
    }
    for key, fn_ in pairs(keys) do vim.keymap.set('n', key, fn_, { buffer = ex.buf, nowait = true }) end
  end
  local from = api.nvim_get_current_win()
  vim.cmd('topleft vsplit')
  ex.win = api.nvim_get_current_win()
  api.nvim_win_set_buf(ex.win, ex.buf)
  api.nvim_win_set_width(ex.win, ex.width)
  for option, value in pairs({ number = false, relativenumber = false, signcolumn = 'no', winfixwidth = true,
    cursorline = true, list = false, wrap = false, statuscolumn = '', winbar = '' }) do vim.wo[ex.win][option] = value end
  ex.reveal(buf_path(previous))
  ex.git_status()
  if not focus and api.nvim_win_is_valid(from) then api.nvim_set_current_win(from) end
end
function ex.focus()
  if ex.is_open() then api.nvim_set_current_win(ex.win) else ex.toggle(true) end
end
on('BufEnter', { callback = function(args)
  local path = buf_path(args.buf)
  if path and ex.is_open() and args.buf ~= ex.buf then ex.reveal(path) end
end })
on('DirChanged', { callback = function() if ex.is_open() then ex.git_status() end end })
on('BufWritePost', { callback = function() if ex.is_open() then ex.git_status() end end })
-- Quitting the last editor quits Neovim, rather than leaving the explorer on its own.
on('QuitPre', { callback = function()
  local cur = api.nvim_get_current_win()
  if not ex.is_open() or cur == ex.win or api.nvim_win_get_tabpage(ex.win) ~= api.nvim_get_current_tabpage() then return end
  for _, win in ipairs(api.nvim_tabpage_list_wins(0)) do
    if win ~= cur and win ~= ex.win and api.nvim_win_get_config(win).relative == '' then return end
  end
  pcall(api.nvim_win_close, ex.win, true)
  ex.win = nil
end })

-- Whether a buffer is a file to type in.
local function typing(buf) return vim.bo[buf].buftype == '' and vim.bo[buf].modifiable and not vim.bo[buf].readonly end

-- A picker in a float: files by fuzzy name, or lines by text with git grep.
local function picker(opts)
  local origin = api.nvim_get_current_win()
  local width = math.min(90, vim.o.columns - 6)
  local height = math.min(16, vim.o.lines - 10)
  local row = math.floor((vim.o.lines - height) / 2) - 2
  local col = math.floor((vim.o.columns - width) / 2)
  local results = api.nvim_create_buf(false, true)
  local rwin = api.nvim_open_win(results, false, { relative = 'editor', row = row + 3, col = col, width = width,
    height = height, style = 'minimal', border = 'rounded', focusable = false })
  local prompt = api.nvim_create_buf(false, true)
  local pwin = api.nvim_open_win(prompt, true, { relative = 'editor', row = row, col = col, width = width, height = 1,
    style = 'minimal', border = 'rounded', title = ' ' .. opts.title .. ' ', title_pos = 'center' })
  vim.bo[prompt].buftype = 'prompt'
  pcall(function() vim.bo[prompt].autocomplete = false end)
  fn.prompt_setprompt(prompt, '❯ ')
  vim.wo[rwin].cursorline = true
  vim.wo[rwin].winhighlight = 'CursorLine:MastraPicked'
  local ns = api.nvim_create_namespace('mastra.picker')
  local state = { items = {}, selected = 1 }
  local function close()
    pcall(api.nvim_win_close, pwin, true)
    pcall(api.nvim_win_close, rwin, true)
    local back = api.nvim_win_is_valid(origin)
    -- Back to typing in a file without editing it: the prompt's Insert mode carries on there.
    if M.vim or not back or not typing(api.nvim_win_get_buf(origin)) then vim.cmd('stopinsert') end
    if back then api.nvim_set_current_win(origin) end
  end
  local function draw()
    local lines = {}
    for i, item in ipairs(state.items) do lines[i] = ' ' .. item.label end
    if #lines == 0 then lines = { '  ' .. (state.empty or 'Nothing matches') } end
    api.nvim_buf_set_lines(results, 0, -1, false, lines)
    api.nvim_buf_clear_namespace(results, ns, 0, -1)
    for i, item in ipairs(state.items) do
      for _, pos in ipairs(item.positions or {}) do
        pcall(api.nvim_buf_set_extmark, results, ns, i - 1, pos + 1, { end_col = pos + 2, hl_group = 'MastraMatch' })
      end
      if item.dim then api.nvim_buf_set_extmark(results, ns, i - 1, 1, { end_col = 1 + item.dim, hl_group = 'MastraMuted' }) end
      if item.tail then api.nvim_buf_set_extmark(results, ns, i - 1, 1 + item.tail, { end_col = #lines[i], hl_group = 'MastraMuted' }) end
    end
    if #state.items == 0 then api.nvim_buf_set_extmark(results, ns, 0, 0, { line_hl_group = 'MastraMuted' }) end
    state.selected = math.max(1, math.min(state.selected, #state.items))
    pcall(api.nvim_win_set_cursor, rwin, { state.selected, 0 })
    api.nvim_win_set_config(rwin, { title = ' ' .. #state.items .. (state.total and (' of ' .. state.total) or '') .. ' ', title_pos = 'right' })
  end
  local function query() return (api.nvim_buf_get_lines(prompt, 0, 1, false)[1] or ''):gsub('^❯ ', '') end
  local function update()
    opts.search(query(), function(items, extra)
      if not api.nvim_buf_is_valid(results) then return end
      state.items, state.selected = items, 1
      state.total, state.empty = extra and extra.total, extra and extra.empty
      draw()
    end)
  end
  local function move(delta)
    state.selected = math.max(1, math.min(state.selected + delta, #state.items))
    pcall(api.nvim_win_set_cursor, rwin, { state.selected, 0 })
  end
  local function choose()
    local item = state.items[state.selected]
    close()
    if item then opts.open(item) end
  end
  for key, action in pairs({ ['<CR>'] = choose, ['<Esc>'] = close, ['<C-c>'] = close, ['<Down>'] = function() move(1) end,
    ['<Up>'] = function() move(-1) end, ['<C-n>'] = function() move(1) end, ['<C-p>'] = function() move(-1) end,
    ['<Tab>'] = function() move(1) end, ['<S-Tab>'] = function() move(-1) end }) do
    vim.keymap.set({ 'i', 'n' }, key, action, { buffer = prompt, nowait = true })
  end
  api.nvim_create_autocmd({ 'TextChangedI', 'TextChanged' }, { buffer = prompt, callback = update })
  api.nvim_create_autocmd('WinLeave', { buffer = prompt, once = true, callback = function() vim.schedule(close) end })
  vim.cmd('startinsert!')
  update()
end

local files_cache
function M.find_files()
  local function open(item) open_file(item.path) end
  local function search(files)
    picker({ title = 'Files', open = open, search = function(q, show)
      if q == '' then
        local items = {}
        for i = 1, math.min(#files, 200) do items[i] = { label = files[i], path = files[i] } end
        return show(items, { total = #files })
      end
      local found = fn.matchfuzzypos(files, q, { limit = 200 })
      local items = {}
      for i, path in ipairs(found[1]) do
        local positions = {}
        for _, p in ipairs(found[2][i]) do table.insert(positions, fn.byteidx(path, p)) end
        items[i] = { label = path, path = path, positions = positions }
      end
      show(items, { total = #files })
    end })
  end
  run({ 'git', 'ls-files', '--cached', '--others', '--exclude-standard' }, { cwd = fn.getcwd() }, function(result)
    local files = {}
    if result.code == 0 then files = vim.split(vim.trim(result.stdout), '\n', { trimempty = true })
    else
      for name, kind in vim.fs.dir(fn.getcwd(), { depth = 6 }) do
        if kind == 'file' and not name:match('^%.git/') and not name:match('node_modules/') then table.insert(files, name) end
        if #files > 5000 then break end
      end
    end
    files_cache = files
    search(files)
  end)
end

function M.grep()
  local pending
  picker({ title = 'Search text', search = function(q, show)
    if pending then pending:kill('sigterm') pending = nil end
    if #q < 2 then return show({}, { empty = 'Type two or more characters to search' }) end
    pending = vim.system({ 'git', 'grep', '-n', '-I', '--column', '--untracked', '-i', '-F', '-e', q }, { text = true, cwd = fn.getcwd() },
      function(result)
        vim.schedule(function()
          local items = {}
          for line in (result.stdout or ''):gmatch('[^\n]+') do
            local path, lnum, col, text = line:match('^(.-):(%d+):(%d+):(.*)$')
            if path then
              local prefix = path .. ':' .. lnum .. '  '
              local start = text:lower():find(q:lower(), 1, true)
              local positions = {}
              if start then for p = start, start + #q - 1 do table.insert(positions, #prefix + p - 1) end end
              table.insert(items, { label = prefix .. vim.trim(text), path = path, lnum = tonumber(lnum), col = tonumber(col),
                positions = positions, dim = #prefix })
            end
            if #items >= 300 then break end
          end
          show(items, { empty = 'No line has "' .. q .. '"' })
        end)
      end)
  end, open = function(item)
    open_file(item.path)
    pcall(api.nvim_win_set_cursor, 0, { item.lnum, math.max(item.col - 1, 0) })
  end })
end

-- Ask the agent: the selection, its file and lines, for the Workstation to put in the thread.
local ASK_LIMIT = 30000
function M.ask_payload(first, last)
  local buf = api.nvim_get_current_buf()
  first, last = math.min(first, last), math.max(first, last)
  local text = table.concat(api.nvim_buf_get_lines(buf, first - 1, last, false), '\n')
  local truncated = #text > ASK_LIMIT
  if truncated then text = text:sub(1, ASK_LIMIT) end
  local name = api.nvim_buf_get_name(buf)
  return { path = name ~= '' and fn.fnamemodify(name, ':p') or nil, cwd = fn.getcwd(), startLine = first, endLine = last,
    filetype = vim.bo[buf].filetype, text = text, truncated = truncated or nil }
end
function M.ask(first, last)
  local payload = M.ask_payload(first, last)
  local seq = '\27]' .. ${PROFILE_OSC} .. ';ask;' .. vim.base64.encode(vim.json.encode(payload)) .. '\7'
  if api.nvim_ui_send then api.nvim_ui_send(seq) else io.stdout:write(seq) end
  local lines = payload.startLine == payload.endLine and ('line ' .. payload.startLine) or ('lines ' .. payload.startLine .. '–' .. payload.endLine)
  api.nvim_echo({ { '✦ ', 'MastraAccent' }, { 'Asking the agent about ' .. lines .. ' of ' .. fn.fnamemodify(payload.path or '[scratch]', ':t') } }, false, {})
end
api.nvim_create_user_command('Ask', function(args) M.ask(args.line1, args.line2) end, { range = true, desc = 'Ask the agent about these lines' })
-- What's picked: the selection, else the change or the line under the cursor.
local function picked()
  if selecting() then
    local a, b = fn.line('v'), fn.line('.')
    return math.min(a, b), math.max(a, b)
  end
  local line = api.nvim_win_get_cursor(0)[1]
  local h = git.hunk_at(api.nvim_get_current_buf(), line)
  if h and h.kind ~= 'delete' then return h.first, h.last end
  return line, line
end
local function feed(keys) api.nvim_feedkeys(api.nvim_replace_termcodes(keys, true, false, true), 'n', false) end
function M.ask_here()
  local was_selecting = selecting()
  local first, last = picked()
  if was_selecting then feed('<Esc>') end
  M.ask(first, last)
end
map('x', '<leader>a', ':Ask<CR>', 'Ask the agent about the selection', { silent = true })
map('n', '<leader>a', M.ask_here, 'Ask the agent about this change, or this line')

-- Modeless editing, as in VS Code: a file opens ready to type, Shift with the arrows or the mouse selects, typing
-- replaces the selection, and Esc never leaves you in Normal mode. Vim mode brings Vim's modes back. It starts on for
-- whoever has a Neovim config of their own, and turning it on or off is remembered.
local vim_choice = fn.stdpath('state') .. '/mastra-workstation-vim-mode'
local user_config = fn.stdpath('config')
if fn.filereadable(vim_choice) == 1 then M.vim = fn.readfile(vim_choice)[1] == 'on'
else M.vim = fn.filereadable(user_config .. '/init.lua') == 1 or fn.filereadable(user_config .. '/init.vim') == 1 end

-- The mode the window calls for: typing in a file, Normal mode in the explorer, lists and read-only views.
function M.settle()
  if M.vim or api.nvim_win_get_config(0).relative ~= '' then return end
  local mode = api.nvim_get_mode().mode
  if typing(0) then if mode == 'n' then vim.cmd('startinsert') end
  elseif mode == 'i' then vim.cmd('stopinsert') end
end
on({ 'BufEnter', 'WinEnter' }, { callback = function() vim.schedule(M.settle) end })
-- What's typed is undone a pause at a time, as in VS Code, rather than everything since the file opened.
-- Autocomplete keeps CursorHoldI from firing, so a pause while typing is timed here instead. It shows the line's
-- blame and, as in VS Code, ends an undo step: Ctrl+Z takes back what was typed since the last pause.
local rest, settled, changed = uv.new_timer(), uv.new_timer(), false
on({ 'CursorMovedI', 'TextChangedI' }, { callback = function(args)
  rest:stop()
  rest:start(vim.o.updatetime, 0, vim.schedule_wrap(function() if api.nvim_get_mode().mode:sub(1, 1) == 'i' then git.blame() end end))
  if args.event ~= 'TextChangedI' then return end
  changed = true
  settled:stop()
  settled:start(1000, 0, vim.schedule_wrap(function()
    -- Autocomplete keeps Insert mode in its completion submode ("ic") while it waits on a menu.
    if not changed or M.vim or api.nvim_get_mode().mode:sub(1, 1) ~= 'i' or not typing(0) then return end
    changed = false
    -- Setting undolevels to itself starts a new undo step, without keys that would touch an open menu.
    vim.o.undolevels = vim.o.undolevels
  end))
end })
function M.apply_mode()
  o.keymodel = M.vim and '' or 'startsel,stopsel'
  o.selectmode = M.vim and '' or 'mouse,key'
  -- Shift+→ twice picks two characters, not three.
  o.selection = M.vim and 'inclusive' or 'exclusive'
end

-- What the commands do.
function M.new_file() to_editor() vim.cmd('enew') end
function M.save(buf)
  buf = buf or api.nvim_get_current_buf()
  if vim.bo[buf].buftype ~= '' then
    vim.notify('Only files can be saved', vim.log.levels.WARN)
    return false
  end
  local ok, err
  if api.nvim_buf_get_name(buf) == '' then
    local asked, name = pcall(fn.input, { prompt = 'Save as: ', default = fn.getcwd() .. '/', completion = 'file', cancelreturn = '' })
    if not asked or name == '' or name:sub(-1) == '/' then return false end
    fn.mkdir(fn.fnamemodify(name, ':p:h'), 'p')
    ok, err = pcall(api.nvim_buf_call, buf, function() vim.cmd('saveas ' .. fn.fnameescape(name)) end)
  else
    ok, err = pcall(api.nvim_buf_call, buf, function() vim.cmd('write') end)
  end
  if not ok then vim.notify((tostring(err):gsub('^.-:E%d+: ', '')), vim.log.levels.ERROR) end
  return ok
end
-- Closes a tab, asking first about unsaved changes. The last one closed leaves the welcome screen.
function M.close_tab(buf)
  buf = buf or api.nvim_win_get_buf(editor_win() or 0)
  if vim.bo[buf].modified then
    local name = api.nvim_buf_get_name(buf)
    local choice = fn.confirm('Save the changes to ' .. (name == '' and 'Untitled' or fn.fnamemodify(name, ':t')) .. '?',
      "&Save\n&Don't save\n&Cancel", 1)
    if choice == 1 then
      if not M.save(buf) then return end
    elseif choice ~= 2 then return end
  end
  local others = vim.tbl_filter(function(b) return b ~= buf end, tab_files())
  for _, win in ipairs(fn.win_findbuf(buf)) do
    api.nvim_win_call(win, function()
      local alternate = fn.bufnr('#')
      if alternate ~= buf and vim.tbl_contains(others, alternate) then api.nvim_set_current_buf(alternate)
      elseif #others > 0 then api.nvim_set_current_buf(others[#others])
      else
        vim.cmd('enew')
        M.dashboard()
      end
    end)
  end
  if api.nvim_buf_is_valid(buf) then api.nvim_buf_delete(buf, { force = true }) end
end
local function cycle(step)
  if #api.nvim_list_tabpages() > 1 then return vim.cmd(step > 0 and 'tabnext' or 'tabprevious') end
  local files, shown = tab_files(), api.nvim_win_get_buf(editor_win() or 0)
  if #files == 0 then return end
  local at = step > 0 and 0 or 1
  for i, b in ipairs(files) do if b == shown then at = i end end
  to_editor()
  api.nvim_set_current_buf(files[(at - 1 + step) % #files + 1])
end
function M.goto_line()
  local asked, answer = pcall(fn.input, { prompt = 'Go to line: ', cancelreturn = '' })
  local line = asked and tonumber(answer)
  if line then api.nvim_win_set_cursor(0, { math.max(1, math.min(math.floor(line), api.nvim_buf_line_count(0))), 0 }) end
end
function M.find() feed(api.nvim_get_mode().mode == 'i' and '<C-o>/' or '/') end
function M.replace()
  local asked, find = pcall(fn.input, { prompt = 'Replace: ', cancelreturn = '' })
  if not asked or find == '' then return end
  local pattern = '\\V' .. fn.escape(find, '\\/')
  if fn.search(pattern, 'nw') == 0 then return vim.notify('No "' .. find .. '" in this file') end
  local answered, with = pcall(fn.input, { prompt = 'Replace "' .. find .. '" with: ', cancelreturn = '\n' })
  if not answered or with == '\n' then return end
  local report = vim.o.report
  vim.o.report = 0
  vim.cmd(('keeppatterns %%s/%s/%s/ge'):format(pattern, fn.escape(with, '\\/&~')))
  vim.o.report = report
end
function M.comment()
  local first, last = fn.line('.'), fn.line('.')
  if selecting() then first, last = math.min(fn.line('v'), last), math.max(fn.line('v'), last) end
  local ok = pcall(function() require('vim._comment').toggle_lines(first, last) end)
  if not ok then vim.notify('Commenting needs Neovim 0.10 or later', vim.log.levels.WARN) end
end
local function move(step)
  local line, count = api.nvim_win_get_cursor(0)[1], api.nvim_buf_line_count(0)
  if line + step < 1 or line + step > count then return end
  local col = api.nvim_win_get_cursor(0)[2]
  vim.cmd(('silent move %d'):format(step < 0 and line - 2 or line + 1))
  api.nvim_win_set_cursor(0, { line + step, col })
end
local function shift(direction)
  local a, b = fn.line('v'), fn.line('.')
  vim.cmd(('silent %d,%d%s'):format(math.min(a, b), math.max(a, b), direction))
end
-- Copy, cut and paste share register m, so typing over a selection doesn't replace what was copied.
function M.copy_line() fn.setreg('m', { api.nvim_get_current_line() }, 'l') end
-- Pastes what was copied: a copied line goes in above the cursor's, as in VS Code; anything else at the cursor.
function M.paste()
  local lines, kind = fn.getreg('m', 1, true), fn.getregtype('m')
  if #lines == 0 then return end
  if kind == 'V' then
    local row, col = unpack(api.nvim_win_get_cursor(0))
    api.nvim_buf_set_lines(0, row - 1, row - 1, false, lines)
    api.nvim_win_set_cursor(0, { row + #lines, col })
  else
    api.nvim_put(lines, 'c', false, true)
  end
end
local function complete()
  if #vim.lsp.get_clients({ bufnr = 0, method = 'textDocument/completion' }) > 0 then vim.lsp.completion.get()
  else feed('<C-n>') end
end
local function lsp(method, run)
  return function()
    if #vim.lsp.get_clients({ bufnr = 0, method = method }) == 0 then
      return vim.notify('No language server for this file can do that')
    end
    run()
  end
end
local function problem(count)
  if vim.diagnostic.jump then vim.diagnostic.jump({ count = count, float = true })
  else (count > 0 and vim.diagnostic.goto_next or vim.diagnostic.goto_prev)({ float = true }) end
end
local function problems()
  if #vim.diagnostic.get() == 0 then return vim.notify('No problems') end
  vim.diagnostic.setqflist({ open = true })
end
local function redo() vim.cmd('silent! redo') end
local function blame()
  git.blame_on = not git.blame_on
  if not git.blame_on then api.nvim_buf_clear_namespace(0, blamens, 0, -1) end
  vim.notify('Line blame ' .. (git.blame_on and 'on' or 'off'))
end

-- The commands, with VS Code's keys. All commands (F1) lists them, and the keys of those marked vim stay in Vim
-- mode, where they don't stand in for one of Vim's own; Vim mode has the Space keys besides.
local commands = {
  { title = 'Open a file', keys = 'Ctrl+P', vim_keys = '␣ f', run = M.find_files, bind = { { '<C-p>', 'ni' } } },
  { title = 'Search the project', keys = 'Ctrl+Shift+F', vim_keys = '␣ /', vim = true, run = M.grep, bind = { { '<C-S-f>', 'ni' } } },
  { title = 'New file', keys = 'Ctrl+N', run = M.new_file, bind = { { '<C-n>', 'ni' } } },
  { title = 'Save', keys = 'Ctrl+S', vim = true, run = M.save, bind = { { '<C-s>', 'nis' } } },
  { title = 'Close the tab', keys = 'Ctrl+W', run = function() M.close_tab() end, bind = { { '<C-w>', 'ni' } } },
  { title = 'Next tab', keys = 'Ctrl+Tab', vim = true, run = function() cycle(1) end,
    bind = { { '<C-Tab>', 'ni' }, { '<C-PageDown>', 'ni' } } },
  { title = 'Previous tab', keys = 'Ctrl+Shift+Tab', vim = true, run = function() cycle(-1) end,
    bind = { { '<C-S-Tab>', 'ni' }, { '<C-PageUp>', 'ni' } } },
  { title = 'Find in the file', keys = 'Ctrl+F', run = M.find, bind = { { '<C-f>', 'i', '<C-o>/' }, { '<C-f>', 'n', '/' } } },
  { title = 'Find the next match', keys = 'F3', vim = true, run = function() feed('n') end,
    bind = { { '<F3>', 'i', '<C-o>n' }, { '<F3>', 'n', 'n' } } },
  { title = 'Find the previous match', keys = 'Shift+F3', vim = true, run = function() feed('N') end,
    bind = { { '<S-F3>', 'i', '<C-o>N' }, { '<S-F3>', 'n', 'N' } } },
  { title = 'Replace in the file', keys = '', vim = true, run = M.replace },
  { title = 'Go to a line', keys = 'Ctrl+G', run = M.goto_line, bind = { { '<C-g>', 'ni' } } },
  { title = 'Comment or uncomment', keys = 'Ctrl+/', vim_keys = 'gcc', vim = true, run = M.comment,
    bind = { { '<C-/>', 'nisx' }, { '<C-_>', 'nisx' }, { '<C-->', 'nisx' } } },
  { title = 'Move the line up', keys = 'Alt+↑', vim = true, run = function() move(-1) end, bind = { { '<M-Up>', 'ni' } } },
  { title = 'Move the line down', keys = 'Alt+↓', vim = true, run = function() move(1) end, bind = { { '<M-Down>', 'ni' } } },
  { title = 'Undo', keys = 'Ctrl+Z', palette = false,
    bind = { { '<C-z>', 'is', function() vim.cmd('silent! undo') end }, { '<C-z>', 'n', 'u' } } },
  { title = 'Redo', keys = 'Ctrl+Y', palette = false,
    bind = { { '<C-y>', 'is', redo }, { '<C-y>', 'n', '<C-r>' }, { '<C-S-z>', 'is', redo }, { '<C-S-z>', 'n', '<C-r>' } } },
  { title = 'Cut', keys = 'Ctrl+X', palette = false, bind = { { '<C-x>', 'i', '<C-o>"mdd' }, { '<C-x>', 's', '<C-g>"md' } } },
  { title = 'Copy', keys = 'Ctrl+C', palette = false,
    bind = { { '<C-c>', 'i', M.copy_line }, { '<C-c>', 's', '<C-g>"my' }, { '<C-c>', 'x', '"my' } } },
  { title = 'Paste', keys = 'Ctrl+V', palette = false, bind = { { '<C-v>', 'i', M.paste }, { '<C-v>', 's', '<C-g>"mP' } } },
  { title = 'Select everything', keys = 'Ctrl+A', palette = false,
    bind = { { '<C-a>', 'i', '<C-o>gg<C-o>gH<C-o>G' }, { '<C-a>', 'n', 'gggH<C-o>G' } } },
  { title = 'Indent', keys = 'Tab', palette = false, bind = { { '<Tab>', 's', function() shift('>') end } } },
  { title = 'Outdent', keys = 'Shift+Tab', palette = false, bind = { { '<S-Tab>', 's', function() shift('<') end } } },
  { title = 'Delete the word before', keys = 'Ctrl+Backspace', palette = false, vim = true, bind = { { '<C-BS>', 'i', '<C-w>' } } },
  { title = 'Delete the word after', keys = 'Ctrl+Delete', palette = false, vim = true, bind = { { '<C-Del>', 'i', '<C-o>dw' } } },
  { title = 'Close suggestions', keys = 'Esc', palette = false, bind = { { '<Esc>', 'i', function()
    return fn.pumvisible() == 1 and '<C-e>' or '<Cmd>nohlsearch<CR>'
  end, expr = true } } },
  { title = 'Suggest', keys = 'Ctrl+Space', vim = true, run = complete, bind = { { '<C-Space>', 'i' }, { '<C-@>', 'i' } } },
  { title = 'Go to the definition', keys = 'F12', vim_keys = 'gd', vim = true, run = lsp('textDocument/definition', vim.lsp.buf.definition),
    bind = { { '<F12>', 'ni' } } },
  { title = 'Find the references', keys = 'Shift+F12', vim_keys = 'grr', vim = true,
    run = lsp('textDocument/references', vim.lsp.buf.references), bind = { { '<S-F12>', 'ni' } } },
  { title = 'Rename the symbol', keys = 'F2', vim_keys = 'grn', vim = true, run = lsp('textDocument/rename', vim.lsp.buf.rename),
    bind = { { '<F2>', 'ni' } } },
  { title = 'Quick fix', keys = 'Ctrl+.', vim_keys = 'gra', vim = true, run = lsp('textDocument/codeAction', vim.lsp.buf.code_action),
    bind = { { '<C-.>', 'ni' } } },
  { title = 'Show the docs for the symbol', keys = '', vim_keys = 'K', vim = true, run = lsp('textDocument/hover', vim.lsp.buf.hover) },
  { title = 'Go to the next problem', keys = 'F8', vim_keys = ']d', vim = true, run = function() problem(1) end, bind = { { '<F8>', 'ni' } } },
  { title = 'Go to the previous problem', keys = 'Shift+F8', vim_keys = '[d', vim = true, run = function() problem(-1) end,
    bind = { { '<S-F8>', 'ni' } } },
  { title = 'Show the problem on this line', keys = '', vim_keys = '␣ d', vim = true, run = vim.diagnostic.open_float },
  { title = 'Show all problems', keys = 'Ctrl+Shift+M', vim = true, run = problems, bind = { { '<C-S-m>', 'ni' } } },
  { title = 'Go to the next change', keys = 'Alt+F5', vim_keys = ']h', vim = true, run = function() git.jump(1) end,
    bind = { { '<M-F5>', 'ni' } } },
  { title = 'Go to the previous change', keys = 'Shift+Alt+F5', vim_keys = '[h', vim = true, run = function() git.jump(-1) end,
    bind = { { '<M-S-F5>', 'ni' } } },
  { title = 'Preview the change', keys = '', vim_keys = '␣ hp', vim = true, run = git.preview },
  { title = 'Undo the change, back to HEAD', keys = '', vim_keys = '␣ hr', vim = true, run = git.reset },
  { title = 'Diff the file against HEAD', keys = '', vim_keys = '␣ gd', vim = true, run = git.diff_head },
  { title = 'Turn line blame on or off', keys = '', vim_keys = '␣ gb', vim = true, run = blame },
  { title = 'Ask the agent about the selection or line', keys = 'Ctrl+L', vim_keys = '␣ a', run = M.ask_here,
    bind = { { '<C-l>', 'nisx' } } },
  { title = 'Show or hide the explorer', keys = 'Ctrl+B', vim_keys = '␣ e', run = function() ex.toggle(false) end,
    bind = { { '<C-b>', 'ni' } } },
  { title = 'Go to the explorer', keys = 'Ctrl+Shift+E', vim = true, run = ex.focus, bind = { { '<C-S-e>', 'ni' } } },
  { title = 'Show or hide hidden files in the explorer', keys = '', vim = true,
    run = function() ex.hidden = not ex.hidden ex.render() end },
  { title = function() return M.vim and 'Turn Vim mode off' or 'Turn Vim mode on' end, keys = '', vim = true,
    run = function() M.set_vim(not M.vim) end },
  { title = 'All commands', keys = 'F1', vim_keys = '␣ ?', vim = true, palette = false, run = function() M.palette() end,
    bind = { { '<F1>', 'nisx' }, { '<C-S-p>', 'nisx' } } },
}
M.commands = commands

local bound = {}
function M.apply_keys()
  for _, b in ipairs(bound) do
    if fn.maparg(b.lhs, b.mode, false, true).desc == b.desc then pcall(vim.keymap.del, b.mode, b.lhs) end
  end
  bound = {}
  for _, cmd in ipairs(commands) do
    if not M.vim or cmd.vim then
      local desc = type(cmd.title) == 'function' and 'Vim mode' or cmd.title
      for _, key in ipairs(cmd.bind or {}) do
        for mode in key[2]:gmatch('.') do
          vim.keymap.set(mode, key[1], key[3] or cmd.run, { desc = desc, expr = key.expr })
          table.insert(bound, { mode = mode, lhs = key[1], desc = desc })
        end
      end
    end
  end
end
function M.set_vim(on)
  M.vim = on
  fn.mkdir(fn.fnamemodify(vim_choice, ':h'), 'p')
  fn.writefile({ on and 'on' or 'off' }, vim_choice)
  M.apply_mode()
  M.apply_keys()
  if on then
    vim.cmd('stopinsert')
    vim.notify('Vim mode on: Esc for Normal mode, i to type. Turn it off from All commands (␣ ?).')
  else
    M.settle()
    vim.notify('Vim mode off: type away. Turn it on again from All commands (F1).')
  end
  vim.cmd('redrawstatus')
end

-- All commands, by name, with their keys.
function M.palette()
  local width = math.min(90, vim.o.columns - 6) - 2
  local entries, titles = {}, {}
  for _, cmd in ipairs(commands) do
    if cmd.run and cmd.palette ~= false then
      local title = type(cmd.title) == 'function' and cmd.title() or cmd.title
      local keys = M.vim and (cmd.vim and cmd.keys ~= '' and cmd.keys or cmd.vim_keys) or cmd.keys
      table.insert(entries, { title = title, keys = keys or '', run = cmd.run })
      table.insert(titles, title)
    end
  end
  local function item(entry, positions)
    local gap = math.max(2, width - fn.strdisplaywidth(entry.title) - fn.strdisplaywidth(entry.keys))
    return { label = entry.title .. string.rep(' ', gap) .. entry.keys, tail = #entry.title + gap, positions = positions, run = entry.run }
  end
  picker({ title = 'All commands', search = function(q, show)
    if q == '' then return show(vim.tbl_map(function(entry) return item(entry) end, entries)) end
    local found, by_title = fn.matchfuzzypos(titles, q), {}
    for _, entry in ipairs(entries) do by_title[entry.title] = entry end
    local items = {}
    for i, title in ipairs(found[1]) do
      local positions = {}
      for _, p in ipairs(found[2][i]) do table.insert(positions, fn.byteidx(title, p)) end
      table.insert(items, item(by_title[title], positions))
    end
    show(items, { empty = 'No command matches' })
  end, open = function(chosen) vim.schedule(chosen.run) end })
end

-- Vim mode's Space keys, which work in Normal mode either way.
for _, k in ipairs({
  { '<leader>e', function() ex.toggle(true) end, 'File explorer' },
  { '<leader>f', M.find_files, 'Find a file' },
  { '<leader>/', M.grep, 'Search text in the project' },
  { ']h', function() git.jump(1) end, 'Next change' },
  { '[h', function() git.jump(-1) end, 'Previous change' },
  { '<leader>hp', git.preview, 'Preview the change' },
  { '<leader>hr', git.reset, 'Undo the change (back to HEAD)' },
  { '<leader>gd', git.diff_head, 'Diff this file against HEAD' },
  { '<leader>gb', blame, 'Line blame on or off' },
  { '<leader>d', vim.diagnostic.open_float, 'Problems on this line' },
  { '<leader>?', function() M.palette() end, 'All commands' },
}) do map('n', k[1], k[2], k[3]) end
M.apply_mode()
M.apply_keys()

-- A welcome screen when Neovim starts on nothing.
local logo = {
  '█▀▄▀█ ▄▀▀▄ ▄▀▀▀ ▀█▀ █▀▀▄ ▄▀▀▄',
  '█ ▀ █ █▄▄█  ▀▀▄  █  █▀▀▄ █▄▄█',
  '▀   ▀ ▀  ▀ ▀▀▀   ▀  ▀  ▀ ▀  ▀',
}
local taglines = { 'ready when you are', 'what are we shipping?', 'agents on deck', 'quiet sandbox, loud ideas' }
function M.dashboard()
  local buf = api.nvim_get_current_buf()
  if api.nvim_buf_get_name(buf) ~= '' or api.nvim_buf_line_count(buf) > 1 then return end
  local width, height = api.nvim_win_get_width(0), api.nvim_win_get_height(0)
  local lines, marks = {}, {}
  local function center(text) return string.rep(' ', math.max(0, math.floor((width - fn.strdisplaywidth(text)) / 2))) .. text end
  for _ = 1, math.max(1, math.floor(height / 2) - 12) do table.insert(lines, '') end
  for _, l in ipairs(logo) do table.insert(lines, center(l)) table.insert(marks, { #lines, 'logo' }) end
  table.insert(lines, '')
  table.insert(lines, center(taglines[(os.time() % #taglines) + 1]))
  table.insert(marks, { #lines, 'MastraMuted' })
  table.insert(lines, center(fn.fnamemodify(fn.getcwd(), ':~')))
  table.insert(marks, { #lines, 'MastraFaint' })
  table.insert(lines, '')
  local start = M.vim
    and { { '␣ f', 'Open a file' }, { '␣ /', 'Search the project' }, { '␣ e', 'Explorer' }, { '␣ ?', 'All commands' } }
    or { { 'Ctrl+P', 'Open a file' }, { 'Ctrl+Shift+F', 'Search the project' }, { 'Ctrl+B', 'Explorer' }, { 'F1', 'All commands' } }
  for _, k in ipairs(start) do
    local row = ' ' .. k[1] .. string.rep(' ', 14 - fn.strdisplaywidth(k[1])) .. k[2]
    table.insert(lines, center(row .. string.rep(' ', 34 - fn.strdisplaywidth(row))))
    table.insert(marks, { #lines, 'key', k[1] })
  end
  table.insert(lines, '')
  table.insert(lines, center(M.vim and 'Vim mode is on: turn it off from All commands' or 'Prefer Vim? Turn Vim mode on from All commands'))
  table.insert(marks, { #lines, 'MastraFaint' })
  vim.bo[buf].modifiable = true
  api.nvim_buf_set_lines(buf, 0, -1, false, lines)
  vim.bo[buf].modified, vim.bo[buf].modifiable, vim.bo[buf].buftype, vim.bo[buf].bufhidden = false, false, 'nofile', 'wipe'
  vim.cmd('stopinsert')
  vim.wo.number, vim.wo.cursorline, vim.wo.signcolumn, vim.wo.list = false, false, 'no', false
  local ns = api.nvim_create_namespace('mastra.dashboard')
  local gradient = { c.accent, c.name, c.def, c.hint, c.keyword, c.literal }
  for i, g in ipairs(gradient) do hl('MastraLogo' .. i, { fg = g, bold = true }) end
  for _, m in ipairs(marks) do
    local text = lines[m[1]]
    if m[2] == 'logo' then
      local start = #text:match('^%s*')
      local letters = { 0, 6, 11, 16, 20, 25 }
      for i, offset in ipairs(letters) do
        local from = fn.byteidx(text, fn.charidx(text, start) + offset)
        local to = fn.byteidx(text, fn.charidx(text, start) + (letters[i + 1] or 29))
        if from >= 0 and to >= 0 then api.nvim_buf_set_extmark(buf, ns, m[1] - 1, from, { end_col = to, hl_group = 'MastraLogo' .. i }) end
      end
    elseif m[2] == 'key' then
      local from = text:find(m[3], 1, true)
      api.nvim_buf_set_extmark(buf, ns, m[1] - 1, from - 2, { end_col = from + #m[3], hl_group = 'MastraDashKey' })
    else
      api.nvim_buf_set_extmark(buf, ns, m[1] - 1, 0, { end_col = #text, hl_group = m[2] })
    end
  end
  -- Typing starts a file: the welcome screen gives way to an empty buffer, and the window its options back.
  local win = api.nvim_get_current_win()
  api.nvim_create_autocmd('BufWinLeave', { buffer = buf, once = true, callback = function()
    vim.schedule(function()
      if not api.nvim_win_is_valid(win) then return end
      vim.wo[win].number, vim.wo[win].cursorline, vim.wo[win].signcolumn, vim.wo[win].list = true, true, 'yes', true
    end)
  end })
  for _, key in ipairs({ 'i', 'a', 'o', 'I', 'A', 'O', 'q' }) do
    vim.keymap.set('n', key, function()
      vim.cmd('enew')
      if key ~= 'q' then api.nvim_feedkeys(key, 'n', false) end
    end, { buffer = buf, nowait = true })
  end
end
-- On start, the explorer beside the editor, as in VS Code, when there's room for both; and the welcome screen
-- when Neovim starts on nothing.
on('VimEnter', { callback = function()
  vim.schedule(function()
    if vim.o.columns >= 80 then ex.toggle(false) end
    if fn.argc() == 0 then M.dashboard() end
  end)
end })

-- Your own config, after this one.
local config = fn.stdpath('config')
if fn.filereadable(config .. '/init.lua') == 1 then
  local ok, err = pcall(dofile, config .. '/init.lua')
  if not ok then vim.schedule(function() vim.notify('init.lua: ' .. tostring(err), vim.log.levels.ERROR) end) end
elseif fn.filereadable(config .. '/init.vim') == 1 then
  pcall(vim.cmd.source, config .. '/init.vim')
end
`;

/** Where the profile lives in the sandbox: one file per version, so a new profile reaches old sandboxes. */
export function profilePath(): string {
  const digest = createHash('sha256').update(NVIM_PROFILE).digest('hex').slice(0, 12);
  return `.mastra-workstation/nvim-profile-${digest}.lua`;
}
