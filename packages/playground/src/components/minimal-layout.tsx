import { ThemeProvider } from '@mastra/playground-ui/components/ThemeProvider';
import { Toaster } from '@mastra/playground-ui/components/Toaster';
import { TooltipProvider } from '@mastra/playground-ui/components/Tooltip';
import { AuthRequired } from '@/domains/auth/components/auth-required';
import { ModelSetupGuide } from '@/domains/llm/components/model-setup-guide';
import { StudioGatewayCredits } from '@/domains/llm/components/studio-gateway-credits';

export const MinimalLayout = ({ children }: { children: React.ReactNode }) => {
  return (
    <div className="h-screen bg-sidebar">
      <Toaster position="bottom-right" />
      <ThemeProvider defaultTheme="system">
        <TooltipProvider delayDuration={0}>
          {/* Opened from any model picker's notice, so it outlives the picker. */}
          <ModelSetupGuide />
          <div className="h-full overflow-y-auto">
            <AuthRequired>
              <StudioGatewayCredits>{children}</StudioGatewayCredits>
            </AuthRequired>
          </div>
        </TooltipProvider>
      </ThemeProvider>
    </div>
  );
};
