import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../api.ts';
import { errorText, useT } from '../i18n/index.ts';

export function Composer(props: {
  botName: string;
  draft: string;
  onDraftChange: (text: string) => void;
  activeTurnId: string | null;
  onSend: (text: string) => Promise<void>;
  onCancel: (turnId: string) => Promise<void>;
}) {
  const { t } = useT();
  const [sending, setSending] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const busy = props.activeTurnId !== null;

  useEffect(() => {
    field.current?.focus();
  }, []);

  async function submit() {
    const text = props.draft;
    if (text.trim() === '' || sending || busy) return;
    setSending(true);
    setErrorCode(null);
    try {
      await props.onSend(text);
      // Cleared only after the core accepted it: a failed send keeps the text.
      props.onDraftChange('');
    } catch (error) {
      setErrorCode(error instanceof ApiError ? error.code : 'generic');
    } finally {
      setSending(false);
      field.current?.focus();
    }
  }

  async function stop() {
    if (!props.activeTurnId) return;
    try {
      await props.onCancel(props.activeTurnId);
    } catch (error) {
      setErrorCode(error instanceof ApiError ? error.code : 'generic');
    }
  }

  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {errorCode && (
        <p className="composer-error" role="alert">
          {errorText(t, errorCode)}
        </p>
      )}
      <div className="composer-row">
        <textarea
          id="message"
          ref={field}
          rows={1}
          value={props.draft}
          placeholder={t.messagePlaceholder(props.botName)}
          aria-label={t.messagePlaceholder(props.botName)}
          onChange={(e) => {
            props.onDraftChange(e.target.value);
            if (errorCode) setErrorCode(null);
          }}
          onKeyDown={(e) => {
            // isComposing: Enter that confirms an IME candidate must not send.
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        {busy ? (
          <button type="button" className="stop" onClick={() => void stop()}>
            {t.stop}
          </button>
        ) : (
          <button type="submit" disabled={sending || props.draft.trim() === ''}>
            {t.send}
          </button>
        )}
      </div>
      <p className="hint">{t.sendHint}</p>
    </form>
  );
}
