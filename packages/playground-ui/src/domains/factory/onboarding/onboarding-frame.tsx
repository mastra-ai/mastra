import { forwardRef } from 'react';
import type { ReactNode } from 'react';
import { LogoWithoutText } from '@/ds/components/Logo';
import { Txt } from '@/ds/components/Txt';
import './onboarding.css';

export interface OnboardingFrameProps {
  title: ReactNode;
  /** Right side of the header, e.g. an account menu. */
  headerEnd?: ReactNode;
  /** The pinned visual shown beside the steps on wide screens. */
  preview?: ReactNode;
  children: ReactNode;
}

/** Factory's first-run page: steps on the left, a pinned preview card on the right. */
export const OnboardingFrame = forwardRef<HTMLElement, OnboardingFrameProps>(function OnboardingFrame(
  { title, headerEnd, preview, children },
  mainRef,
) {
  return (
    <div className="min-h-dvh bg-background text-foreground min-[900px]:grid min-[900px]:grid-cols-[minmax(0,600px)_minmax(0,1fr)]">
      <div className="flex min-h-dvh flex-col">
        <header className="flex items-center justify-between gap-3 px-6 py-4">
          <div className="flex items-center gap-3">
            <LogoWithoutText className="w-6" aria-hidden="true" />
            <Txt as="span" variant="label">
              Factory
            </Txt>
          </div>
          {headerEnd}
        </header>
        <main ref={mainRef} className="mx-auto flex w-full max-w-[520px] flex-col gap-2 px-4 py-6 min-[900px]:px-5">
          <Txt as="h1" variant="display" className="mb-4">
            {title}
          </Txt>
          {children}
        </main>
      </div>
      {preview && (
        <div className="sticky top-0 hidden h-dvh p-2 min-[900px]:block">
          <div className="onboarding-card h-full overflow-hidden rounded-studio-frame bg-card p-px">{preview}</div>
        </div>
      )}
    </div>
  );
});
