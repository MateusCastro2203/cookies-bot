import { useMemo, useState } from 'react';
import { emptyThread } from '../../src/core/fold.ts';
import { createApi } from './api.ts';
import { BotEditor } from './components/BotEditor.tsx';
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
  const { bots, threads, status, loaded, reload, send, cancel } = useThreads(api);
  /** The editor takes the place of the conversation while open. */
  const [editing, setEditing] = useState<{ botId: string | null } | null>(null);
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
        loaded={loaded}
        onSelect={(botId) => {
          setSelectedId(botId);
          setEditing(null);
        }}
        onNew={() => setEditing({ botId: null })}
      />
      <main className="conversation">
        {editing ? (
          <BotEditor
            key={editing.botId ?? 'new'}
            api={api}
            bot={bots.find((bot) => bot.id === editing.botId) ?? null}
            onCancel={() => setEditing(null)}
            onSaved={(bot) => {
              setSelectedId(bot.id);
              setEditing(null);
              void reload();
            }}
            onDeleted={() => {
              setSelectedId(null);
              setEditing(null);
              void reload();
            }}
          />
        ) : selected && thread ? (
          <>
            <header className="conversation-header">
              <h1>{selected.name}</h1>
              <code>{selected.model}</code>
              <button type="button" className="edit-bot" onClick={() => setEditing({ botId: selected.id })}>
                {t.editBot}
              </button>
            </header>
            <Thread key={selected.id} bot={selected} bots={bots} thread={thread} />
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
          <p className="notice">{loaded ? t.noBots : t.loadingBots}</p>
        )}
      </main>
    </div>
  );
}
