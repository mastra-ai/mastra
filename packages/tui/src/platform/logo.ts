/** The Mastra logo in Braille, same art as the Mastra Code setup screens (`mastracode/tui` banner). */
const ROWS = [
  '     ⣴⣾⣿⣷⣦⡀  ⢀⣴⣾⣿⣷⣦',
  '    ⢸⣿⣿⣿⣿⣿⡇  ⢸⣿⣿⣿⣿⣿⡇',
  '     ⠻⢿⣿⣿⣿⡇  ⢸⣿⣿⣿⣿⣿',
  '       ⠈⢻⣿⣷⡀⢀⣾⣿⡟⠙⢿⣿⣆',
  ' ⣴⣾⣿⣿⣶⡀  ⣿⣿⣿⣿⣿⣿  ⢸⣿⣿⣿⣷⣦',
  '⠸⣿⣿⣿⣿⣿⡇  ⣿⣿⣿⣿⣿⣿  ⢸⣿⣿⣿⣿⣿⠇',
  ' ⠹⢿⣿⡿⠟⠁  ⠘⠿⣿⣿⠿⠃  ⠈⠻⢿⣿⡿⠏',
];
const WIDTH = Math.max(...ROWS.map(r => r.length));
/** Rows padded to one width, so the art stays aligned when centered. */
export const LOGO = ROWS.map(r => r.padEnd(WIDTH));

/** Mastra brand green, lifted for dark backgrounds (Mastra Code's `accent`). */
export const ACCENT = '#62f69d';
