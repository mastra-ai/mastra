import { Button } from '@mastra/playground-ui/components/Button';
import { Field, FieldError, FieldLabel } from '@mastra/playground-ui/components/Field';
import { Form } from '@mastra/playground-ui/components/Form';
import { Input } from '@mastra/playground-ui/components/Input';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { SkeletonRows } from '@mastra/playground-ui/components/Skeleton';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { IconArrowBoxRight } from '@mastra/playground-ui/icons/central/IconArrowBoxRight';
import { IconLock } from '@mastra/playground-ui/icons/central/IconLock';
import { useSSOLogin, useAuthCapabilities, useCredentialsLogin, useCredentialsSignUp } from '@mastra/react/hooks/auth';
import { useState } from 'react';
import { LoginLayout } from './login-layout';
import { withStudioBasePath } from '@/lib/studio-base-path';

export type LoginPageProps = {
  /** URL to redirect to after successful login */
  redirectUri?: string;
  /** Callback when login is successful */
  onSuccess?: () => void;
  /** Initial mode - 'signin' or 'signup' */
  initialMode?: 'signin' | 'signup';
  /** Error message to display (e.g. from a failed OAuth redirect) */
  errorMessage?: string | null;
};

/**
 * Login page component.
 *
 * Renders a login/signup form based on the auth capabilities:
 * - For SSO-only: Shows SSO login button
 * - For credentials-only: Shows email/password form with sign in/sign up toggle
 * - For both: Shows both options
 *
 * @example
 * ```tsx
 * import { LoginPage } from '@/domains/auth/components/login-page';
 *
 * function LoginRoute() {
 *   return (
 *     <LoginPage
 *       redirectUri={window.location.origin}
 *       onSuccess={() => window.location.href = '/'}
 *     />
 *   );
 * }
 * ```
 */
export function LoginPage({ redirectUri, onSuccess, initialMode = 'signin', errorMessage }: LoginPageProps) {
  const { data: capabilities, isLoading: isLoadingCapabilities } = useAuthCapabilities();
  const { mutate: credentialsLogin, isPending: isLoginPending, error: loginError } = useCredentialsLogin();
  const { mutate: credentialsSignUp, isPending: isSignUpPending, error: signUpError } = useCredentialsSignUp();
  const { mutate: ssoLogin, isPending: isSSOPending } = useSSOLogin();

  const [mode, setMode] = useState<'signin' | 'signup'>(initialMode);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  if (isLoadingCapabilities) {
    return (
      <LoginLayout title={initialMode === 'signup' ? 'Create your account' : 'Sign in to Mastra Studio'}>
        <SkeletonRows label="Loading sign-in options" rows={3} rowClassName="h-control-md w-full" className="gap-4" />
      </LoginLayout>
    );
  }

  if (!capabilities?.enabled || !capabilities?.login) {
    return <div className="text-muted-foreground">Authentication is not configured</div>;
  }

  const { login } = capabilities;
  const hasSSO = login.type === 'sso' || login.type === 'both';
  const hasCredentials = login.type === 'credentials' || login.type === 'both';
  const sso = login.sso;
  const signUpEnabled = login.signUpEnabled !== false; // defaults to true

  const isSignIn = mode === 'signin' || !signUpEnabled; // force signin mode if signup disabled
  const isPending = isSignIn ? isLoginPending : isSignUpPending;
  const error = isSignIn ? loginError : signUpError;

  const handleSuccess = () => {
    if (onSuccess) {
      onSuccess();
    } else if (redirectUri) {
      window.location.href = redirectUri;
    } else {
      window.location.href = withStudioBasePath('/');
    }
  };

  const handleCredentialsSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isSignIn) {
      credentialsLogin({ email, password }, { onSuccess: handleSuccess });
    } else {
      credentialsSignUp({ email, password, name: name || undefined }, { onSuccess: handleSuccess });
    }
  };

  const handleSSOLogin = () => {
    ssoLogin(
      { redirectUri },
      {
        onSuccess: data => {
          window.location.href = data.url;
        },
      },
    );
  };

  const toggleMode = () => {
    setMode(isSignIn ? 'signup' : 'signin');
    // Clear any errors when switching modes
  };

  const description = login.description ? (
    <div className="flex items-start gap-2.5 rounded-md bg-nested p-3">
      <IconLock className="mt-0.5 size-icon-md shrink-0 text-muted-foreground" />
      <Txt tone="muted">{login.description}</Txt>
    </div>
  ) : null;

  const errorBanner = errorMessage ? (
    <div role="alert">
      <Notice variant="destructive">{errorMessage}</Notice>
    </div>
  ) : null;

  return (
    <LoginLayout
      title={isSignIn ? 'Sign in to Mastra Studio' : 'Create your account'}
      description={description}
      errorBanner={errorBanner}
    >
      {hasCredentials && (
        <Form onSubmit={handleCredentialsSubmit}>
          {!isSignIn && (
            <Field>
              <FieldLabel>Name</FieldLabel>
              <Input
                name="name"
                type="text"
                autoComplete="name"
                value={name}
                onChange={e => setName(e.target.value)}
                placeholder="Your name"
                variant="default"
                size="lg"
              />
            </Field>
          )}

          <Field>
            <FieldLabel required>Email</FieldLabel>
            <Input
              name="email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={e => setEmail(e.target.value)}
              placeholder="you@example.com"
              required
              variant="default"
              size="lg"
            />
            <FieldError />
          </Field>

          <Field>
            <FieldLabel required>Password</FieldLabel>
            <Input
              name="password"
              type="password"
              autoComplete={isSignIn ? 'current-password' : 'new-password'}
              value={password}
              onChange={e => setPassword(e.target.value)}
              placeholder={isSignIn ? 'Enter your password' : 'Create a password'}
              required
              variant="default"
              size="lg"
            />
            <FieldError />
          </Field>

          {error ? (
            <div role="alert">
              <Notice variant="destructive">{error.message}</Notice>
            </div>
          ) : null}

          <Button icon={<IconArrowBoxRight />} type="submit" loading={isPending} className="w-full" size="lg">
            {isSignIn ? 'Sign in' : 'Create account'}
          </Button>

          {signUpEnabled && (
            <div className="text-center">
              <Txt as="span" variant="body" tone="muted">
                {isSignIn ? "Don't have an account? " : 'Already have an account? '}
              </Txt>
              <button type="button" onClick={toggleMode} className="text-foreground hover:underline">
                <Txt as="span" variant="body" className="block">
                  {isSignIn ? 'Sign up' : 'Sign in'}
                </Txt>
              </button>
            </div>
          )}
        </Form>
      )}

      {hasSSO && hasCredentials && (
        <div className="relative">
          <div className="absolute inset-0 flex items-center">
            <div className="w-full border-t border-border" />
          </div>
          <div className="relative flex justify-center">
            <Txt as="span" variant="body" tone="muted" className="bg-sidebar px-2">
              or continue with
            </Txt>
          </div>
        </div>
      )}

      {hasSSO && sso && (
        <Button icon={sso.icon} onClick={handleSSOLogin} className="w-full" size="lg" loading={isSSOPending}>
          {sso.text || 'Sign in'}
        </Button>
      )}
    </LoginLayout>
  );
}
