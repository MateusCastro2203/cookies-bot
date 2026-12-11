import type { Dict } from './pt.ts';

export const en: Dict = {
  appName: 'Cookies-Bot',
  bots: 'Bots',
  language: 'Language',
  status: {
    connecting: 'Connecting…',
    connected: 'Connected',
    reconnecting: 'Reconnecting…',
  },
  loadingBots: 'Loading bots…',
  noBotSelected: 'Pick a bot to start talking.',
  emptyThread: (name: string) => `No messages yet. Say hi to ${name}.`,
  messagePlaceholder: (name: string) => `Message ${name}`,
  send: 'Send',
  stop: 'Stop',
  you: 'You',
  working: 'Replying',
  cancelled: 'Cancelled',
  failed: 'Failed',
  sendHint: 'Enter sends · Shift+Enter adds a line',
  missingConfig: 'Open Cookies-Bot through the app. This page alone does not know where the core is.',
  errors: {
    turn_active: 'This bot is still replying. Wait for it to finish or click Stop.',
    unknown_bot: 'This bot no longer exists. Reload the window.',
    invalid_body: 'The message is empty or too long.',
    invalid_thread_id: 'This conversation has an invalid identifier.',
    unauthorized: 'The window lost access to the core. Close and reopen the app.',
    engine_missing: 'Claude is not installed on this machine.',
    network: 'Could not reach the core. Trying to reconnect.',
    generic: 'Something went wrong. Try again.',
  },
};
