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
import { Fragment } from 'react';
import type { ReactNode } from 'react';
import {
  GATEWAY_ENV,
  GATEWAY_PROVIDER_ID,
  closeModelSetupGuide,
  openModelSetupGuide,
  useModelSetupGuide,
  useOnMastraPlatform,
} from '../model-setup';
import type { ModelSetupGuide as Guide } from '../model-setup';

type ProviderGuide = Extract<Guide, { kind: 'provider' }>;

/** What each lab's keys look like, shown where the value goes. */
const KEY_EXAMPLES: Record<string, string> = {
  openai: 'sk-…',
  anthropic: 'sk-ant-…',
  google: 'AIza…',
  groq: 'gsk_…',
  xai: 'xai-…',
  openrouter: 'sk-or-…',
};

const SAVE_HINT = 'Save it and Studio updates when you’re back on this tab. Running mastra studio? Restart it.';

/**
 * How to set the key a model needs, opened from the model picker's notice. Locally that's `.env`; on Mastra Platform
 * it's the project's settings, which this links to directly. The Gateway guide stops at the key: its models then show
 * in the picker.
 */
export function ModelSetupGuide() {
  const guide = useModelSetupGuide();
  return (
    <Dialog open={Boolean(guide)} onOpenChange={open => !open && closeModelSetupGuide()}>
      <DialogContent>{guide ? <GuideBody guide={guide} /> : null}</DialogContent>
    </Dialog>
  );
}

function GuideBody({ guide }: { guide: Guide }) {
  const { onPlatform, links } = useOnMastraPlatform();
  const project = onPlatform ? links.project : undefined;
  if (guide.kind === 'gateway' && project) return <GatewayPlatformGuide settingsUrl={project.settings} />;
  if (guide.kind === 'gateway') return <GatewayLocalGuide keysUrl={links.gatewayKeys} />;
  if (project) return <ProviderPlatformGuide guide={guide} envVarsUrl={project.envVars} />;
  return <ProviderLocalGuide guide={guide} />;
}

function GuideLayout({
  title,
  description,
  footer,
  children,
}: {
  title: string;
  description: string;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-6">
        <Steps headingLevel={3} className="text-foreground">
          {children}
        </Steps>
        {footer}
      </DialogBody>
    </>
  );
}

function GatewayPlatformGuide({ settingsUrl }: { settingsUrl: string }) {
  return (
    <GuideLayout
      title="Turn on Mastra Gateway"
      description="Your deploys get a Gateway key from Mastra, and every model shows up in this picker."
    >
      <Steps.Step title="Turn on the deploy key" description="In this project’s settings, under Gateway.">
        <LinkButton href={settingsUrl} logo={GATEWAY_PROVIDER_ID}>
          Open settings
        </LinkButton>
      </Steps.Step>
      <Steps.Step
        title="Deploy again"
        description="The key applies on your next deploy: push a commit, or deploy from the CLI."
      />
    </GuideLayout>
  );
}

function GatewayLocalGuide({ keysUrl }: { keysUrl: string }) {
  return (
    <GuideLayout title="Set up Mastra Gateway" description="One API key, and every model shows up in this picker.">
      <Steps.Step title="Create an API key" description="In Mastra, under Gateway, API keys.">
        <LinkButton href={keysUrl} logo={GATEWAY_PROVIDER_ID}>
          Open Mastra
        </LinkButton>
      </Steps.Step>
      <EnvStep names={[GATEWAY_ENV]} example="msk-…" />
    </GuideLayout>
  );
}

function ProviderPlatformGuide({ guide, envVarsUrl }: { guide: ProviderGuide; envVarsUrl: string }) {
  return (
    <GuideLayout
      title={`Use your ${guide.name} key`}
      description="Studio reads it from this project’s environment variables."
      footer={<GatewayCard />}
    >
      <KeyStep guide={guide} />
      <Steps.Step
        title="Add it to environment variables"
        description={<EnvVarNames names={guide.envVar.split(', ')} />}
      >
        <LinkButton href={envVarsUrl}>Open environment variables</LinkButton>
      </Steps.Step>
      <Steps.Step
        title="Save and restart"
        description="On that page. Studio updates once the project is back up, no deploy needed."
      />
    </GuideLayout>
  );
}

function ProviderLocalGuide({ guide }: { guide: ProviderGuide }) {
  return (
    <GuideLayout
      title={`Use your ${guide.name} key`}
      description="Studio reads it from your project’s .env."
      footer={<GatewayCard />}
    >
      <KeyStep guide={guide} />
      <EnvStep names={guide.envVar.split(', ')} example={KEY_EXAMPLES[guide.providerId] ?? 'your-key'} />
    </GuideLayout>
  );
}

/** "As `A`, in this project's settings", or "As `A` and `B`, …" for a provider that reads several variables. */
function EnvVarNames({ names }: { names: string[] }) {
  return (
    <>
      As{' '}
      {names.map((name, index) => (
        <Fragment key={name}>
          {index > 0 ? (index === names.length - 1 ? ' and ' : ', ') : null}
          <InlineCode>{name}</InlineCode>
        </Fragment>
      ))}
      , in this project’s settings.
    </>
  );
}

function KeyStep({ guide }: { guide: ProviderGuide }) {
  return (
    <Steps.Step title={`Get an API key from ${guide.name}`}>
      {guide.keyUrl ? (
        <LinkButton href={guide.keyUrl} logo={guide.providerId}>
          Open {guide.name}
        </LinkButton>
      ) : null}
    </Steps.Step>
  );
}

function EnvStep({ names, example }: { names: string[]; example: string }) {
  return (
    <Steps.Step title="Add the key to .env" description={SAVE_HINT}>
      <div className="flex">
        <EnvVariablesField variables={names.map(name => ({ name, example }))} />
      </div>
    </Steps.Step>
  );
}

function GatewayCard() {
  return (
    <div className="flex items-center gap-3 rounded-xl bg-fill-subtle py-2 pr-2 pl-3">
      <ProviderLogo providerId={GATEWAY_PROVIDER_ID} size={16} />
      <Txt as="p" variant="body-sm" tone="muted" className="min-w-0 flex-1">
        Or use Mastra Gateway: one key for every model.
      </Txt>
      <Button size="sm" className="shrink-0" onClick={() => openModelSetupGuide({ kind: 'gateway' })}>
        Set it up
      </Button>
    </div>
  );
}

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
