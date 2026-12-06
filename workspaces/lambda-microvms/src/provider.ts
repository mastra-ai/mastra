/**
 * AWS Lambda MicroVMs sandbox provider descriptor for MastraEditor.
 *
 * A sandbox the editor creates gets no storage (the editor's sandbox providers are given only the stored config), so
 * it finds its VM again only within the same process. Hosts that run more than one process construct
 * `LambdaMicrovmSandbox` in code with their Mastra `storage`.
 *
 * @example
 * ```typescript
 * import { lambdaMicrovmSandboxProvider } from '@mastra/lambda-microvms';
 *
 * const editor = new MastraEditor({
 *   sandboxes: { [lambdaMicrovmSandboxProvider.id]: lambdaMicrovmSandboxProvider },
 * });
 * ```
 */
import type { SandboxProvider } from '@mastra/core/editor';
import { DEFAULT_MAX_IDLE_SECONDS, LambdaMicrovmSandbox, MAX_LIFETIME_SECONDS, MIN_IDLE_SECONDS } from './sandbox';
import type { LambdaMicrovmIdlePolicy } from './sandbox';

/**
 * Serializable subset of LambdaMicrovmSandboxOptions for editor storage.
 * Runtime objects (client, storage, registry, hooks) are excluded.
 */
export interface LambdaMicrovmProviderConfig {
  /** Logical sandbox id; the same id finds the same VM. */
  id?: string;
  /** MicroVM image ARN, built with sandboxd. */
  image: string;
  /** Image version to run. */
  imageVersion?: string;
  /** AWS region for the Lambda MicroVMs client. */
  region?: string;
  /** Role the VM runs with. */
  executionRoleArn?: string;
  /** Ingress network connector ARNs. */
  ingressNetworkConnectors?: string[];
  /** Egress network connector ARNs. */
  egressNetworkConnectors?: string[];
  /** VM wall-clock lifetime in seconds. */
  maximumDurationInSeconds?: number;
  /** Lambda MicroVMs idle policy; fields left out take the provider's defaults. */
  idlePolicy?: LambdaMicrovmIdlePolicy;
  /** Default command time limit in milliseconds: 300000 (5 minutes) unless set; 0 for none. */
  timeout?: number;
  /** Default working directory for commands. */
  workingDirectory?: string;
  /** Environment variables for commands. */
  env?: Record<string, string>;
}

export const lambdaMicrovmSandboxProvider: SandboxProvider<LambdaMicrovmProviderConfig> = {
  id: 'lambda-microvms',
  name: 'AWS Lambda MicroVMs Sandbox',
  description: 'Sandbox on an AWS Lambda MicroVM, with background processes and the VM filesystem',
  configSchema: {
    type: 'object',
    required: ['image'],
    properties: {
      id: { type: 'string', description: 'Logical sandbox id. Defaults to a generated id.' },
      image: { type: 'string', description: 'MicroVM image ARN. The image must run sandboxd.' },
      imageVersion: {
        type: 'string',
        description: "Image version to run. Defaults to the image's latest active version.",
      },
      region: { type: 'string', description: 'AWS region for Lambda MicroVMs' },
      executionRoleArn: {
        type: 'string',
        description: 'IAM role the VM runs with. Without it, the VM has no AWS identity.',
      },
      ingressNetworkConnectors: {
        type: 'array',
        items: { type: 'string' },
        description: "Ingress network connector ARNs. Defaults to the region's HTTP_INGRESS connector.",
      },
      egressNetworkConnectors: {
        type: 'array',
        items: { type: 'string' },
        description: 'Egress network connector ARNs',
      },
      maximumDurationInSeconds: {
        type: 'integer',
        description: 'VM wall-clock lifetime in seconds, suspended time included',
        default: MAX_LIFETIME_SECONDS,
        minimum: 1,
        maximum: MAX_LIFETIME_SECONDS,
      },
      idlePolicy: {
        type: 'object',
        description:
          "Lambda MicroVMs idle policy. Fields left out take the provider's defaults, not the Lambda console's (300 s idle, 300 s suspended).",
        properties: {
          maxIdleDurationSeconds: {
            type: 'integer',
            description: 'Seconds without endpoint traffic before the VM is suspended',
            default: DEFAULT_MAX_IDLE_SECONDS,
            minimum: MIN_IDLE_SECONDS,
            maximum: MAX_LIFETIME_SECONDS,
          },
          suspendedDurationSeconds: {
            type: 'integer',
            description:
              'Seconds a suspended VM is kept before it is terminated (0: at once). Defaults to the VM lifetime.',
            minimum: 0,
            maximum: MAX_LIFETIME_SECONDS,
          },
          autoResumeEnabled: {
            type: 'boolean',
            description:
              'Resume a suspended VM on any endpoint request. Off by default: the provider resumes it itself.',
            default: false,
          },
        },
      },
      timeout: {
        type: 'number',
        description: 'Default command time limit in milliseconds; 0 for none.',
        default: 300000,
      },
      workingDirectory: { type: 'string', description: 'Default working directory for commands' },
      env: {
        type: 'object',
        description: 'Environment variables',
        additionalProperties: { type: 'string' },
      },
    },
  },
  createSandbox: config => new LambdaMicrovmSandbox(config),
};
