import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { PROFILE_OSC } from './profile.js';

/** The `NVIM_APPNAME` a config brought from this machine runs under in the sandbox. */
export const USER_CONFIG_APPNAME = 'mastra-workstation-nvim';
/** The largest config, before compression, that's copied in; plugins belong in Neovim's data directory. */
export const USER_CONFIG_LIMIT = 50 * 1024 * 1024;

/**
 * Loaded with `--cmd` ahead of a config brought from this machine, so it keeps what the Workstation needs from the
 * editor: `:Ask` reports lines to the pane as `OSC 5379 ; ask ; <base64 JSON>`, and Space a (your leader, a) runs it
 * unless your config maps that itself. Opening files and diffs goes over Neovim's socket and needs nothing here.
 */
export const USER_CONFIG_HOOK = String.raw`-- Mastra Workstation: :Ask and <leader>a for the agent. Your own config loads after this.
local api, fn = vim.api, vim.fn
local ASK_LIMIT = 30000
local function ask(first, last)
  local buf = api.nvim_get_current_buf()
  first, last = math.min(first, last), math.max(first, last)
  local text = table.concat(api.nvim_buf_get_lines(buf, first - 1, last, false), '\n')
  local truncated = #text > ASK_LIMIT
  if truncated then text = text:sub(1, ASK_LIMIT) end
  local name = api.nvim_buf_get_name(buf)
  local payload = { path = name ~= '' and fn.fnamemodify(name, ':p') or nil, cwd = fn.getcwd(), startLine = first,
    endLine = last, filetype = vim.bo[buf].filetype, text = text, truncated = truncated or nil }
  local seq = '\27]' .. ${PROFILE_OSC} .. ';ask;' .. vim.base64.encode(vim.json.encode(payload)) .. '\7'
  if api.nvim_ui_send then api.nvim_ui_send(seq) else io.stdout:write(seq) end
  api.nvim_echo({ { 'Asking the agent about ' .. (first == last and ('line ' .. first) or ('lines ' .. first .. '-' .. last)) } }, false, {})
end
api.nvim_create_user_command('Ask', function(args) ask(args.line1, args.line2) end, { range = true, desc = 'Ask the agent about these lines' })
-- After your config, so <leader> is yours.
api.nvim_create_autocmd('VimEnter', { once = true, callback = function()
  if fn.maparg('<leader>a', 'n') == '' then
    vim.keymap.set('n', '<leader>a', function() local line = api.nvim_win_get_cursor(0)[1]; ask(line, line) end,
      { desc = 'Ask the agent about this line' })
  end
  if fn.maparg('<leader>a', 'x') == '' then
    vim.keymap.set('x', '<leader>a', ':Ask<CR>', { silent = true, desc = 'Ask the agent about the selection' })
  end
end })
`;

/**
 * Writes the config into the sandbox's `$XDG_CONFIG_HOME/mastra-workstation-nvim` (`~/.config` by default) from the
 * gzipped tar on stdin, replacing what's there in one move, and says which config home it used.
 */
export const INSTALL_USER_CONFIG = (digest: string) => `base="\${XDG_CONFIG_HOME:-$HOME/.config}"
d="$base/${USER_CONFIG_APPNAME}"
mkdir -p "$base" || exit 4
rm -rf "$d.partial" && mkdir -p "$d.partial" && tar -xzf - -C "$d.partial" || exit 5
printf '%s' '${digest}' > "$d.partial/.mastra-workstation-digest" || exit 5
rm -rf "$d.old"
if [ -e "$d" ]; then mv "$d" "$d.old" || exit 6; fi
mv "$d.partial" "$d" && rm -rf "$d.old" || exit 6
printf 'base=%s\\n' "$base"`;

/** Which config the sandbox has, so an unchanged one isn't copied again. */
export const USER_CONFIG_STATE = `base="\${XDG_CONFIG_HOME:-$HOME/.config}"
printf 'base=%s\\n' "$base"
printf 'digest=%s\\n' "$(cat "$base/${USER_CONFIG_APPNAME}/.mastra-workstation-digest" 2>/dev/null)"`;

export interface PackedConfig {
  /** A gzipped tar of the directory's contents, without any `.git`, links followed. */
  archive: Buffer;
  /** Of the uncompressed tar, so a file changed, added or touched copies it again. */
  digest: string;
}

/** Packs a Neovim config directory on this machine for the sandbox. */
export async function packNvimConfig(dir: string): Promise<PackedConfig> {
  const info = await stat(dir).catch(() => undefined);
  if (!info?.isDirectory()) throw new Error(`Your Neovim config ${dir} isn't a directory on this machine.`);
  let tar: Buffer;
  try {
    ({ stdout: tar } = await promisify(execFile)(
      'tar',
      // macOS tar would add extended attributes, and ._ files for them, that Linux tar warns about.
      [
        '-c',
        '-f',
        '-',
        '-h',
        ...(process.platform === 'darwin' ? ['--no-xattrs'] : []),
        '--exclude',
        '.git',
        '-C',
        dir,
        '.',
      ],
      {
        encoding: 'buffer',
        maxBuffer: USER_CONFIG_LIMIT + 1024 * 1024,
        env: { ...process.env, COPYFILE_DISABLE: '1' },
      },
    ));
  } catch (error) {
    const reason =
      (error as { code?: string }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        ? `it's over ${USER_CONFIG_LIMIT / 1024 / 1024} MiB; keep plugins out of it`
        : ((error as { stderr?: Buffer }).stderr?.toString().trim() ?? String(error));
    throw new Error(`Couldn't pack your Neovim config ${dir}: ${reason}`);
  }
  if (tar.length > USER_CONFIG_LIMIT)
    throw new Error(
      `Couldn't pack your Neovim config ${dir}: it's over ${USER_CONFIG_LIMIT / 1024 / 1024} MiB; keep plugins out of it`,
    );
  return { archive: gzipSync(tar), digest: createHash('sha256').update(tar).digest('hex') };
}
