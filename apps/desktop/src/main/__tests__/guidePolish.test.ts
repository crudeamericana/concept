import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildTemplateGuidePolish,
  createGuideDocument,
  type GuideDocument,
} from '@yarn/shared';
import { polishGuideLocal } from '../aiRunner.js';

function makeSampleGuide(): GuideDocument {
  const doc = createGuideDocument({
    id: 'guide_polish_test_1',
    title: 'Untitled Guide',
    summary: '',
    source: 'guide-recording',
    nowMs: 1_700_000_000_000,
    steps: [
      {
        id: 'step_h1',
        kind: 'heading',
        instruction: 'Getting started',
        evidence: {
          timestampMs: 0,
          nearbyText: ['heading-secret-nearby'],
          templateInstruction: 'Getting started',
        },
      },
      {
        id: 'step_1',
        kind: 'click',
        instruction: '  click   the   settings button  ',
        appName: 'Chrome',
        windowTitle: 'Account - alice@example.com',
        url: 'https://app.example.com/settings?token=super_secret_url_token_123',
        note: 'Internal note with 123-45-6789',
        evidence: {
          timestampMs: 1000,
          nearbyText: ['alice@example.com', 'sk-live-secretkey1234567890abcdef', '123-45-6789'],
          templateInstruction: 'Click **Settings**.',
        },
      },
      {
        id: 'step_2',
        kind: 'type',
        instruction: 'Enter password my-top-secret-password-99',
        appName: 'Chrome',
        evidence: {
          timestampMs: 2500,
          nearbyText: ['my-top-secret-password-99', '4111 1111 1111 1111'],
          isSecureField: true,
          fieldLabel: 'API Password',
          templateInstruction: 'Enter your password in **my-top-secret-password-99**.',
        },
      },
      {
        id: 'step_3',
        kind: 'click',
        instruction: 'save changes',
        appName: 'Slack',
        evidence: {
          timestampMs: 4000,
          nearbyText: ['private-channel-text'],
          templateInstruction: 'Click **Save changes**.',
        },
      },
      {
        id: 'step_hidden',
        kind: 'click',
        instruction: 'low confidence click',
        hiddenAsLowConfidence: true,
        appName: 'Finder',
        evidence: {
          timestampMs: 5000,
          nearbyText: ['hidden-step-nearby-text'],
          templateInstruction: 'Click the highlighted area.',
        },
      },
    ],
  });
  return doc;
}

describe('buildTemplateGuidePolish', () => {
  it('cleans default title, summarizes visible step count + unique apps, normalizes steps, and leaves isSecureField untouched', () => {
    const guide = makeSampleGuide();
    const proposal = buildTemplateGuidePolish(guide);

    expect(proposal.title).toBe('Chrome and Slack guide');
    expect(proposal.summary).toBe('A 3-step guide across Chrome and Slack.');
    expect(proposal.steps.map((s) => s.id)).toEqual(['step_1', 'step_2', 'step_3']);
    expect(proposal.steps[0]?.instruction).toBe('Click the settings button.');
    // isSecureField step must be preserved verbatim
    expect(proposal.steps[1]?.instruction).toBe('Enter password my-top-secret-password-99');
    expect(proposal.steps[2]?.instruction).toBe('Save changes.');
  });

  it('preserves and normalizes non-generic title and summary', () => {
    const guide = createGuideDocument({
      id: 'guide_custom_title',
      title: '  quarterly   billing walkthrough  ',
      summary: '  review invoices and export csv  ',
      steps: [
        {
          id: 's1',
          kind: 'click',
          instruction: 'open billing',
          appName: 'Stripe',
          evidence: {
            timestampMs: 0,
            nearbyText: [],
            templateInstruction: 'Click **Billing**.',
          },
        },
      ],
    });
    const proposal = buildTemplateGuidePolish(guide);
    expect(proposal.title).toBe('Quarterly billing walkthrough');
    expect(proposal.summary).toBe('Review invoices and export csv.');
    expect(proposal.steps).toEqual([{ id: 's1', instruction: 'Open billing.' }]);
  });
});

describe('polishGuideLocal', () => {
  let tmpDir: string;
  let fakeModelPath: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'yarn-guide-polish-'));
    fakeModelPath = path.join(tmpDir, 'qwen2.5-0.5b-instruct-q4_k_m.gguf');
    await writeFile(fakeModelPath, 'stub-model-bytes', 'utf8');
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('falls back cleanly to deterministic template when llamaModelPath is null', async () => {
    const guide = makeSampleGuide();
    let runnerCalled = false;
    const res = await polishGuideLocal({
      guide,
      llamaModelPath: null,
      runLlamaImpl: async () => {
        runnerCalled = true;
        return '{}';
      },
    });

    expect(runnerCalled).toBe(false);
    expect(res.source).toBe('template');
    expect(res.title).toBe('Chrome and Slack guide');
    expect(res.steps.map((s) => s.id)).toEqual(['step_1', 'step_2', 'step_3']);
    expect(res.polishedCount).toBeGreaterThanOrEqual(4);
  });

  it('parses a valid mocked Qwen JSON response (including fenced output) and returns source: llm', async () => {
    const guide = makeSampleGuide();
    const res = await polishGuideLocal({
      guide,
      llamaModelPath: fakeModelPath,
      runLlamaImpl: async () =>
        [
          'Here is your polished JSON:',
          '```json',
          JSON.stringify({
            title: 'Update Chrome and Slack settings',
            summary: 'Walk through updating settings in Chrome and saving in Slack.',
            steps: [
              { id: 'step_1', instruction: 'Open Settings in Chrome.' },
              { id: 'step_2', instruction: 'LLM tried to overwrite password step.' },
              { id: 'step_3', instruction: 'Save your changes in Slack.' },
            ],
          }),
          '```',
        ].join('\n'),
    });

    expect(res.source).toBe('llm');
    expect(res.title).toBe('Update Chrome and Slack settings');
    expect(res.summary).toBe('Walk through updating settings in Chrome and saving in Slack.');
    expect(res.steps[0]?.instruction).toBe('Open Settings in Chrome.');
    // Secure field instruction is still preserved verbatim even when LLM returns something else
    expect(res.steps[1]?.instruction).toBe('Enter password my-top-secret-password-99');
    expect(res.steps[2]?.instruction).toBe('Save your changes in Slack.');
  });

  it('falls back to template on malformed JSON output', async () => {
    const guide = makeSampleGuide();
    const res = await polishGuideLocal({
      guide,
      llamaModelPath: fakeModelPath,
      runLlamaImpl: async () => 'Sorry, I cannot comply with that request.',
    });

    expect(res.source).toBe('template');
    expect(res.title).toBe('Chrome and Slack guide');
  });

  it('falls back to template when LLM returns unknown step IDs', async () => {
    const guide = makeSampleGuide();
    const res = await polishGuideLocal({
      guide,
      llamaModelPath: fakeModelPath,
      runLlamaImpl: async () =>
        JSON.stringify({
          title: 'Good title',
          summary: 'Good summary.',
          steps: [
            { id: 'step_1', instruction: 'Click Settings.' },
            { id: 'step_2', instruction: 'Enter password.' },
            { id: 'step_hallucinated', instruction: 'Invented step.' },
          ],
        }),
    });

    expect(res.source).toBe('template');
  });

  it('falls back to template when LLM drops a visible step', async () => {
    const guide = makeSampleGuide();
    const res = await polishGuideLocal({
      guide,
      llamaModelPath: fakeModelPath,
      runLlamaImpl: async () =>
        JSON.stringify({
          title: 'Good title',
          summary: 'Good summary.',
          steps: [
            { id: 'step_1', instruction: 'Click Settings.' },
            { id: 'step_2', instruction: 'Enter password.' },
          ],
        }),
    });

    expect(res.source).toBe('template');
  });

  it('falls back to template when LLM output contains HTML or script injection', async () => {
    const guide = makeSampleGuide();
    const resScript = await polishGuideLocal({
      guide,
      llamaModelPath: fakeModelPath,
      runLlamaImpl: async () =>
        JSON.stringify({
          title: 'Safe title',
          summary: 'Safe summary.',
          steps: [
            { id: 'step_1', instruction: 'Click <script>alert(1)</script> Settings.' },
            { id: 'step_2', instruction: 'Enter password.' },
            { id: 'step_3', instruction: 'Save changes.' },
          ],
        }),
    });
    expect(resScript.source).toBe('template');

    const resJsUrl = await polishGuideLocal({
      guide,
      llamaModelPath: fakeModelPath,
      runLlamaImpl: async () =>
        JSON.stringify({
          title: 'javascript:alert(1)',
          summary: 'Safe summary.',
          steps: [
            { id: 'step_1', instruction: 'Click Settings.' },
            { id: 'step_2', instruction: 'Enter password.' },
            { id: 'step_3', instruction: 'Save changes.' },
          ],
        }),
    });
    expect(resJsUrl.source).toBe('template');
  });

  it('falls back to template when llama runner throws or times out', async () => {
    const guide = makeSampleGuide();
    const res = await polishGuideLocal({
      guide,
      llamaModelPath: fakeModelPath,
      runLlamaImpl: async () => {
        throw new Error('llama-cli timed out');
      },
    });

    expect(res.source).toBe('template');
    expect(res.title).toBe('Chrome and Slack guide');
  });

  it('never includes nearbyText, PII, URL tokens, notes, or isSecureField content in the LLM prompt', async () => {
    const guide = makeSampleGuide();
    let capturedPrompt = '';

    await polishGuideLocal({
      guide,
      llamaModelPath: fakeModelPath,
      runLlamaImpl: async (_bin, args) => {
        const promptFlagIdx = args.indexOf('-p');
        capturedPrompt = promptFlagIdx >= 0 ? (args[promptFlagIdx + 1] ?? '') : '';
        return JSON.stringify({
          title: 'Settings guide',
          summary: 'Update settings in Chrome and Slack.',
          steps: [
            { id: 'step_1', instruction: 'Open Settings.' },
            { id: 'step_2', instruction: 'Enter password.' },
            { id: 'step_3', instruction: 'Save changes.' },
          ],
        });
      },
    });

    // Safe structured metadata IS present
    expect(capturedPrompt).toContain('step_1');
    expect(capturedPrompt).toContain('Chrome');
    expect(capturedPrompt).toContain('Click **Settings**.');
    expect(capturedPrompt).toContain('step_3');
    expect(capturedPrompt).toContain('Slack');

    // Sensitive data, nearbyText, URL tokens, notes, and hidden/heading steps are NEVER present
    const forbidden = [
      'alice@example.com',
      'sk-live-secretkey1234567890abcdef',
      '123-45-6789',
      'super_secret_url_token_123',
      'my-top-secret-password-99',
      '4111 1111 1111 1111',
      'private-channel-text',
      'hidden-step-nearby-text',
      'heading-secret-nearby',
      'step_hidden',
      'step_h1',
    ];
    for (const secret of forbidden) {
      expect(capturedPrompt).not.toContain(secret);
    }
  });
});
