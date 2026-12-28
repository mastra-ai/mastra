import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MastraPlatform } from '@mastra/platform';
import { projectId, resourceId, startTestPlatform } from './test-server.js';
import { launchWorkstation, runMastraCode, takeMastraCodeLaunch } from './index.js';

// Mastra Code runs this file again, as `mastra workstation` runs itself again, against the same fixture.
const mastraCode = takeMastraCodeLaunch();
if (mastraCode) {
  await runMastraCode({
    platform: new MastraPlatform({
      accessToken: 'local-demo',
      apiUrl: process.env.WORKSTATION_DEMO_API_URL,
      organizationId: mastraCode.organizationId,
      observabilityEndpoints: JSON.parse(process.env.WORKSTATION_DEMO_OBSERVABILITY ?? '{}') as Record<string, string>,
    }),
    launch: mastraCode,
  });
} else {
  const server = await startTestPlatform();
  await seedDemoExperiments(server.platform);
  // Mastra Code is configured as anyone would configure it, here for the fixture's scripted Gateway,
  // so a real key or model of the caller's never reaches the fixture.
  process.env.MASTRA_GATEWAY_URL = server.gateway.gatewayUrl;
  process.env.MASTRA_GATEWAY_API_KEY = server.gateway.gatewayApiKey;
  process.env.MASTRACODE_MODEL_ID = 'mastra/openai/gpt-5-mini';
  // Mastra Code keeps its settings, sign-ins and threads apart from the caller's, so a provider
  // sign-in of theirs can't route around the fixture Gateway and no thread of theirs is resumed.
  const appData = mkdtempSync(join(tmpdir(), 'workstation-demo-mastra-code-'));
  process.env.MASTRA_APP_DATA_DIR = appData;
  // Past onboarding, which asks for a provider sign-in the Gateway makes unnecessary.
  writeFileSync(
    join(appData, 'settings.json'),
    JSON.stringify({ onboarding: { skippedAt: new Date().toISOString(), version: 1 } }),
  );
  process.env.WORKSTATION_DEMO_API_URL = server.apiUrl;
  process.env.WORKSTATION_DEMO_OBSERVABILITY = JSON.stringify(server.observabilityEndpoints);
  try {
    await launchWorkstation({
      platform: server.platform,
      resourceId,
      mastraCode: {
        launch: { command: process.execPath, args: [...process.execArgv, ...process.argv.slice(1)] },
      },
    });
  } finally {
    await server.close();
  }
}

/**
 * A prompt iterated over a week, for the demo only: enough experiments and results that the
 * Datasets charts have a history to draw. Tests keep the smaller fixture.
 */
async function seedDemoExperiments(platform: MastraPlatform) {
  const dataset = await platform.getProject(projectId).datasets.create({
    name: 'Tone checks',
    description: 'Replies a support agent should get right',
  });
  const items = await dataset.addItems({
    items: Array.from({ length: 12 }, (_, index) => ({ input: `Customer message ${index + 1}`, groundTruth: 'calm' })),
  });
  const runs = [
    { name: 'v1 terse', passes: 6 },
    { name: 'v2 friendly', passes: 8 },
    { name: 'v3 longer', passes: 7 },
    { name: 'v4 examples', passes: 10 },
    { name: 'v5 guardrails', passes: 11 },
    { name: 'v6 final', passes: 12 },
  ];
  for (const [day, run] of runs.entries()) {
    const { experimentId } = await dataset.createExperiment({ name: run.name });
    for (const [index, item] of items.entries()) {
      const startedAt = new Date(Date.UTC(2026, 11, 10 + day, 9, 0, index * 10));
      // Mostly quick, with a slow tail, so the histogram has a shape.
      const took = 400 + ((index * 7919 + day * 104729) % 1800) + (index === 11 ? 4200 : 0);
      await dataset.submitExperimentResult({
        experimentId,
        itemId: item.id,
        output: 'Sorry about that, here is what happens next.',
        ...(index >= run.passes ? { error: { message: 'Reply was not calm enough' } } : {}),
        startedAt,
        completedAt: new Date(startedAt.getTime() + took),
      });
    }
    await dataset.finalizeExperiment({ experimentId });
  }
}
