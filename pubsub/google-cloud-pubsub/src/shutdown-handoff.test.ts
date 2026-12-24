import { shutdownHandoffCases } from '../../../packages/core/src/mastra/test-utils/shutdown-handoff-cases';
import { GoogleCloudPubSub } from './index';

// Needs the Pub/Sub emulator: docker compose -f .dev/docker-compose.yaml up -d pubsub-emulator
const EMULATOR_HOST = process.env.PUBSUB_EMULATOR_HOST ?? 'localhost:8085';

// Topic names are fixed, so each deploy gets its own project.
shutdownHandoffCases(prefix => new GoogleCloudPubSub({ projectId: prefix, apiEndpoint: EMULATOR_HOST }));
