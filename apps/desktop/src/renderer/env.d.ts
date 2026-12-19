import type { DesktopApi } from '@freeloom/shared';

declare global {
  interface Window {
    freeloom?: DesktopApi;
  }
}

export {};
