import { useEffect, useLayoutEffect, useRef } from 'react';
import type { ThreadState } from '../../../src/core/fold.ts';
import type { BotConfig } from '../../../src/harness/harness.ts';
import { useT } from '../i18n/index.ts';
import type { Dict } from '../i18n/pt.ts';

/** Engine failures the window knows how to say in the person's language; the rest is shown as it came. */
function failureText(t: Dict, error: string): string {
  return error === 'claude CLI not found' ? t.errors.engine_missing : error;
}

/** How close to the bottom still counts as "following the conversation". */
const FOLLOW_THRESHOLD_PX = 80;

export function Thread(props: { bot: BotConfig; thread: ThreadState }) {
  const { t } = useT();
  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const { messages } = props.thread;
  const last = messages.at(-1);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  // Follow new text, unless the person scrolled up to read something older.
  useEffect(() => {
    const el = scroller.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [messages.length, last?.text, last?.status, last?.tools.length]);

  return (
    <div
      className="thread"
      ref={scroller}
      onScroll={(e) => {
        const el = e.currentTarget;
        following.current = el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_THRESHOLD_PX;
      }}
    >
      {messages.length === 0 ? (
        <p className="notice">{t.emptyThread(props.bot.name)}</p>
      ) : (
        <ol>
          {messages.map((message) => (
            <li key={message.id} className="message" data-role={message.role} data-status={message.status}>
              <span className="author">{message.role === 'user' ? t.you : props.bot.name}</span>
              <div className="bubble">
                {message.text}
                {message.status === 'streaming' && <span className="cursor" aria-label={t.working} />}
              </div>
              {message.tools.length > 0 && (
                <ul className="tools" aria-label={t.toolCalls}>
                  {message.tools.map((tool) => (
                    <li key={tool.id} className="tool" data-status={tool.status}>
                      <code>{tool.name}</code>
                      <span className="tool-status">{t.tool[tool.status]}</span>
                    </li>
                  ))}
                </ul>
              )}
              {message.status === 'cancelled' && <span className="tag">{t.cancelled}</span>}
              {message.status === 'failed' && (
                <span className="tag error">
                  {t.failed}
                  {message.error ? `: ${failureText(t, message.error)}` : ''}
                </span>
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
