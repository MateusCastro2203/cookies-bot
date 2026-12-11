// Portuguese is the reference dictionary: its shape defines the keys.
// en.ts is typed against it, so a missing key fails the typecheck.

export const pt = {
  appName: 'Cookies-Bot',
  bots: 'Bots',
  language: 'Idioma',
  status: {
    connecting: 'Conectando…',
    connected: 'Conectado',
    reconnecting: 'Reconectando…',
  },
  loadingBots: 'Carregando bots…',
  noBotSelected: 'Escolha um bot para conversar.',
  emptyThread: (name: string) => `Nenhuma mensagem ainda. Diga oi para ${name}.`,
  messagePlaceholder: (name: string) => `Mensagem para ${name}`,
  send: 'Enviar',
  stop: 'Parar',
  you: 'Você',
  working: 'Respondendo',
  cancelled: 'Cancelado',
  failed: 'Falhou',
  sendHint: 'Enter envia · Shift+Enter quebra linha',
  missingConfig: 'Abra o Cookies-Bot pelo aplicativo. Esta página sozinha não sabe onde está o núcleo.',
  errors: {
    turn_active: 'Este bot ainda está respondendo. Espere terminar ou clique em Parar.',
    unknown_bot: 'Este bot não existe mais. Recarregue a janela.',
    invalid_body: 'A mensagem está vazia ou é grande demais.',
    invalid_thread_id: 'Esta conversa tem um identificador inválido.',
    unauthorized: 'A janela perdeu o acesso ao núcleo. Feche e abra o aplicativo.',
    engine_missing: 'O Claude não está instalado nesta máquina.',
    network: 'Não foi possível falar com o núcleo. Tentando reconectar.',
    generic: 'Algo deu errado. Tente de novo.',
  },
};

export type Dict = typeof pt;
