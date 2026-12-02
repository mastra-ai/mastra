/** Under the composer: the picked model is one an admin no longer allows. */
export function StaleModelWarning({ provider, model }: { provider: string; model: string }) {
  return (
    <>
      <code>
        {provider}/{model}
      </code>{' '}
      is no longer allowed by admin policy. Pick a different model.
    </>
  );
}
