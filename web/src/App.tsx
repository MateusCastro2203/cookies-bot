import { useMemo, useState } from 'react';
import { emptyThread } from '../../src/core/fold.ts';
import { createApi } from './api.ts';
import { Composer } from './components/Composer.tsx';
import { Sidebar } from './components/Sidebar.tsx';
import { Thread } from './components/Thread.tsx';
import { readConfig } from './config.ts';
import { useT } from './i18n/index.ts';
import { threadIdFor, useThreads } from './useThreads.ts';

export function App() {
  const config = useMemo(readConfig, []);
  const { t } = useT();
  if (!config) return <p className="notice">{t.missingConfig}</p>;
  return <Chat apiBase={config.apiBase} token={config.token} />;
}

function Chat(props: { apiBase: string; token: string }) {
  const api = useMemo(() => createApi(props), [props.apiBase, props.token]);
  const { bots, threads, status, send, cancel } = useThreads(api);
  const { t } = useT();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** One draft per bot, so switching conversations never loses typed text. */
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  const selected = bots.find((bot) => bot.id === selectedId) ?? bots[0] ?? null;
  const thread = selected ? (threads[threadIdFor(selected.id)] ?? emptyThread(threadIdFor(selected.id))) : null;
  const activeBotIds = new Set(
    bots.filter((bot) => threads[threadIdFor(bot.id)]?.activeTurnId != null).map((bot) => bot.id),
  );

  return (
    <div className="app">
      <Sidebar
        bots={bots}
        selectedId={selected?.id ?? null}
        activeBotIds={activeBotIds}
        status={status}
        onSelect={setSelectedId}
      />
      <main className="conversation">
        {selected && thread ? (
          <>
            <header className="conversation-header">
              <h1>{selected.name}</h1>
              <code>{selected.model}</code>
            </header>
            <Thread key={selected.id} bot={selected} thread={thread} />
            <Composer
              key={`composer-${selected.id}`}
              botName={selected.name}
              draft={drafts[selected.id] ?? ''}
              onDraftChange={(text) => setDrafts((all) => ({ ...all, [selected.id]: text }))}
              activeTurnId={thread.activeTurnId}
              onSend={(text) => send(selected.id, text)}
              onCancel={cancel}
            />
          </>
        ) : (
          <p className="notice">{status === 'connected' ? t.noBotSelected : t.loadingBots}</p>
        )}
      </main>
    </div>
  );
}
