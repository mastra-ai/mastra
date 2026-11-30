import { Button } from '@mastra/playground-ui/components/Button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@mastra/playground-ui/components/Dialog';
import { EnvVariablesField } from '@mastra/playground-ui/components/EnvVariablesField';
import { InlineCode } from '@mastra/playground-ui/components/InlineCode';
import { Steps } from '@mastra/playground-ui/components/Steps';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { ProviderLogo } from '@mastra/playground-ui/domains/llm';
import { IconArrowUpRight } from '@mastra/playground-ui/icons/central/IconArrowUpRight';
import type { ReactNode } from 'react';
import {
  GATEWAY_ENV,
  GATEWAY_PROVIDER_ID,
  closeModelSetupGuide,
  openModelSetupGuide,
  platformUrls,
  useModelSetupGuide,
} from '../model-setup';
import { useMastraPlatform } from '@/lib/mastra-platform/hooks/use-mastra-platform';

/** Where each lab hands out keys. */
const KEY_EXAMPLES: Record<string, string> = {
  openai: 'sk-…',
  anthropic: 'sk-ant-…',
  google: 'AIza…',
  groq: 'gsk_…',
  xai: 'xai-…',
  openrouter: 'sk-or-…',
};

const SAVE_HINT = 'Save it and Studio updates when you’re back on this tab. Running mastra studio? Restart it.';

function LinkButton({ href, logo, children }: { href: string; logo?: string; children: ReactNode }) {
  return (
    <Button
      className="self-start"
      icon={logo ? <ProviderLogo providerId={logo} size={16} /> : undefined}
      iconEnd={<IconArrowUpRight aria-hidden />}
      render={<a href={href} target="_blank" rel="noreferrer" />}
    >
      {children}
    </Button>
  );
}

/**
 * How to set the key a model needs, opened from the model picker's notice. Locally that's `.env`; on Mastra Platform
 * it's the project's settings, which this links to directly. The Gateway guide stops at the key: its models then show
 * in the picker.
 */
export function ModelSetupGuide() {
  const guide = useModelSetupGuide();
  const { isMastraPlatform, mastraOrganizationId, mastraPlatformProjectId } = useMastraPlatform();
  const links = platformUrls(mastraOrganizationId, mastraPlatformProjectId);
  const onPlatform = isMastraPlatform && Boolean(links.project);
  const gateway = guide?.kind === 'gateway';

  let title = '';
  let description = '';
  let steps: ReactNode = null;
  if (guide?.kind === 'gateway' && onPlatform && links.project) {
    title = 'Turn on Mastra Gateway';
    description = 'Your deploys get a Gateway key from Mastra, and every model shows up in this picker.';
    steps = (
      <>
        <Steps.Step title="Turn on the deploy key" description="In this project’s settings, under Gateway.">
          <LinkButton href={links.project.settings} logo={GATEWAY_PROVIDER_ID}>
            Open settings
          </LinkButton>
        </Steps.Step>
        <Steps.Step
          title="Deploy again"
          description="The key applies on your next deploy: push a commit, or deploy from the CLI."
        />
      </>
    );
  } else if (guide?.kind === 'gateway') {
    title = 'Set up Mastra Gateway';
    description = 'One API key, and every model shows up in this picker.';
    steps = (
      <>
        <Steps.Step title="Create an API key" description="In Mastra, under Gateway, API keys.">
          <LinkButton href={links.gatewayKeys} logo={GATEWAY_PROVIDER_ID}>
            Open Mastra
          </LinkButton>
        </Steps.Step>
        <Steps.Step title="Add the key to .env" description={SAVE_HINT}>
          <div className="flex">
            <EnvVariablesField variables={[{ name: GATEWAY_ENV, example: 'msk-…' }]} />
          </div>
        </Steps.Step>
      </>
    );
  } else if (guide?.kind === 'provider') {
    const keyStep = (
      <Steps.Step title={`Get an API key from ${guide.name}`}>
        {guide.keyUrl ? (
          <LinkButton href={guide.keyUrl} logo={guide.providerId}>
            Open {guide.name}
          </LinkButton>
        ) : null}
      </Steps.Step>
    );
    title = `Use your ${guide.name} key`;
    if (onPlatform && links.project) {
      description = 'Studio reads it from this project’s environment variables.';
      steps = (
        <>
          {keyStep}
          <Steps.Step
            title="Add it to environment variables"
            description={
              <>
                As <InlineCode>{guide.envVar}</InlineCode>, in this project’s settings.
              </>
            }
          >
            <LinkButton href={links.project.envVars}>Open environment variables</LinkButton>
          </Steps.Step>
          <Steps.Step
            title="Save and restart"
            description="On that page. Studio updates once the project is back up, no deploy needed."
          />
        </>
      );
    } else {
      description = 'Studio reads it from your project’s .env.';
      steps = (
        <>
          {keyStep}
          <Steps.Step title="Add the key to .env" description={SAVE_HINT}>
            <div className="flex">
              <EnvVariablesField
                variables={guide.envVar.split(', ').map(name => ({
                  name,
                  example: KEY_EXAMPLES[guide.providerId] ?? 'your-key',
                }))}
              />
            </div>
          </Steps.Step>
        </>
      );
    }
  }

  return (
    <Dialog open={Boolean(guide)} onOpenChange={open => !open && closeModelSetupGuide()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-6">
          <Steps headingLevel={3} className="text-foreground">
            {steps}
          </Steps>
          {gateway ? null : (
            <div className="flex items-center gap-3 rounded-xl bg-fill-subtle py-2 pr-2 pl-3">
              <ProviderLogo providerId={GATEWAY_PROVIDER_ID} size={16} />
              <Txt as="p" variant="body-sm" tone="muted" className="min-w-0 flex-1">
                Or use Mastra Gateway: one key for every model.
              </Txt>
              <Button size="sm" className="shrink-0" onClick={() => openModelSetupGuide({ kind: 'gateway' })}>
                Set it up
              </Button>
            </div>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
