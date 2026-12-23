import { fileURLToPath } from 'node:url';

// The demo authorizes the router's direct stream. Agent signals require thread endpoints.
process.env.MASTRA_AGENT_SIGNALS = 'false';
// Keep Studio requests on the page's origin when the browser opens localhost or a loopback IP.
process.env.MASTRA_AUTO_DETECT_URL = 'true';

const cli = import.meta.resolve('mastra');
process.argv.splice(
  1,
  1,
  fileURLToPath(cli),
  'dev',
  '--request-context-presets',
  './.mastra/request-context-presets.json',
);
await import(cli);
