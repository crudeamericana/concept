import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { App, getBillingReturnStatus } from '../App.js';

const originalWindow = globalThis.window;

function mockWindowLocation(pathname: string, search: string) {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { pathname, search },
      localStorage: {
        getItem: () => null,
        setItem: () => undefined,
      },
    },
  });
}

afterEach(() => {
  if (originalWindow === undefined) {
    Reflect.deleteProperty(globalThis, 'window');
  } else {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: originalWindow,
    });
  }
});

describe('Billing return URL banner', () => {
  it('parses only success and canceled billing query values', () => {
    expect(getBillingReturnStatus('?billing=success')).toBe('success');
    expect(getBillingReturnStatus('?billing=canceled')).toBe('canceled');
    expect(getBillingReturnStatus('?billing=pending')).toBeNull();
    expect(getBillingReturnStatus('')).toBeNull();
  });

  it('renders confirmation banner on /?billing=success', () => {
    mockWindowLocation('/', '?billing=success');
    const html = renderToStaticMarkup(createElement(App));
    expect(html).toContain('Checkout complete');
    expect(html).not.toContain('Subscription active');
    expect(html).toContain('Refresh');
    expect(html).toContain('Shared recordings, kept simple.');
  });

  it('renders cancellation banner on /?billing=canceled', () => {
    mockWindowLocation('/', '?billing=canceled');
    const html = renderToStaticMarkup(createElement(App));
    expect(html).toContain('Checkout canceled');
    expect(html).toContain('color:var(--ink)');
    expect(html).toContain('No charge was made');
    expect(html).toContain('Shared recordings, kept simple.');
  });

  it('renders default landing card with no billing banner when query param is absent', () => {
    mockWindowLocation('/', '');
    const html = renderToStaticMarkup(createElement(App));
    expect(html).toContain('Shared recordings, kept simple.');
    expect(html).not.toContain('Checkout complete');
    expect(html).not.toContain('Subscription active');
    expect(html).not.toContain('Checkout canceled');
  });
});
