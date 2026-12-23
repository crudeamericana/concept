import { z } from 'zod';
import type { ShareStatus, StorageTier } from './constants.js';

export const NormRectSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().min(0).max(1),
  h: z.number().min(0).max(1),
});
export type NormRect = z.infer<typeof NormRectSchema>;

export const NormPointSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
});
export type NormPoint = z.infer<typeof NormPointSchema>;

export const GuideStepKindSchema = z.enum([
  'click',
  'type',
  'key',
  'drag',
  'scroll',
  'select',
  'open-app',
  'manual',
  'heading',
  'note',
  'checkpoint',
]);
export type GuideStepKind = z.infer<typeof GuideStepKindSchema>;

export const GuideAnnotationSchema = z.discriminatedUnion('kind', [
  z.object({
    id: z.string().min(1),
    kind: z.literal('box'),
    rect: NormRectSchema,
    label: z.string().max(120).optional(),
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal('arrow'),
    from: NormPointSchema,
    to: NormPointSchema,
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal('text'),
    at: NormPointSchema,
    text: z.string().min(1).max(200),
  }),
]);
export type GuideAnnotation = z.infer<typeof GuideAnnotationSchema>;

export const GuideRedactionReasonSchema = z.enum([
  'email',
  'phone',
  'card',
  'ssn',
  'secret',
  'ip',
  'url_token',
  'label',
  'manual',
]);
export type GuideRedactionReason = z.infer<typeof GuideRedactionReasonSchema>;

export const GuideRedactionSchema = z.object({
  id: z.string().min(1),
  rect: NormRectSchema,
  reason: GuideRedactionReasonSchema,
  source: z.enum(['auto', 'manual']),
  enabled: z.boolean(),
});
export type GuideRedaction = z.infer<typeof GuideRedactionSchema>;

export const GuideElementSchema = z.object({
  role: z.string().min(1).max(80),
  label: z.string().max(240).optional(),
  frame: NormRectSchema,
  clickPoint: NormPointSchema,
  confidence: z.number().min(0).max(1),
});
export type GuideElement = z.infer<typeof GuideElementSchema>;

export const GuideScreenshotSchema = z.object({
  localPath: z.string().min(1),
  afterLocalPath: z.string().min(1).optional(),
  remoteUrl: z.string().url().optional(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  crop: NormRectSchema,
  highlight: NormRectSchema.optional(),
  redactions: z.array(GuideRedactionSchema),
  annotations: z.array(GuideAnnotationSchema),
});
export type GuideScreenshot = z.infer<typeof GuideScreenshotSchema>;

export const GuideStepEvidenceSchema = z.object({
  timestampMs: z.number().nonnegative(),
  nearbyText: z.array(z.string().max(240)).max(40),
  frameDiff: z.number().min(0).max(1).optional(),
  isSecureField: z.boolean().optional(),
  keyLabel: z.string().max(80).optional(),
  fieldLabel: z.string().max(160).optional(),
  templateInstruction: z.string().max(500),
  aiInstruction: z.string().max(500).optional(),
});
export type GuideStepEvidence = z.infer<typeof GuideStepEvidenceSchema>;

export const GuideStepSchema = z.object({
  id: z.string().min(1),
  kind: GuideStepKindSchema,
  instruction: z.string().max(1000),
  note: z.string().max(1000).optional(),
  expectedResult: z.string().max(500).optional(),
  optional: z.boolean().optional(),
  hiddenAsLowConfidence: z.boolean().optional(),
  appName: z.string().max(120).optional(),
  windowTitle: z.string().max(240).optional(),
  url: z.string().max(2048).optional(),
  element: GuideElementSchema.optional(),
  screenshot: GuideScreenshotSchema.optional(),
  evidence: GuideStepEvidenceSchema,
});
export type GuideStep = z.infer<typeof GuideStepSchema>;

export const GuideDocumentSchema = z.object({
  version: z.literal(1),
  id: z.string().min(1),
  title: z.string().min(1).max(200),
  summary: z.string().max(500),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  source: z.enum(['guide-recording', 'manual']),
  linkedRecordingId: z.string().min(1).optional(),
  redactionReviewCompleted: z.boolean(),
  steps: z.array(GuideStepSchema),
});
export type GuideDocument = z.infer<typeof GuideDocumentSchema>;

export const InitGuideRequestSchema = z.object({
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().max(500).optional(),
  stepCount: z.number().int().min(0).max(500),
  storageTier: z.enum(['free', 'paid']).default('free'),
  linkedVideoId: z.string().trim().min(4).max(32).optional(),
});
export type InitGuideRequest = z.infer<typeof InitGuideRequestSchema>;

export const CreateGuideCommentRequestSchema = z.object({
  authorName: z.string().trim().min(1).max(80),
  body: z.string().trim().min(1).max(2000),
  stepId: z.string().trim().min(1).max(64).optional(),
});
export type CreateGuideCommentRequest = z.infer<typeof CreateGuideCommentRequestSchema>;

export const GuidePolishProposalSchema = z.object({
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().max(500),
  steps: z.array(
    z.object({
      id: z.string().min(1),
      instruction: z.string().trim().min(1).max(1000),
    })
  ),
});
export type GuidePolishProposal = z.infer<typeof GuidePolishProposalSchema>;

export interface GuidePolishResult extends GuidePolishProposal {
  source: 'llm' | 'template';
  polishedCount: number;
}

export type GuideExportFormat = 'markdown' | 'html' | 'pdf';

export interface GuideExportResult {
  format: GuideExportFormat;
  outputPath: string;
  sizeBytes: number;
  redactionsApplied: number;
}

export interface GuideShareInfo {
  shareId: string;
  storageTier: StorageTier;
  status: ShareStatus;
  shareUrl: string;
  expiresAt: number | null;
  uploadedAt: number;
}

export interface LocalGuideSummary {
  id: string;
  title: string;
  summary: string;
  createdAt: number;
  updatedAt: number;
  stepCount: number;
  redactionCount: number;
  localDir: string;
  thumbnailPath: string | null;
  linkedRecordingId: string | null;
  share: GuideShareInfo | null;
}

export type GuidePermissionState = 'granted' | 'denied' | 'not-determined' | 'unsupported';

export interface GuidePermissionStatus {
  platform: string;
  helperMode: 'native' | 'mock';
  screen: GuidePermissionState;
  accessibility: GuidePermissionState;
  inputMonitoring: GuidePermissionState;
  elevatedWarning: boolean;
  ocrAvailable: boolean;
  ready: boolean;
}

export type GuideCapturePhase = 'idle' | 'recording' | 'paused' | 'processing';

export interface GuideCaptureState {
  phase: GuideCapturePhase;
  sessionId: string | null;
  elapsedMs: number;
  stepCount: number;
  mode: 'window' | 'display';
  autoRedact: boolean;
  helperMode: 'native' | 'mock';
  lastWarning: string | null;
}

export interface GuideStartOptions {
  mode?: 'window' | 'display';
  autoRedact?: boolean;
  excludedApps?: string[];
  title?: string;
}

export interface GuideActionEvidence {
  kind: GuideStepKind;
  appName?: string;
  windowTitle?: string;
  elementRole?: string;
  elementLabel?: string;
  fieldLabel?: string;
  keyLabel?: string;
  isSecureField?: boolean;
  nearbyText?: string[];
}

export interface SensitiveMatch {
  reason: Exclude<GuideRedactionReason, 'manual'>;
  match: string;
}

export const DEFAULT_FULL_CROP: NormRect = { x: 0, y: 0, w: 1, h: 1 };
export const LOW_CONFIDENCE_THRESHOLD = 0.55;

export function clampNorm(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function clampNormRect(rect: NormRect, minSize = 0.01): NormRect {
  const x = clampNorm(rect.x);
  const y = clampNorm(rect.y);
  const w = Math.max(minSize, Math.min(1 - x, clampNorm(rect.w)));
  const h = Math.max(minSize, Math.min(1 - y, clampNorm(rect.h)));
  return { x, y, w, h };
}

export function expandNormRect(rect: NormRect, padX = 0.008, padY = 0.008): NormRect {
  const x = clampNorm(rect.x - padX);
  const y = clampNorm(rect.y - padY);
  const right = clampNorm(rect.x + rect.w + padX);
  const bottom = clampNorm(rect.y + rect.h + padY);
  return {
    x,
    y,
    w: Math.max(0.01, right - x),
    h: Math.max(0.01, bottom - y),
  };
}

function cleanLabel(value?: string): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

function formatRoleFallback(role?: string): string {
  const normalized = cleanLabel(role).toLowerCase();
  if (!normalized) return 'the highlighted area';
  if (normalized.includes('button')) return 'the highlighted button';
  if (normalized.includes('link')) return 'the highlighted link';
  if (normalized.includes('menu')) return 'the menu item';
  if (normalized.includes('tab')) return 'the tab';
  if (normalized.includes('check')) return 'the checkbox';
  if (normalized.includes('radio')) return 'the option';
  if (normalized.includes('text') || normalized.includes('input') || normalized.includes('edit')) {
    return 'the input field';
  }
  return 'the highlighted control';
}

/**
 * Deterministic, hallucination-free instruction generator.
 * Never includes raw typed values or password contents.
 */
export function buildTemplateInstruction(evidence: GuideActionEvidence): string {
  const label = cleanLabel(evidence.elementLabel);
  const field = cleanLabel(evidence.fieldLabel || evidence.elementLabel);
  const app = cleanLabel(evidence.appName);
  const key = cleanLabel(evidence.keyLabel);

  switch (evidence.kind) {
    case 'open-app':
      return app ? `Open **${app}**.` : 'Switch to the target app.';
    case 'type':
      if (evidence.isSecureField) {
        return field ? `Enter your password in **${field}**.` : 'Enter your password in the secure field.';
      }
      if (field) {
        return `Type the required value in **${field}**.`;
      }
      return 'Type into the highlighted field.';
    case 'key':
      return key ? `Press **${key}**.` : 'Press the shortcut key.';
    case 'select':
      return label ? `Select **${label}**.` : `Select ${formatRoleFallback(evidence.elementRole)}.`;
    case 'drag':
      return label ? `Drag **${label}** to the target location.` : 'Drag the item to the target location.';
    case 'scroll':
      return label ? `Scroll to **${label}**.` : 'Scroll to reveal the next section.';
    case 'heading':
      return label || 'New section';
    case 'note':
      return label || 'Add context or a helpful tip for readers.';
    case 'checkpoint':
      return label || 'Verify the expected state before continuing.';
    case 'manual':
      return label || 'Describe this step.';
    case 'click':
    default:
      if (label) {
        return `Click **${label}**.`;
      }
      return `Click ${formatRoleFallback(evidence.elementRole)}.`;
  }
}

function capitalizeFirstAlpha(text: string): string {
  return text.replace(/^([*"'(\s]*)([a-z])/, (_m, prefix: string, ch: string) => prefix + ch.toUpperCase());
}

function ensureTrailingPunctuation(text: string): string {
  if (!text) return text;
  if (/[.!?:)]$/.test(text)) return text;
  return `${text}.`;
}

function normalizeSentence(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return ensureTrailingPunctuation(capitalizeFirstAlpha(collapsed));
}

/**
 * Pure deterministic guide polisher used when local Qwen / llama-cli is unavailable
 * or returns invalid output. Never invents details and never modifies isSecureField content.
 */
export function buildTemplateGuidePolish(guide: GuideDocument): GuidePolishProposal {
  const visibleSteps = guide.steps.filter((s) => !s.hiddenAsLowConfidence && s.kind !== 'heading');
  const uniqueApps: string[] = [];
  const seenApps = new Set<string>();
  for (const step of visibleSteps) {
    const app = cleanLabel(step.appName);
    if (!app) continue;
    const key = app.toLowerCase();
    if (seenApps.has(key)) continue;
    seenApps.add(key);
    uniqueApps.push(app);
  }

  const rawTitle = cleanLabel(guide.title);
  const isGenericTitle =
    !rawTitle ||
    /^untitled(\s+guide)?$/i.test(rawTitle) ||
    /^new\s+guide$/i.test(rawTitle);

  let title: string;
  if (isGenericTitle) {
    if (uniqueApps.length === 1) {
      title = `${uniqueApps[0]} guide`;
    } else if (uniqueApps.length === 2) {
      title = `${uniqueApps[0]} and ${uniqueApps[1]} guide`;
    } else if (uniqueApps.length > 2) {
      title = `${uniqueApps[0]} workflow guide`;
    } else {
      title = 'Step-by-step guide';
    }
  } else {
    const walkthroughMatch = rawTitle.match(/^(.+?)\s+walkthrough$/i);
    if (walkthroughMatch?.[1]) {
      title = `${capitalizeFirstAlpha(walkthroughMatch[1].trim())} walkthrough`;
    } else {
      title = capitalizeFirstAlpha(rawTitle);
    }
  }
  title = title.slice(0, 200);

  const rawSummary = cleanLabel(guide.summary);
  let summary: string;
  if (rawSummary) {
    summary = normalizeSentence(rawSummary).slice(0, 500);
  } else if (visibleSteps.length === 0) {
    summary = 'Add steps to complete this guide.';
  } else {
    const stepLabel = `${visibleSteps.length}-step`;
    if (uniqueApps.length === 1) {
      summary = `A ${stepLabel} guide in ${uniqueApps[0]}.`;
    } else if (uniqueApps.length === 2) {
      summary = `A ${stepLabel} guide across ${uniqueApps[0]} and ${uniqueApps[1]}.`;
    } else if (uniqueApps.length > 2) {
      summary = `A ${stepLabel} guide across ${uniqueApps[0]}, ${uniqueApps[1]}, and ${uniqueApps.length - 2} more.`;
    } else {
      summary = `A ${stepLabel} guide.`;
    }
    summary = summary.slice(0, 500);
  }

  const steps = visibleSteps.map((step) => {
    // Never modify instructions for secure/password fields
    if (step.evidence.isSecureField) {
      const preserved = step.instruction.trim() || step.evidence.templateInstruction.trim() || 'Enter your password in the secure field.';
      return {
        id: step.id,
        instruction: preserved.slice(0, 1000),
      };
    }

    const base = step.instruction.trim() || step.evidence.templateInstruction.trim() || 'Describe this step.';
    const normalized = normalizeSentence(base) || 'Describe this step.';
    return {
      id: step.id,
      instruction: normalized.slice(0, 1000),
    };
  });

  return { title, summary, steps };
}

export function passesLuhnCheck(rawDigits: string): boolean {
  const digits = rawDigits.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = Number(digits[i]);
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_RE = /(?<!\d)(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}(?!\d)/g;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const CARD_RE = /\b(?:\d[ -]*?){13,19}\b/g;
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;
const URL_TOKEN_RE = /[?&](?:token|access_token|api_key|apikey|key|sig|signature|secret|code|auth)=[^&\s]+/gi;
const SECRET_KEY_RE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})\b/g;
const SENSITIVE_LABEL_RE =
  /\b(?:password|passcode|api\s*key|secret\s*key|access\s*token|private\s*key|ssn|social\s*security|credit\s*card|card\s*number|cvv|routing\s*number|account\s*number|bank\s*balance)\b/i;

/**
 * Detects likely PII / secret strings inside OCR text for automatic redaction.
 * Uses Luhn validation for payment cards to avoid noisy false positives.
 */
export function detectSensitiveText(text: string): SensitiveMatch[] {
  if (!text || !text.trim()) return [];
  const matches: SensitiveMatch[] = [];
  const seen = new Set<string>();

  const pushUnique = (reason: SensitiveMatch['reason'], match: string) => {
    const key = `${reason}:${match}`;
    if (seen.has(key)) return;
    seen.add(key);
    matches.push({ reason, match });
  };

  for (const m of text.matchAll(SECRET_KEY_RE)) pushUnique('secret', m[0]);
  for (const m of text.matchAll(URL_TOKEN_RE)) pushUnique('url_token', m[0]);
  for (const m of text.matchAll(EMAIL_RE)) pushUnique('email', m[0]);
  for (const m of text.matchAll(SSN_RE)) pushUnique('ssn', m[0]);
  for (const m of text.matchAll(CARD_RE)) {
    if (passesLuhnCheck(m[0])) pushUnique('card', m[0].trim());
  }
  for (const m of text.matchAll(PHONE_RE)) pushUnique('phone', m[0]);
  for (const m of text.matchAll(IPV4_RE)) pushUnique('ip', m[0]);

  return matches;
}

export function isSensitiveLabel(text: string): boolean {
  if (!text) return false;
  return SENSITIVE_LABEL_RE.test(text);
}

export type StepMergeDecision =
  | { decision: 'keep'; hiddenAsLowConfidence: boolean }
  | { decision: 'merge-with-prev' }
  | { decision: 'suppress' };

/**
 * Filters noise from raw captured actions:
 * - Merges rapid consecutive typing in the same field into one step.
 * - Suppresses double-clicks or repeated clicks with no visual screen change.
 * - Routes low-confidence clicks into the collapsed "Possible extra steps" drawer.
 */
export function shouldMergeOrSuppressStep(
  prev: GuideStep | undefined,
  candidate: GuideStep
): StepMergeDecision {
  if (candidate.kind === 'manual' || candidate.kind === 'heading' || candidate.kind === 'note' || candidate.kind === 'checkpoint') {
    return { decision: 'keep', hiddenAsLowConfidence: false };
  }

  if (prev) {
    const dt = candidate.evidence.timestampMs - prev.evidence.timestampMs;

    // Merge consecutive typing into the same field within 8 seconds
    if (
      prev.kind === 'type' &&
      candidate.kind === 'type' &&
      dt >= 0 &&
      dt < 8000 &&
      cleanLabel(prev.evidence.fieldLabel || prev.element?.label) ===
        cleanLabel(candidate.evidence.fieldLabel || candidate.element?.label) &&
      prev.appName === candidate.appName
    ) {
      return { decision: 'merge-with-prev' };
    }

    // Suppress double-clicks or repeated identical clicks with near-zero frame diff
    if (
      prev.kind === 'click' &&
      candidate.kind === 'click' &&
      dt >= 0 &&
      dt < 750 &&
      prev.appName === candidate.appName &&
      cleanLabel(prev.element?.label) === cleanLabel(candidate.element?.label)
    ) {
      const diff = candidate.evidence.frameDiff ?? 0;
      if (diff < 0.04) {
        return { decision: 'suppress' };
      }
    }

    // Suppress noisy scroll-only steps with almost no visual change
    if (candidate.kind === 'scroll' && (candidate.evidence.frameDiff ?? 0) < 0.05) {
      return { decision: 'suppress' };
    }
  }

  const confidence = candidate.element?.confidence ?? 1;
  const hiddenAsLowConfidence =
    candidate.kind !== 'open-app' && confidence < LOW_CONFIDENCE_THRESHOLD;

  return { decision: 'keep', hiddenAsLowConfidence };
}

export function countEnabledRedactions(guide: GuideDocument): number {
  let count = 0;
  for (const step of guide.steps) {
    if (!step.screenshot) continue;
    for (const r of step.screenshot.redactions) {
      if (r.enabled) count += 1;
    }
  }
  return count;
}

export function countVisibleSteps(guide: GuideDocument): number {
  return guide.steps.filter((s) => !s.hiddenAsLowConfidence && s.kind !== 'heading').length;
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeSafeUrl(rawUrl?: string): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Renders safe inline bold (**text**) from template/user instructions without raw HTML injection.
 */
export function renderInlineMarkdownHtml(text: string): string {
  const escaped = escapeHtml(text);
  return escaped.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
}

export function renderGuideMarkdown(
  guide: GuideDocument,
  options?: { imagePathMap?: Record<string, string>; includeNotes?: boolean }
): string {
  const lines: string[] = [];
  lines.push(`# ${guide.title.trim() || 'Untitled Guide'}`);
  lines.push('');
  if (guide.summary.trim()) {
    lines.push(guide.summary.trim());
    lines.push('');
  }

  let stepNum = 0;
  for (const step of guide.steps) {
    if (step.hiddenAsLowConfidence) continue;

    if (step.kind === 'heading') {
      lines.push(`## ${step.instruction.trim()}`);
      lines.push('');
      continue;
    }

    stepNum += 1;
    const prefix = step.optional ? `${stepNum}. *(Optional)*` : `${stepNum}.`;
    lines.push(`${prefix} ${step.instruction.trim()}`);

    if (step.appName || step.windowTitle) {
      const meta = [step.appName, step.windowTitle].filter(Boolean).join(' · ');
      lines.push(`   _${meta}_`);
    }

    const safeUrl = sanitizeSafeUrl(step.url);
    if (safeUrl) {
      lines.push(`   <${safeUrl}>`);
    }

    if (step.screenshot) {
      const mappedPath = options?.imagePathMap?.[step.id] ?? step.screenshot.localPath;
      lines.push('');
      lines.push(`   ![Step ${stepNum}](${mappedPath})`);
    }

    if (options?.includeNotes !== false && step.note?.trim()) {
      lines.push('');
      lines.push(`   > ${step.note.trim()}`);
    }

    if (step.expectedResult?.trim()) {
      lines.push('');
      lines.push(`   **Expected result:** ${step.expectedResult.trim()}`);
    }

    lines.push('');
  }

  return lines.join('\n').trimEnd() + '\n';
}

export function renderGuideHtml(
  guide: GuideDocument,
  imageSrcMap: Record<string, string> = {}
): string {
  const title = escapeHtml(guide.title.trim() || 'Untitled Guide');
  const summary = guide.summary.trim() ? `<p class="summary">${escapeHtml(guide.summary.trim())}</p>` : '';

  const bodyParts: string[] = [];
  let stepNum = 0;

  for (const step of guide.steps) {
    if (step.hiddenAsLowConfidence) continue;

    if (step.kind === 'heading') {
      bodyParts.push(`<h2 class="section-heading">${escapeHtml(step.instruction.trim())}</h2>`);
      continue;
    }

    stepNum += 1;
    const optionalBadge = step.optional ? `<span class="badge-optional">Optional</span>` : '';
    const checkpointClass = step.kind === 'checkpoint' ? ' step-checkpoint' : '';
    const metaParts = [step.appName, step.windowTitle].filter(Boolean).map((v) => escapeHtml(String(v)));
    const safeUrl = sanitizeSafeUrl(step.url);
    const metaHtml =
      metaParts.length > 0 || safeUrl
        ? `<div class="step-meta">${metaParts.join(' · ')}${safeUrl ? `${metaParts.length > 0 ? ' · ' : ''}<a href="${escapeHtml(safeUrl)}" rel="noopener noreferrer">${escapeHtml(safeUrl)}</a>` : ''}</div>`
        : '';

    const imgSrc = imageSrcMap[step.id];
    const imgHtml = imgSrc
      ? `<figure class="step-figure"><img src="${escapeHtml(imgSrc)}" alt="Step ${stepNum}" loading="lazy" /></figure>`
      : '';

    const noteHtml = step.note?.trim()
      ? `<div class="step-note">${escapeHtml(step.note.trim())}</div>`
      : '';

    const expectedHtml = step.expectedResult?.trim()
      ? `<div class="step-expected"><strong>Expected result:</strong> ${escapeHtml(step.expectedResult.trim())}</div>`
      : '';

    bodyParts.push(`
      <section class="step-card${checkpointClass}" id="step-${stepNum}">
        <div class="step-header">
          <span class="step-num">${stepNum}</span>
          <div class="step-title-wrap">
            <div class="step-instruction">${renderInlineMarkdownHtml(step.instruction.trim())} ${optionalBadge}</div>
            ${metaHtml}
          </div>
        </div>
        ${imgHtml}
        ${noteHtml}
        ${expectedHtml}
      </section>
    `);
  }

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #F7F6F2;
      --surface: #FFFFFF;
      --ink: #1C1C1E;
      --muted: #6E6E73;
      --border: #E2DFD7;
      --accent: #9E6800;
      --accent-soft: #FBF3DF;
      --accent-border: #E7CFA0;
      --success: #1D6437;
      --success-soft: #EEF6F0;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #1B1B1D;
        --surface: #252527;
        --ink: #F4F3EF;
        --muted: #98989F;
        --border: #3B3B3F;
        --accent: #F0BA49;
        --accent-soft: #382E18;
        --accent-border: #614C1E;
        --success: #71C78C;
        --success-soft: #1B2E22;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 40px 20px 64px;
      background: var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
      line-height: 1.5;
    }
    main {
      max-width: 820px;
      margin: 0 auto;
    }
    header {
      margin-bottom: 28px;
      padding-bottom: 18px;
      border-bottom: 1px solid var(--border);
    }
    h1 {
      margin: 0 0 8px;
      font-size: 28px;
      letter-spacing: -0.02em;
    }
    .summary {
      margin: 0;
      color: var(--muted);
      font-size: 15px;
    }
    .section-heading {
      margin: 28px 0 12px;
      font-size: 19px;
      letter-spacing: -0.01em;
    }
    .step-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px 20px;
      margin-bottom: 16px;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .step-checkpoint {
      border-left: 3px solid var(--success);
    }
    .step-header {
      display: flex;
      gap: 12px;
      align-items: flex-start;
    }
    .step-num {
      flex: 0 0 28px;
      height: 28px;
      border-radius: 999px;
      background: var(--accent-soft);
      border: 1px solid var(--accent-border);
      color: var(--accent);
      font-weight: 700;
      font-size: 13px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .step-title-wrap { flex: 1; min-width: 0; }
    .step-instruction { font-size: 16px; font-weight: 500; }
    .step-meta { font-size: 12px; color: var(--muted); margin-top: 2px; word-break: break-word; }
    .step-meta a { color: var(--accent); }
    .badge-optional {
      display: inline-block;
      margin-left: 6px;
      padding: 1px 7px;
      font-size: 11px;
      border-radius: 999px;
      background: var(--accent-soft);
      color: var(--accent);
      border: 1px solid var(--accent-border);
      vertical-align: middle;
    }
    .step-figure {
      margin: 14px 0 0;
    }
    .step-figure img {
      display: block;
      width: 100%;
      height: auto;
      border-radius: 8px;
      border: 1px solid var(--border);
    }
    .step-note {
      margin-top: 12px;
      padding: 10px 12px;
      border-radius: 8px;
      background: var(--accent-soft);
      border: 1px solid var(--accent-border);
      font-size: 14px;
    }
    .step-expected {
      margin-top: 10px;
      padding: 8px 12px;
      border-radius: 8px;
      background: var(--success-soft);
      color: var(--success);
      font-size: 13px;
    }
    footer {
      margin-top: 32px;
      text-align: center;
      color: var(--muted);
      font-size: 12px;
    }
    @media print {
      body { background: #FFFFFF; color: #1C1C1E; padding: 0; }
      .step-card { box-shadow: none; }
    }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>${title}</h1>
      ${summary}
    </header>
    ${bodyParts.join('\n')}
    <footer>Created locally with Yarn Guide Mode</footer>
  </main>
</body>
</html>
`;
}

export function createGuideDocument(input: {
  id: string;
  title?: string;
  summary?: string;
  source?: 'guide-recording' | 'manual';
  steps?: GuideStep[];
  nowMs?: number;
}): GuideDocument {
  const now = input.nowMs ?? Date.now();
  return {
    version: 1,
    id: input.id,
    title: input.title?.trim() || 'Untitled Guide',
    summary: input.summary?.trim() || '',
    createdAt: now,
    updatedAt: now,
    source: input.source ?? 'manual',
    redactionReviewCompleted: false,
    steps: input.steps ?? [],
  };
}
