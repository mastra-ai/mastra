import { toast } from '@mastra/playground-ui/utils/toast';

/** An `onError` that toasts `<what failed>: <the error's message>`. */
export function failureToast(whatFailed: string) {
  return (error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unknown error';
    toast.error(`${whatFailed}: ${message}`);
  };
}
