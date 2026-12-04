import { LogoWithoutText } from '@mastra/playground-ui/components/Logo';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { StudioConfigForm } from './studio-config-form';

export const PlaygroundConfigGuard = () => {
  return (
    <div className="flex h-dvh w-full overflow-y-auto bg-sidebar">
      <div className="m-auto flex w-full max-w-md flex-col gap-6 px-4 py-8">
        <div className="flex flex-col items-center gap-6 text-center">
          <LogoWithoutText className="h-auto w-10" />
          <div className="flex flex-col gap-1.5">
            <Txt as="h1" variant="heading" tone="ink">
              Connect to your Mastra server
            </Txt>
            <Txt tone="muted">Studio shows the agents, workflows and tools it serves.</Txt>
          </div>
        </div>
        <StudioConfigForm />
      </div>
    </div>
  );
};
