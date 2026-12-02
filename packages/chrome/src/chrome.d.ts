// The parts of the extension APIs this extension uses (Manifest V3, promise forms).
// Kept here instead of a dependency on @types/chrome.

declare namespace chrome {
  interface Event<F extends (...args: any[]) => unknown> {
    addListener(callback: F): void;
  }

  namespace runtime {
    const id: string;
    function getURL(path: string): string;
    function sendMessage<T = unknown>(message: unknown): Promise<T>;
    const onMessage: Event<(message: unknown, sender: unknown, sendResponse: (response?: unknown) => void) => boolean | void>;
    const onInstalled: Event<() => void>;
    const onStartup: Event<() => void>;
  }

  namespace storage {
    interface StorageArea {
      get(keys: string | string[]): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    }
    const local: StorageArea;
    const session: StorageArea;
    const onChanged: Event<(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void>;
  }

  namespace alarms {
    function create(name: string, info: { periodInMinutes?: number; delayInMinutes?: number }): Promise<void>;
    const onAlarm: Event<(alarm: { name: string }) => void>;
  }

  namespace notifications {
    interface NotificationOptions {
      type: 'basic';
      iconUrl: string;
      title: string;
      message: string;
      contextMessage?: string;
      buttons?: { title: string }[];
      requireInteraction?: boolean;
      priority?: number;
      silent?: boolean;
    }
    function create(id: string, options: NotificationOptions): Promise<string>;
    function clear(id: string): Promise<boolean>;
    function getAll(): Promise<Record<string, boolean>>;
    const onClicked: Event<(id: string) => void>;
    const onButtonClicked: Event<(id: string, buttonIndex: number) => void>;
  }

  namespace action {
    function setBadgeText(details: { text: string }): Promise<void>;
    function setBadgeBackgroundColor(details: { color: string }): Promise<void>;
    function setTitle(details: { title: string }): Promise<void>;
  }

  namespace tabs {
    interface Tab {
      id?: number;
    }
    function create(properties: { url: string; active?: boolean }): Promise<Tab>;
    function remove(tabId: number): Promise<void>;
    function getCurrent(): Promise<Tab | undefined>;
  }

  namespace i18n {
    function getMessage(name: string, substitutions?: string | string[]): string;
  }
}
