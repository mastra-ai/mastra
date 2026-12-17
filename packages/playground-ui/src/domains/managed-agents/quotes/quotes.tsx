import { ComposerQuoteList } from './composer-quote-list';
import { QuoteSelectionToolbar } from './quote-selection-toolbar';
import { AnnotationMarkers } from '@/ds/components/ai/annotations/annotation-markers';
import { useChatAnnotations } from '@/ds/components/ai/annotations/chat-annotations';
import { useChatShellRegions } from '@/ds/components/ChatShell/chat-shell-context';

/**
 * The managed-agents chat's version of `TranscriptAnnotations`: Add to chat and Copy over selected text, and the
 * numbered bubbles of what was quoted. Pass it as the chat's `transcriptAnnotations` slot.
 */
export function TranscriptQuotes() {
  const { transcriptRef, composerInputRef } = useChatShellRegions();
  const { annotations, addAnnotation, removeAnnotation, setAnnotationComment } = useChatAnnotations();

  return (
    <>
      <AnnotationMarkers
        containerRef={transcriptRef}
        annotations={annotations}
        onRemove={removeAnnotation}
        onCommentChange={setAnnotationComment}
        noun="Quote"
      />
      <QuoteSelectionToolbar
        containerRef={transcriptRef}
        onQuote={quote => {
          addAnnotation(quote);
          composerInputRef.current?.focus();
        }}
      />
    </>
  );
}

/** The managed-agents chat's version of `ComposerAnnotations`: each waiting quote on its own line. */
export function ComposerQuotes() {
  const { annotations, removeAnnotation } = useChatAnnotations();
  if (annotations.length === 0) return null;
  return <ComposerQuoteList quotes={annotations} onRemove={removeAnnotation} />;
}
