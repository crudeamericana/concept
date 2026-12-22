import type { DesktopApi } from '@yarn/shared';

declare global {
  interface Window {
    yarn?: DesktopApi;
  }
}

export {};
