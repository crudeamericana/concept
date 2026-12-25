import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  countEnabledRedactions,
  type GuideDocument,
  type GuideExportFormat,
  type GuideStep,
  type GuideStepKind,
  type NormRect,
} from '@yarn/shared';
import { GuideStepCanvas } from './GuideStepCanvas.js';

interface GuideEditorViewProps {
  initialGuide: GuideDocument;
  guideDir: string;
  onBack: () => void;
  onSaved?: (doc: GuideDocument) => void;
}

function makeClientStepId(): string {
  return `step_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function GuideEditorView({
  initialGuide,
  guideDir,
  onBack,
  onSaved,
}: GuideEditorViewProps) {
  const api = window.yarn!.guides;
  const [history, setHistory] = useState<{
    doc: GuideDocument;
    past: GuideDocument[];
    future: GuideDocument[];
  }>({
    doc: initialGuide,
    past: [],
    future: [],
  });
  const doc = history.doc;
  const past = history.past;
  const future = history.future;

  const [saveStatus, setSaveStatus] = useState<'saved' | 'saving' | 'error'>('saved');
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [drawModeByStep, setDrawModeByStep] = useState<Record<string, 'none' | 'redact' | 'highlight'>>({});
  const [showPossibleExtra, setShowPossibleExtra] = useState(false);

  const isFirstRender = useRef(true);
  const dirtyRef = useRef(false);
  const latestDocRef = useRef(doc);
  latestDocRef.current = doc;

  const applyChange = useCallback((updater: (prev: GuideDocument) => GuideDocument) => {
    dirtyRef.current = true;
    setHistory((prev) => {
      const nextDoc = updater(prev.doc);
      if (nextDoc === prev.doc) return prev;
      return {
        doc: nextDoc,
        past: [...prev.past.slice(-39), prev.doc],
        future: [],
      };
    });
  }, []);

  const undo = useCallback(() => {
    dirtyRef.current = true;
    setHistory((prev) => {
      const previous = prev.past[prev.past.length - 1];
      if (!previous) return prev;
      return {
        doc: previous,
        past: prev.past.slice(0, -1),
        future: [prev.doc, ...prev.future.slice(0, 39)],
      };
    });
  }, []);

  const redo = useCallback(() => {
    dirtyRef.current = true;
    setHistory((prev) => {
      const next = prev.future[0];
      if (!next) return prev;
      return {
        doc: next,
        past: [...prev.past.slice(-39), prev.doc],
        future: prev.future.slice(1),
      };
    });
  }, []);

  const persistNow = useCallback(
    async (target: GuideDocument) => {
      const normalized: GuideDocument = {
        ...target,
        title: target.title.trim() || 'Untitled Guide',
      };
      dirtyRef.current = false;
      await api.save(normalized);
      onSaved?.(normalized);
    },
    [api, onSaved]
  );

  // Keyboard undo/redo
  useEffect(() => {
    function onKeyDown(evt: KeyboardEvent) {
      const mod = evt.metaKey || evt.ctrlKey;
      if (!mod || evt.key.toLowerCase() !== 'z') return;
      const target = evt.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      evt.preventDefault();
      if (evt.shiftKey) {
        redo();
      } else {
        undo();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [redo, undo]);

  // Debounced autosave
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      return;
    }
    setSaveStatus('saving');
    const timer = window.setTimeout(() => {
      void persistNow(doc)
        .then(() => {
          setSaveStatus('saved');
          setError(null);
        })
        .catch((err) => {
          setSaveStatus('error');
          setError(err instanceof Error ? err.message : 'Autosave failed.');
        });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [doc, persistNow]);

  // Flush pending edits if component unmounts before debounce expires
  useEffect(() => {
    return () => {
      if (dirtyRef.current) {
        const snapshot: GuideDocument = {
          ...latestDocRef.current,
          title: latestDocRef.current.title.trim() || 'Untitled Guide',
        };
        dirtyRef.current = false;
        void api.save(snapshot).catch(() => undefined);
      }
    };
  }, [api]);

  const handleBack = useCallback(async () => {
    if (dirtyRef.current) {
      try {
        await persistNow(latestDocRef.current);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not save before leaving.');
        return;
      }
    }
    onBack();
  }, [onBack, persistNow]);

  const visibleSteps = useMemo(
    () => doc.steps.filter((s) => !s.hiddenAsLowConfidence),
    [doc.steps]
  );
  const lowConfSteps = useMemo(
    () => doc.steps.filter((s) => s.hiddenAsLowConfidence),
    [doc.steps]
  );
  const redactionCount = useMemo(() => countEnabledRedactions(doc), [doc]);

  function updateStep(stepId: string, updater: (step: GuideStep) => GuideStep) {
    applyChange((prev) => ({
      ...prev,
      steps: prev.steps.map((s) => (s.id === stepId ? updater(s) : s)),
    }));
  }

  function moveStep(stepId: string, direction: -1 | 1) {
    applyChange((prev) => {
      const idx = prev.steps.findIndex((s) => s.id === stepId);
      if (idx === -1) return prev;
      // Skip hidden low-confidence steps so visible Up/Down always swaps visible steps
      let targetIdx = idx + direction;
      while (
        targetIdx >= 0 &&
        targetIdx < prev.steps.length &&
        prev.steps[targetIdx]?.hiddenAsLowConfidence
      ) {
        targetIdx += direction;
      }
      if (targetIdx < 0 || targetIdx >= prev.steps.length) return prev;
      const nextSteps = [...prev.steps];
      const fromItem = nextSteps[idx];
      const toItem = nextSteps[targetIdx];
      if (!fromItem || !toItem) return prev;
      nextSteps[idx] = toItem;
      nextSteps[targetIdx] = fromItem;
      return { ...prev, steps: nextSteps };
    });
  }

  function duplicateStep(stepId: string) {
    applyChange((prev) => {
      const idx = prev.steps.findIndex((s) => s.id === stepId);
      const original = prev.steps[idx];
      if (idx === -1 || !original) return prev;
      const copy: GuideStep = {
        ...original,
        id: makeClientStepId(),
      };
      const nextSteps = [...prev.steps];
      nextSteps.splice(idx + 1, 0, copy);
      return { ...prev, steps: nextSteps };
    });
  }

  function deleteStep(stepId: string) {
    applyChange((prev) => ({
      ...prev,
      steps: prev.steps.filter((s) => s.id !== stepId),
    }));
  }

  function addStep(kind: GuideStepKind) {
    const defaultText =
      kind === 'heading'
        ? 'New section'
        : kind === 'note'
          ? 'Helpful tip for readers.'
          : kind === 'checkpoint'
            ? 'You should now see the updated screen.'
            : 'Describe this step.';

    const step: GuideStep = {
      id: makeClientStepId(),
      kind,
      instruction: defaultText,
      evidence: {
        timestampMs: Date.now() - doc.createdAt,
        nearbyText: [],
        templateInstruction: defaultText,
      },
    };
    applyChange((prev) => ({ ...prev, steps: [...prev.steps, step] }));
  }

  function addManualRedaction(stepId: string, rect: NormRect) {
    updateStep(stepId, (s) => {
      if (!s.screenshot) return s;
      return {
        ...s,
        screenshot: {
          ...s.screenshot,
          redactions: [
            ...s.screenshot.redactions,
            {
              id: `red_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
              rect,
              reason: 'manual',
              source: 'manual',
              enabled: true,
            },
          ],
        },
      };
    });
    setDrawModeByStep((prev) => ({ ...prev, [stepId]: 'none' }));
  }

  const [sharing, setSharing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [polishing, setPolishing] = useState(false);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [storageTier, setStorageTier] = useState<'free' | 'paid'>('free');
  const [canUsePaid, setCanUsePaid] = useState(false);
  const lastAccountRefreshRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshAccountTier = useCallback(async (force = false) => {
    const now = Date.now();
    if (!force && now - lastAccountRefreshRef.current < 3000) return;
    lastAccountRefreshRef.current = now;
    const getAccountInfo = window.yarn?.getAccountInfo;
    if (!getAccountInfo) {
      if (mountedRef.current) setCanUsePaid(false);
      return;
    }
    try {
      const acc = await getAccountInfo();
      if (mountedRef.current) {
        setCanUsePaid(acc?.plan === 'paid');
      }
    } catch {
      if (mountedRef.current) setCanUsePaid(false);
    }
  }, []);

  useEffect(() => {
    let canceled = false;
    void api
      .list()
      .then((list) => {
        if (canceled) return;
        const meta = list.find((g) => g.id === doc.id);
        setShareUrl(meta?.share?.shareUrl ?? null);
        if (meta?.share?.storageTier === 'paid') {
          setStorageTier('paid');
        } else {
          setStorageTier('free');
        }
      })
      .catch(() => null);

    void refreshAccountTier(true);

    const onFocus = () => void refreshAccountTier(false);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void refreshAccountTier(false);
      }
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      canceled = true;
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [api, doc.id, refreshAccountTier]);

  async function handleExport(format: GuideExportFormat) {
    if (exporting) return;
    setError(null);
    setExporting(true);
    setExportStatus(`Exporting ${format.toUpperCase()}…`);
    try {
      await persistNow(doc);
      const res = await api.export(doc.id, format);
      setExportStatus(
        `Saved ${format.toUpperCase()} (${Math.max(1, Math.round(res.sizeBytes / 1024))} KB` +
          (res.redactionsApplied > 0 ? `, ${res.redactionsApplied} redaction${res.redactionsApplied === 1 ? '' : 's'} baked` : '') +
          `).`
      );
    } catch (err) {
      setExportStatus(null);
      setError(err instanceof Error ? err.message : `Failed to export ${format.toUpperCase()}.`);
    } finally {
      setExporting(false);
    }
  }

  async function handleShare() {
    setError(null);
    setSharing(true);
    setExportStatus('Redacting & uploading guide…');
    try {
      await persistNow(doc);
      const selectedTier: 'free' | 'paid' = canUsePaid ? storageTier : 'free';
      const res = await api.share(doc.id, selectedTier);
      setShareUrl(res.shareUrl);
      await window.yarn?.copyToClipboard(res.shareUrl);
      setExportStatus(
        `Shared link copied! (${res.redactionsApplied} redaction${res.redactionsApplied === 1 ? '' : 's'} baked)`
      );
    } catch (err) {
      setExportStatus(null);
      setError(err instanceof Error ? err.message : 'Failed to share guide.');
      void refreshAccountTier(true);
    } finally {
      setSharing(false);
    }
  }

  async function handleUnpublish() {
    setError(null);
    setSharing(true);
    try {
      await api.unpublish(doc.id);
      setShareUrl(null);
      setExportStatus('Guide unpublished — now local only.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to unpublish guide.');
    } finally {
      setSharing(false);
    }
  }

  async function handlePolish() {
    setError(null);
    setPolishing(true);
    setExportStatus('Polishing text locally…');
    try {
      await persistNow(doc);
      const res = await api.polish(doc.id);
      const nextById = new Map(res.steps.map((s) => [s.id, s.instruction]));
      applyChange((prev) => ({
        ...prev,
        title: res.title,
        summary: res.summary,
        steps: prev.steps.map((step) => {
          const polished = nextById.get(step.id);
          if (!polished || step.evidence.isSecureField) return step;
          return { ...step, instruction: polished };
        }),
      }));
      const sourceLabel = res.source === 'llm' ? 'Qwen' : 'template';
      const stepCount = res.steps.length;
      setExportStatus(
        `Polished title, summary & ${stepCount} step${stepCount === 1 ? '' : 's'} locally (${sourceLabel}).`
      );
    } catch (err) {
      setExportStatus(null);
      setError(err instanceof Error ? err.message : 'Failed to polish guide text.');
    } finally {
      setPolishing(false);
    }
  }

  let visibleStepNum = 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <section className="yarn-card" style={{ padding: 18 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
            marginBottom: 14,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="yarn-btn" onClick={() => void handleBack()}>
              ← Guides
            </button>
            <button type="button" className="yarn-btn" disabled={past.length === 0} onClick={undo}>
              Undo
            </button>
            <button type="button" className="yarn-btn" disabled={future.length === 0} onClick={redo}>
              Redo
            </button>
            <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
              {saveStatus === 'saving'
                ? 'Saving…'
                : saveStatus === 'error'
                  ? 'Save error'
                  : 'Saved locally'}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {redactionCount > 0 && (
              <span
                style={{
                  padding: '3px 9px',
                  borderRadius: 999,
                  fontSize: 12,
                  background: 'var(--accent-soft)',
                  border: '1px solid var(--accent-border)',
                  color: 'var(--accent)',
                  fontWeight: 600,
                }}
              >
                Privacy: {redactionCount} blur{redactionCount === 1 ? '' : 's'}
              </span>
            )}
            <button
              type="button"
              className="yarn-btn"
              disabled={polishing}
              onClick={() => void handlePolish()}
            >
              {polishing ? 'Polishing…' : 'Polish text'}
            </button>
            <button
              type="button"
              className="yarn-btn"
              disabled={exporting}
              onClick={() => void handleExport('markdown')}
            >
              Export MD
            </button>
            <button
              type="button"
              className="yarn-btn"
              disabled={exporting}
              onClick={() => void handleExport('html')}
            >
              Export HTML
            </button>
            <button
              type="button"
              className="yarn-btn"
              disabled={exporting}
              onClick={() => void handleExport('pdf')}
            >
              Export PDF
            </button>
            <select
              aria-label="Guide hosting tier"
              value={canUsePaid ? storageTier : 'free'}
              disabled={sharing}
              onChange={(e) =>
                setStorageTier(e.target.value === 'paid' && canUsePaid ? 'paid' : 'free')
              }
              style={{
                padding: '6px 8px',
                borderRadius: 7,
                border: '1px solid var(--border)',
                background: 'var(--bg-surface)',
                color: 'var(--ink)',
                fontSize: 12,
              }}
            >
              <option value="free">Free (45d)</option>
              <option value="paid" disabled={!canUsePaid}>
                {canUsePaid ? 'Paid (Permanent)' : 'Paid (Upgrade required)'}
              </option>
            </select>
            <button
              type="button"
              className="yarn-btn yarn-btn-primary"
              disabled={sharing}
              onClick={() => void handleShare()}
            >
              {sharing ? 'Sharing…' : shareUrl ? 'Update share' : 'Share link'}
            </button>
            {shareUrl && (
              <>
                <button
                  type="button"
                  className="yarn-btn"
                  onClick={() => {
                    void window.yarn?.copyToClipboard(shareUrl);
                    setExportStatus('Share link copied to clipboard.');
                  }}
                >
                  Copy link
                </button>
                <button
                  type="button"
                  className="yarn-btn yarn-btn-danger"
                  disabled={sharing}
                  onClick={() => void handleUnpublish()}
                >
                  Unpublish
                </button>
              </>
            )}
            <button
              type="button"
              className="yarn-btn"
              onClick={() => void api.reveal(doc.id)}
            >
              Reveal
            </button>
          </div>
        </div>

        <input
          type="text"
          aria-label="Guide title"
          value={doc.title}
          onChange={(e) => applyChange((prev) => ({ ...prev, title: e.target.value }))}
          placeholder="Guide title"
          style={{
            width: '100%',
            fontSize: 22,
            fontWeight: 700,
            letterSpacing: '-0.02em',
            padding: '6px 8px',
            borderRadius: 7,
            border: '1px solid transparent',
            background: 'transparent',
            color: 'var(--ink)',
          }}
        />
        <input
          type="text"
          aria-label="Guide summary"
          value={doc.summary}
          onChange={(e) => applyChange((prev) => ({ ...prev, summary: e.target.value }))}
          placeholder="Add a one-line summary for readers…"
          style={{
            width: '100%',
            fontSize: 14,
            marginTop: 4,
            padding: '4px 8px',
            borderRadius: 7,
            border: '1px solid transparent',
            background: 'transparent',
            color: 'var(--ink-secondary)',
          }}
        />

        {exportStatus && (
          <div
            role="status"
            style={{
              marginTop: 10,
              padding: '8px 12px',
              borderRadius: 8,
              background: 'var(--success-soft)',
              border: '1px solid var(--success-border)',
              color: 'var(--success)',
              fontSize: 13,
            }}
          >
            {exportStatus}
          </div>
        )}
        {error && (
          <div
            role="alert"
            style={{
              marginTop: 10,
              padding: '8px 12px',
              borderRadius: 8,
              background: 'var(--danger-soft)',
              border: '1px solid var(--danger-border)',
              color: 'var(--danger)',
              fontSize: 13,
            }}
          >
            {error}
          </div>
        )}
      </section>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {visibleSteps.map((step, idx) => {
          const isHeading = step.kind === 'heading';
          if (!isHeading) visibleStepNum += 1;
          const displayNum = visibleStepNum;
          const drawMode = drawModeByStep[step.id] ?? 'none';

          return (
            <article
              key={step.id}
              className="yarn-card"
              style={{
                padding: 16,
                borderLeft: step.kind === 'checkpoint' ? '3px solid var(--success)' : undefined,
              }}
            >
              <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
                {!isHeading && (
                  <span
                    style={{
                      flex: '0 0 28px',
                      height: 28,
                      borderRadius: '50%',
                      background: 'var(--accent-soft)',
                      border: '1px solid var(--accent-border)',
                      color: 'var(--accent)',
                      fontWeight: 700,
                      fontSize: 13,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    {displayNum}
                  </span>
                )}

                <div style={{ flex: 1, minWidth: 0 }}>
                  <textarea
                    aria-label={isHeading ? 'Section heading' : `Step ${displayNum} instruction`}
                    rows={1}
                    value={step.instruction}
                    onChange={(e) =>
                      updateStep(step.id, (s) => ({ ...s, instruction: e.target.value }))
                    }
                    style={{
                      width: '100%',
                      resize: 'vertical',
                      fontSize: isHeading ? 18 : 15,
                      fontWeight: isHeading ? 700 : 500,
                      padding: '6px 8px',
                      borderRadius: 7,
                      border: '1px solid var(--border)',
                      background: 'var(--bg-surface)',
                      color: 'var(--ink)',
                      fontFamily: 'inherit',
                    }}
                  />

                  <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    {step.screenshot && (
                      <>
                        <button
                          type="button"
                          className={drawMode === 'redact' ? 'yarn-btn yarn-btn-primary' : 'yarn-btn'}
                          onClick={() =>
                            setDrawModeByStep((prev) => ({
                              ...prev,
                              [step.id]: drawMode === 'redact' ? 'none' : 'redact',
                            }))
                          }
                        >
                          {drawMode === 'redact' ? 'Drag to blur…' : 'Blur region'}
                        </button>
                        <button
                          type="button"
                          className={drawMode === 'highlight' ? 'yarn-btn yarn-btn-primary' : 'yarn-btn'}
                          onClick={() =>
                            setDrawModeByStep((prev) => ({
                              ...prev,
                              [step.id]: drawMode === 'highlight' ? 'none' : 'highlight',
                            }))
                          }
                        >
                          {drawMode === 'highlight' ? 'Drag highlight…' : 'Highlight'}
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="yarn-btn"
                      onClick={() => moveStep(step.id, -1)}
                      disabled={idx === 0}
                      aria-label="Move step up"
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="yarn-btn"
                      onClick={() => moveStep(step.id, 1)}
                      disabled={idx === visibleSteps.length - 1}
                      aria-label="Move step down"
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="yarn-btn"
                      onClick={() => duplicateStep(step.id)}
                    >
                      Duplicate
                    </button>
                    <button
                      type="button"
                      className="yarn-btn"
                      onClick={() => updateStep(step.id, (s) => ({ ...s, optional: !s.optional }))}
                    >
                      {step.optional ? 'Mark required' : 'Mark optional'}
                    </button>
                    <button
                      type="button"
                      className="yarn-btn yarn-btn-danger"
                      onClick={() => deleteStep(step.id)}
                    >
                      Delete
                    </button>
                  </div>

                  {step.screenshot && (
                    <GuideStepCanvas
                      guideDir={guideDir}
                      screenshot={step.screenshot}
                      drawMode={drawMode}
                      onAddRedaction={(rect) => addManualRedaction(step.id, rect)}
                      onToggleRedaction={(redactionId) =>
                        updateStep(step.id, (s) =>
                          s.screenshot
                            ? {
                                ...s,
                                screenshot: {
                                  ...s.screenshot,
                                  redactions: s.screenshot.redactions.map((r) =>
                                    r.id === redactionId ? { ...r, enabled: !r.enabled } : r
                                  ),
                                },
                              }
                            : s
                        )
                      }
                      onRemoveRedaction={(redactionId) =>
                        updateStep(step.id, (s) =>
                          s.screenshot
                            ? {
                                ...s,
                                screenshot: {
                                  ...s.screenshot,
                                  redactions: s.screenshot.redactions.filter(
                                    (r) => r.id !== redactionId
                                  ),
                                },
                              }
                            : s
                        )
                      }
                      onSetHighlight={(rect) => {
                        updateStep(step.id, (s) =>
                          s.screenshot
                            ? { ...s, screenshot: { ...s.screenshot, highlight: rect } }
                            : s
                        );
                        setDrawModeByStep((prev) => ({ ...prev, [step.id]: 'none' }));
                      }}
                    />
                  )}

                  {!isHeading && (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 10 }}>
                      <input
                        type="text"
                        aria-label={`Step ${displayNum} note`}
                        placeholder="Optional note or warning…"
                        value={step.note ?? ''}
                        onChange={(e) =>
                          updateStep(step.id, (s) => ({
                            ...s,
                            note: e.target.value || undefined,
                          }))
                        }
                        style={{
                          padding: '6px 8px',
                          borderRadius: 6,
                          border: '1px solid var(--border)',
                          background: 'var(--bg-subtle)',
                          color: 'var(--ink)',
                          fontSize: 13,
                        }}
                      />
                      <input
                        type="text"
                        aria-label={`Step ${displayNum} expected result`}
                        placeholder="Expected result: You should now see…"
                        value={step.expectedResult ?? ''}
                        onChange={(e) =>
                          updateStep(step.id, (s) => ({
                            ...s,
                            expectedResult: e.target.value || undefined,
                          }))
                        }
                        style={{
                          padding: '6px 8px',
                          borderRadius: 6,
                          border: '1px solid var(--border)',
                          background: 'var(--bg-subtle)',
                          color: 'var(--ink)',
                          fontSize: 13,
                        }}
                      />
                    </div>
                  )}
                </div>
              </div>
            </article>
          );
        })}
      </div>

      <section className="yarn-card" style={{ padding: 14, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" className="yarn-btn" onClick={() => addStep('manual')}>
          + Step
        </button>
        <button type="button" className="yarn-btn" onClick={() => addStep('heading')}>
          + Section heading
        </button>
        <button type="button" className="yarn-btn" onClick={() => addStep('note')}>
          + Note
        </button>
        <button type="button" className="yarn-btn" onClick={() => addStep('checkpoint')}>
          + Checkpoint
        </button>
      </section>

      {lowConfSteps.length > 0 && (
        <section className="yarn-card" style={{ padding: 14 }}>
          <button
            type="button"
            className="yarn-btn"
            onClick={() => setShowPossibleExtra((v) => !v)}
          >
            {showPossibleExtra ? 'Hide' : 'Show'} possible extra steps ({lowConfSteps.length})
          </button>
          {showPossibleExtra && (
            <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
              {lowConfSteps.map((s) => (
                <div
                  key={s.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    padding: '8px 10px',
                    borderRadius: 8,
                    background: 'var(--bg-subtle)',
                    fontSize: 13,
                  }}
                >
                  <span>{s.instruction}</span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="yarn-btn"
                      onClick={() =>
                        updateStep(s.id, (prev) => ({ ...prev, hiddenAsLowConfidence: false }))
                      }
                    >
                      Include
                    </button>
                    <button
                      type="button"
                      className="yarn-btn yarn-btn-danger"
                      onClick={() => deleteStep(s.id)}
                    >
                      Discard
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
