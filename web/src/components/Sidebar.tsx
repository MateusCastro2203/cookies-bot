import type { BotConfig } from '../../../src/harness/harness.ts';
import type { ConnectionStatus } from '../api.ts';
import { useT, type Lang } from '../i18n/index.ts';

const LANGS: Lang[] = ['pt', 'en'];

export function Sidebar(props: {
  bots: BotConfig[];
  selectedId: string | null;
  activeBotIds: ReadonlySet<string>;
  status: ConnectionStatus;
  /** False while the bot list has not arrived yet. */
  loaded: boolean;
  onSelect: (botId: string) => void;
  onNew: () => void;
}) {
  const { t, lang, setLang } = useT();

  return (
    <aside className="sidebar">
      <div className="brand">{t.appName}</div>

      <nav aria-label={t.bots}>
        <h2>{t.bots}</h2>
        {props.bots.length === 0 ? (
          <p className="muted">{props.loaded ? t.noBots : t.loadingBots}</p>
        ) : (
          <ul>
            {props.bots.map((bot) => (
              <li key={bot.id}>
                <button
                  type="button"
                  className="bot"
                  aria-current={bot.id === props.selectedId ? 'true' : undefined}
                  onClick={() => props.onSelect(bot.id)}
                >
                  <span className="avatar" aria-hidden="true">
                    {bot.name.slice(0, 1).toUpperCase()}
                  </span>
                  <span className="bot-name">{bot.name}</span>
                  {props.activeBotIds.has(bot.id) && (
                    <span className="pulse" role="status" aria-label={t.working} title={t.working} />
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
        {props.loaded && (
          <button type="button" className="new-bot" onClick={props.onNew}>
            + {t.newBot}
          </button>
        )}
      </nav>

      <footer>
        <div className="connection" data-status={props.status} role="status">
          <span className="dot" aria-hidden="true" />
          {t.status[props.status]}
        </div>
        <div className="lang" role="group" aria-label={t.language}>
          {LANGS.map((code) => (
            <button key={code} type="button" aria-pressed={lang === code} onClick={() => setLang(code)}>
              {code.toUpperCase()}
            </button>
          ))}
        </div>
      </footer>
    </aside>
  );
}
