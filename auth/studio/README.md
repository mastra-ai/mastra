# @mastra/auth-studio

`@mastra/auth-studio` provides authentication, organizations, and role-based access control for Studio deployments backed by the Mastra shared API. Use it when a self-hosted Studio should use Mastra's hosted identity and organization services.

## Installation

```bash
npm install @mastra/auth-studio
```

## Usage

Configure the shared API URL and organization for your Studio deployment.

```typescript
import { MastraAuthStudio } from '@mastra/auth-studio';
import { Mastra } from '@mastra/core/mastra';

export const mastra = new Mastra({
  server: {
    auth: new MastraAuthStudio({
      sharedApiUrl: process.env.MASTRA_SHARED_API_URL,
      organizationId: process.env.MASTRA_ORGANIZATION_ID,
    }),
  },
});
```

### Scoped API keys

Configure both authentication and `MastraRBACStudio` to enforce API key permissions:

```typescript
import { MastraAuthStudio, MastraRBACStudio } from '@mastra/auth-studio';
import { Mastra } from '@mastra/core/mastra';

export const mastra = new Mastra({
  server: {
    auth: new MastraAuthStudio({
      organizationId: process.env.MASTRA_ORGANIZATION_ID,
      projectId: process.env.MASTRA_PROJECT_ID,
    }),
    rbac: new MastraRBACStudio({
      roleMapping: {
        admin: ['*'],
        member: ['agents:read'],
        _default: [],
      },
    }),
  },
});
```

The deployment project is resolved from the `projectId` option, then `MASTRA_PROJECT_ID`, then `projectId` in `.mastra-project.json` in the working directory. Caller-supplied project headers do not select the deployment project and are not forwarded to the verifier.

For a key with `apiKey.scope.projects: ['project-x']`, only a deployment configured for `project-x` authenticates the key. A different or unknown deployment project is denied. `projects: '*'` or an omitted project restriction allows any deployment project, subject to organization membership and permissions.

A non-null `apiKey.scope` must include a `permissions` array, which replaces role-based grants. For example, `['agents:execute']` permits agent execution but not memory writes or workflow execution, even if the verifier reports an admin role. An empty array grants no permissions. A scope without a `permissions` array is rejected. Only an explicit `apiKey.scope: null` (an unscoped key) uses the configured role mapping. Legacy verifier responses without API key metadata and user sessions remain supported; present but malformed key metadata is rejected.

Verification requests declare `x-mastra-auth-capabilities: scoped-api-keys-v1`. Both SaaS and customer-cloud verifiers must return `apiKey.scope` for scoped keys; the capability header does not grant authorization or choose a project.

Successful `sk_` verifications are cached for at most 30 seconds from the start of verification; cache hits do not extend that deadline. Failed key verifications are cached for 5 seconds. Cache entries are bounded and indexed by a hash of the credential and the deployment project, not the raw key. Revoked keys can remain usable until the successful verification expires, with a maximum 30-second lag. Session-cookie caching is unchanged.

#### Release dependency

Deployments must install a released version of `@mastra/auth-studio` containing scoped-key support and configure both auth and RBAC before using scoped keys. Deployments that install the latest package still need a package release and a rebuild; merging this source alone does not update running deployments. Server-side automatic auth/RBAC injection and its version gate are separate follow-up work. Do not enable scoped keys on older deployments that discard scope metadata.

## Documentation

- [Studio authentication](https://mastra.ai/docs/studio/auth)

## Changelog

See the [package changelog](https://github.com/mastra-ai/mastra/blob/main/auth/studio/CHANGELOG.md) for version history and release notes.

## Support

We have an [open community Discord](https://discord.gg/mastra-ai). Come and say hello and let us know if you have any questions or need any help getting things running.
