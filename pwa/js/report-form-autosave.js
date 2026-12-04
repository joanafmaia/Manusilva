/**
 * Auto-save modular — formulários de relatório técnico (IndexedDB, sem rede)
 */

import { saveLocalReportDraft } from './report-local-storage.js';
import { mergeReportInCache, isUuid } from './relatorios-db.js';
import { isReportLocallyDeleted } from './report-deleted-local.js';
import { scheduleIdle, yieldToPaint } from './ui-yield.js';
import { createServicoReportId } from './servicos-panel-utils.js';

const DEBOUNCE_MS_DESKTOP = 2600;
const DEBOUNCE_MS_PHONE = 4200;
const PHOTO_WAIT_POLL_MS = 50;
const SAVED_INDICATOR_MS = 12000;

function autosaveDebounceMs() {
  try {
    if (typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches) {
      return DEBOUNCE_MS_PHONE;
    }
  } catch {
    /* ignore */
  }
  return DEBOUNCE_MS_DESKTOP;
}

function formatAutosaveTime(date = new Date()) {
  return date.toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' });
}

function isBrowserOffline() {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/** Estados em que o formulário pode ser auto-gravado */
export function canAutosaveReport(existingReport, job) {
  if (job?.status === 'completed' || job?.status === 'rejected') return false;
  if (existingReport?.status === 'approved' || existingReport?.status === 'rejected') return false;
  if (existingReport?.id && isReportLocallyDeleted(existingReport.id)) return false;
  return true;
}

/**
 * Inicia auto-save no overlay do relatório.
 * @param {object} ctx
 * @param {HTMLElement} ctx.overlay
 * @param {object} ctx.job
 * @param {object|null} ctx.existingReport
 * @param {() => object} ctx.buildReport — devolve payload completo do relatório
 */
export function initReportFormAutosave({ overlay, job, existingReport, buildReport }) {
  const noop = () => {};
  const noopAsync = () => Promise.resolve();

  if (!canAutosaveReport(existingReport, job)) {
    return {
      flush: noopAsync,
      destroy: noop,
      markDirty: noop,
      beginPhotoProcessing: noop,
      endPhotoProcessingAndSave: noop,
    };
  }

  const existingId = existingReport?.id ? String(existingReport.id) : '';
  const reportId =
    existingId && isUuid(existingId)
      ? existingId
      : job?.servicoId || existingReport?.servicoId
        ? createServicoReportId()
        : existingId || `rep-draft-${job.id}`;
  if (existingReport && existingReport.id !== reportId) {
    existingReport.id = reportId;
  }
  let debounceTimer = null;
  let destroyed = false;
  let saveQueue = Promise.resolve();
  let photoProcessingCount = 0;
  let savedHideTimer = null;

  const statusEl = overlay.querySelector('#form-autosave-status');

  const clearSavedHideTimer = () => {
    if (savedHideTimer) {
      clearTimeout(savedHideTimer);
      savedHideTimer = null;
    }
  };

  const setStatus = (state, customMessage = '') => {
    if (!statusEl || destroyed) return;
    clearSavedHideTimer();
    statusEl.dataset.state = state;
    statusEl.classList.remove('form-autosave-status--pulse');

    if (state === 'idle') {
      statusEl.textContent = '';
      statusEl.hidden = true;
      return;
    }

    statusEl.hidden = false;

    if (state === 'pending') {
      const offlineHint = isBrowserOffline() ? ' (sem rede — guarda no tablet)' : '';
      statusEl.textContent =
        customMessage ||
        (photoProcessingCount > 0
          ? `A processar foto…${offlineHint}`
          : `A gravar rascunho…${offlineHint}`);
      return;
    }

    if (state === 'saved') {
      const offlineHint = isBrowserOffline() ? ' · só no tablet' : '';
      statusEl.textContent =
        customMessage || `Gravado às ${formatAutosaveTime()}${offlineHint}`;
      statusEl.classList.add('form-autosave-status--pulse');
      savedHideTimer = setTimeout(() => {
        if (!destroyed && statusEl.dataset.state === 'saved') {
          statusEl.textContent = `Última gravação: ${formatAutosaveTime()}`;
          statusEl.hidden = false;
        }
      }, SAVED_INDICATOR_MS);
      return;
    }

    if (state === 'error') {
      statusEl.textContent =
        customMessage || 'Erro ao gravar — tente «Gravar Rascunho»';
    }
  };

  const waitForPhotoProcessing = async () => {
    while (photoProcessingCount > 0 && !destroyed) {
      await new Promise((resolve) => setTimeout(resolve, PHOTO_WAIT_POLL_MS));
    }
  };

  /**
   * @param {{ includeSignatures?: boolean }} [opts]
   */
  const persistToIndexedDB = async (opts = {}) => {
    if (destroyed) return;

    await waitForPhotoProcessing();
    if (destroyed) return;

    await yieldToPaint();
    if (destroyed) return;

    setStatus('pending');

    let report;
    try {
      /* Enquanto escreve: não gera PNG das assinaturas (pesado no tablet). */
      report = buildReport({ skipSignatures: opts.includeSignatures !== true });
    } catch (err) {
      console.error('[Auto-save] buildReport:', err);
      throw new Error('Não foi possível ler os dados do formulário.');
    }

    if (destroyed) return;

    if (!report?.jobId && !report?.servicoId) {
      throw new Error('Rascunho sem identificador do trabalho ou da visita.');
    }

    report.id = reportId;
    if (report.status !== 'pending_review') {
      report.status = 'draft';
    }

    if (isReportLocallyDeleted(reportId)) {
      destroyed = true;
      setStatus('idle');
      return;
    }

    const saved = await saveLocalReportDraft(report);
    if (destroyed) return;
    if (!saved) {
      setStatus('idle');
      return;
    }
    mergeReportInCache(saved);
    setStatus('saved');
  };

  const enqueuePersist = (opts = {}) => {
    saveQueue = saveQueue
      .then(() => persistToIndexedDB(opts))
      .catch((err) => {
        console.error('[Auto-save] IndexedDB:', err);
        setStatus('error', err?.message ? String(err.message).slice(0, 80) : '');
      });
    return saveQueue;
  };

  const scheduleSave = (immediate = false) => {
    if (destroyed) return;
    if (photoProcessingCount > 0) {
      setStatus('pending', 'A processar foto…');
      return;
    }
    clearTimeout(debounceTimer);
    const persist = () => {
      void enqueuePersist({ includeSignatures: false });
    };
    if (immediate) {
      debounceTimer = setTimeout(persist, 0);
      return;
    }
    debounceTimer = setTimeout(() => {
      scheduleIdle(persist, 1800);
    }, autosaveDebounceMs());
  };

  const shouldIgnoreActivityTarget = (target) => {
    if (!(target instanceof HTMLElement)) return true;
    if (target.matches('input[type="file"], .foto-antes-depois-input')) return true;
    if (target.closest('.foto-antes-depois-card, .foto-antes-depois-input')) return true;
    if (target.closest('button, [type="button"], .modal-overlay, .pdf-preview-overlay')) {
      return true;
    }
    if (target.closest('#btn-preview-pdf, #btn-submit-report, #btn-save-draft')) {
      return true;
    }
    return false;
  };

  const onActivity = (e) => {
    if (destroyed) return;
    const t = e.target;
    if (shouldIgnoreActivityTarget(t)) return;

    /* No telemóvel, não gravar a cada tecla em textarea — só no change/blur. */
    if (e.type === 'input' && t instanceof HTMLTextAreaElement) return;

    if (
      t instanceof HTMLElement &&
      t.closest(
        '.dynamic-table-add, .grandes-battery-add, .btn-row-remove, .grandes-battery-remove',
      )
    ) {
      scheduleSave();
      return;
    }

    scheduleSave();
  };

  const onTextareaBlur = (e) => {
    if (destroyed) return;
    if (!(e.target instanceof HTMLTextAreaElement)) return;
    if (!overlay.contains(e.target)) return;
    scheduleSave(true);
  };

  const onBeforeUnload = () => {
    clearTimeout(debounceTimer);
    void enqueuePersist({ includeSignatures: true });
  };

  const onVisibility = () => {
    if (document.visibilityState === 'hidden') {
      clearTimeout(debounceTimer);
      void enqueuePersist({ includeSignatures: true });
    }
  };

  /** Bloqueio do tablet / app em background — gravar já (pagehide é mais fiável que só visibility). */
  const onPageHide = () => {
    clearTimeout(debounceTimer);
    void enqueuePersist({ includeSignatures: true });
  };

  overlay.addEventListener('input', onActivity, true);
  overlay.addEventListener('change', onActivity, true);
  overlay.addEventListener('focusout', onTextareaBlur, true);
  window.addEventListener('beforeunload', onBeforeUnload);
  window.addEventListener('pagehide', onPageHide);
  document.addEventListener('visibilitychange', onVisibility);

  return {
    markDirty: () => scheduleSave(),

    beginPhotoProcessing: () => {
      photoProcessingCount += 1;
      clearTimeout(debounceTimer);
      setStatus('pending', 'A processar foto…');
    },

    endPhotoProcessingAndSave: () => {
      photoProcessingCount = Math.max(0, photoProcessingCount - 1);
      if (destroyed) return;
      scheduleSave(true);
    },

    flush: () => {
      clearTimeout(debounceTimer);
      return enqueuePersist({ includeSignatures: true });
    },

    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      clearTimeout(debounceTimer);
      clearSavedHideTimer();
      overlay.removeEventListener('input', onActivity, true);
      overlay.removeEventListener('change', onActivity, true);
      overlay.removeEventListener('focusout', onTextareaBlur, true);
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibility);
      setStatus('idle');
    },
  };
}
