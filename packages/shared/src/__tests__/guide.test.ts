import { describe, expect, it } from 'vitest';
import {
  GuideDocumentSchema,
  buildTemplateInstruction,
  clampNormRect,
  countEnabledRedactions,
  countVisibleSteps,
  createGuideDocument,
  detectSensitiveText,
  isSensitiveLabel,
  passesLuhnCheck,
  renderGuideHtml,
  renderGuideMarkdown,
  sanitizeSafeUrl,
  shouldMergeOrSuppressStep,
  type GuideStep,
} from '../guide.js';

function makeStep(overrides: Partial<GuideStep> = {}): GuideStep {
  return {
    id: overrides.id ?? 'step_1',
    kind: overrides.kind ?? 'click',
    instruction: overrides.instruction ?? 'Click **Save**.',
    appName: overrides.appName ?? 'Browser',
    element: overrides.element ?? {
      role: 'button',
      label: 'Save',
      frame: { x: 0.4, y: 0.4, w: 0.1, h: 0.05 },
      clickPoint: { x: 0.45, y: 0.425 },
      confidence: 0.9,
    },
    evidence: overrides.evidence ?? {
      timestampMs: 1000,
      nearbyText: ['Save'],
      frameDiff: 0.25,
      templateInstruction: 'Click **Save**.',
    },
    ...overrides,
  };
}

describe('guide shared utilities', () => {
  it('generates deterministic template instructions without leaking passwords', () => {
    expect(buildTemplateInstruction({ kind: 'click', elementLabel: 'Settings' })).toBe(
      'Click **Settings**.'
    );
    expect(
      buildTemplateInstruction({ kind: 'type', fieldLabel: 'Email', isSecureField: false })
    ).toBe('Type the required value in **Email**.');
    expect(
      buildTemplateInstruction({ kind: 'type', fieldLabel: 'Password', isSecureField: true })
    ).toBe('Enter your password in **Password**.');
    expect(buildTemplateInstruction({ kind: 'key', keyLabel: 'Enter' })).toBe('Press **Enter**.');
    expect(buildTemplateInstruction({ kind: 'open-app', appName: 'Finder' })).toBe(
      'Open **Finder**.'
    );
    expect(buildTemplateInstruction({ kind: 'click', elementRole: 'AXButton' })).toBe(
      'Click the highlighted button.'
    );
  });

  it('clamps normalized rects strictly inside [0..1]', () => {
    expect(clampNormRect({ x: -0.2, y: 0.95, w: 0.5, h: 0.4 })).toEqual({
      x: 0,
      y: 0.95,
      w: 0.5,
      h: 0.050000000000000044,
    });
    expect(clampNormRect({ x: 1.5, y: -1, w: 0, h: 0 }, 0.02)).toEqual({
      x: 1,
      y: 0,
      w: 0.02,
      h: 0.02,
    });
  });

  it('detects sensitive text with Luhn check on card numbers', () => {
    expect(passesLuhnCheck('4532 0151 1283 0366')).toBe(true);
    expect(passesLuhnCheck('4532 0151 1283 0367')).toBe(false);

    const sample =
      'Email: alice@example.com Phone: (415) 555-0199 SSN: 123-45-6789 Card: 4532 0151 1283 0366 BadCard: 4532 0151 1283 0367 Key: sk-proj1234567890abcdef URL: https://x.test/?token=abc123 IP: 192.168.1.22';
    const matches = detectSensitiveText(sample);
    const reasons = new Set(matches.map((m) => m.reason));

    expect(reasons.has('email')).toBe(true);
    expect(reasons.has('phone')).toBe(true);
    expect(reasons.has('ssn')).toBe(true);
    expect(reasons.has('card')).toBe(true);
    expect(matches.filter((m) => m.reason === 'card')).toHaveLength(1);
    expect(reasons.has('secret')).toBe(true);
    expect(reasons.has('url_token')).toBe(true);
    expect(reasons.has('ip')).toBe(true);

    expect(isSensitiveLabel('API Key')).toBe(true);
    expect(isSensitiveLabel('Bank Balance')).toBe(true);
    expect(isSensitiveLabel('Project Name')).toBe(false);
  });

  it('merges consecutive typing, suppresses double clicks, and hides low confidence steps', () => {
    const type1 = makeStep({
      id: 't1',
      kind: 'type',
      element: { role: 'textbox', label: 'Email', frame: { x: 0, y: 0, w: 0.2, h: 0.05 }, clickPoint: { x: 0.1, y: 0.02 }, confidence: 0.9 },
      evidence: { timestampMs: 1000, fieldLabel: 'Email', nearbyText: [], templateInstruction: 'Type in Email' },
    });
    const type2 = makeStep({
      id: 't2',
      kind: 'type',
      element: { role: 'textbox', label: 'Email', frame: { x: 0, y: 0, w: 0.2, h: 0.05 }, clickPoint: { x: 0.1, y: 0.02 }, confidence: 0.9 },
      evidence: { timestampMs: 2500, fieldLabel: 'Email', nearbyText: [], templateInstruction: 'Type in Email' },
    });
    expect(shouldMergeOrSuppressStep(type1, type2)).toEqual({ decision: 'merge-with-prev' });

    const click1 = makeStep({ id: 'c1', evidence: { timestampMs: 1000, nearbyText: [], frameDiff: 0.2, templateInstruction: 'Click Save' } });
    const click2 = makeStep({ id: 'c2', evidence: { timestampMs: 1300, nearbyText: [], frameDiff: 0.01, templateInstruction: 'Click Save' } });
    expect(shouldMergeOrSuppressStep(click1, click2)).toEqual({ decision: 'suppress' });

    const lowConf = makeStep({
      id: 'lc',
      element: { role: 'group', label: '', frame: { x: 0, y: 0, w: 0.1, h: 0.1 }, clickPoint: { x: 0.05, y: 0.05 }, confidence: 0.3 },
    });
    expect(shouldMergeOrSuppressStep(undefined, lowConf)).toEqual({
      decision: 'keep',
      hiddenAsLowConfidence: true,
    });
  });

  it('validates GuideDocument schema and renders XSS-safe HTML and Markdown', () => {
    const doc = createGuideDocument({
      id: 'g_test123',
      title: 'Deploy <script>alert(1)</script> Guide',
      summary: 'Simple walkthrough & check',
      source: 'guide-recording',
      nowMs: 1700000000000,
      steps: [
        makeStep({ id: 'h1', kind: 'heading', instruction: 'Setup' }),
        makeStep({
          id: 's1',
          instruction: 'Click **Deploy** <img src=x onerror=alert(1)>.',
          url: 'javascript:alert(1)',
          note: 'Watch out for "quotes".',
          expectedResult: 'Status turns green.',
          screenshot: {
            localPath: 'steps/0001-before.webp',
            width: 1280,
            height: 720,
            crop: { x: 0, y: 0, w: 1, h: 1 },
            redactions: [
              { id: 'r1', rect: { x: 0.1, y: 0.1, w: 0.2, h: 0.05 }, reason: 'email', source: 'auto', enabled: true },
              { id: 'r2', rect: { x: 0.5, y: 0.5, w: 0.1, h: 0.05 }, reason: 'ip', source: 'auto', enabled: false },
            ],
            annotations: [],
          },
        }),
        makeStep({ id: 's_hidden', hiddenAsLowConfidence: true, instruction: 'Should stay hidden' }),
      ],
    });

    expect(() => GuideDocumentSchema.parse(doc)).not.toThrow();
    expect(countEnabledRedactions(doc)).toBe(1);
    expect(countVisibleSteps(doc)).toBe(1);
    expect(sanitizeSafeUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeSafeUrl('https://example.com/app')).toBe('https://example.com/app');

    const md = renderGuideMarkdown(doc);
    expect(md).toContain('## Setup');
    expect(md).toContain('1. Click **Deploy**');
    expect(md).toContain('![Step 1](steps/0001-before.webp)');
    expect(md).not.toContain('javascript:alert(1)');
    expect(md).not.toContain('Should stay hidden');

    const html = renderGuideHtml(doc, { s1: 'data:image/png;base64,AAAA' });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('<strong>Deploy</strong>');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('javascript:alert(1)');
    expect(html).not.toContain('Should stay hidden');
  });
});
