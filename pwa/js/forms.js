/**
 * Manusilva PWA — Formulários dinâmicos (8 relatórios reais)
 */

import { getSession } from './session.js';
import {
  getClient,
  getTechnician,
  getPrimaryTechnicianForJob,
  getServiceType,
  getJob,
  getReportForJob,
  resolveJobForForm,
  escapeHtml,
  formatDateLong,
  showToast,
  captureError,
  canReachServer,
  isOffline,
} from './tech-app-core.js';
import { saveReportDraft, submitReport } from './report-workflow.js';
import { serviceIconHtml, msIconHtml } from './ui-icons.js';
import {
  diagnoseJobFormOpen,
  formatJobOpenDiagnosticMessage,
  diagnosticNeedsSync,
} from './job-open-diagnostic.js';
import {
  buildEquipmentFormPrefill,
} from './cliente-equipamentos.js';
import { bindEquipamentoFieldComboboxes } from './equipamento-field-combobox.js';
import { collectSubmitWarnings, confirmSubmitWarnings } from './form-submit-checks.js';
import {
  renderReportFields,
  renderReportFormTabsNav,
  bindReportFormTabs,
  resetReportFormScroll,
  collectReportValues,
  bindFormFieldInteractions,
  renderJobClientHeader,
  getServiceFormTitle,
  buildFormPrefill,
  mergeFormValues,
  isOfficialTemplate,
  renderDeslocacaoIntroBlock,
  analyzeReportFormTabs,
  preloadFormFieldModules,
} from './form-engine.js';
import {
  createSignatureBlock,
  initSignaturePads,
  refreshSignaturePads,
  resolveReportSignatures,
  padHasSignature,
  commitSignatureSnapshot,
} from './signatures.js';
import { initReportFormAutosave } from './report-form-autosave.js';
import {
  markOpenReportForm,
  clearOpenReportForm,
  peekOpenReportFormIntent,
} from './report-form-resume.js';
import {
  acquireFormScreenWakeLock,
  releaseFormScreenWakeLock,
} from './screen-wake-lock.js';
import { VISITAS_FIELD_ID, VISIT_DATES_FIELD_ID, normalizeVisitasForService } from './deslocacao-field.js';
import { ensureProductionCatalog, isProductionCatalogReady } from './clients-catalog.js';
import { ensureRelatoriosForServicos } from './relatorios-db.js';
import { ensureJobsLoaded } from './trabalhos-db.js';
import { ensureServicosLoadedSafe, getServico } from './servicos-db.js';
import {
  getReportByServicoAndType,
  createServicoReportId,
} from './servicos-panel-utils.js';
import { getReport } from './entity-lookups.js';
import { resolveReportForServico } from './report-local-storage.js';
import {
  syncJobFotosAntesDepois,
  ensureFotoUrlsOnTrabalho,
  attachOfflineFotosToReportData,
  uploadPendingFotosFromReport,
  readFileAsDataUrl,
} from './foto-trabalho-storage.js';
import { compressImageFile } from './image-compress.js';
import { resolveReportForJob } from './report-local-storage.js';
import {
  applyServerConflictChoice,
  resolveReportOpenConflict,
} from './tech-data-conflict.js';
import { triggerTechDataSync } from './tech-sync.js';
import { isBatteryService, isMovimentoMaterialClienteService } from './service-constants.js';

let formLoadingOverlayEl = null;
/** Evita dois overlays / duplo toque no telemóvel. */
let formOpenInFlight = false;

export function isFormOpenInFlight() {
  return formOpenInFlight;
}

function syncBodyScrollLock() {
  const locked =
    formOpenInFlight ||
    Boolean(formLoadingOverlayEl) ||
    Boolean(document.getElementById('form-loading-overlay')) ||
    Boolean(document.getElementById('form-overlay'));
  document.body.style.overflow = locked ? 'hidden' : '';
  if (locked) document.body.dataset.formOpenInFlight = formOpenInFlight ? '1' : '0';
  else delete document.body.dataset.formOpenInFlight;
}

function showFormLoadingOverlay(message = 'A abrir relatório…') {
  hideFormLoadingOverlay();
  formLoadingOverlayEl = document.createElement('div');
  formLoadingOverlayEl.id = 'form-loading-overlay';
  formLoadingOverlayEl.className = 'form-loading-overlay';
  formLoadingOverlayEl.setAttribute('role', 'status');
  formLoadingOverlayEl.setAttribute('aria-live', 'polite');
  formLoadingOverlayEl.innerHTML = `<div class="form-loading-overlay__card"><span class="form-loading-overlay__spinner" aria-hidden="true"></span><p>${escapeHtml(message)}</p></div>`;
  document.body.appendChild(formLoadingOverlayEl);
  requestAnimationFrame(() => formLoadingOverlayEl?.classList.add('show'));
  syncBodyScrollLock();
}

function hideFormLoadingOverlay() {
  if (!formLoadingOverlayEl) {
    syncBodyScrollLock();
    return;
  }
  formLoadingOverlayEl.classList.remove('show');
  const el = formLoadingOverlayEl;
  formLoadingOverlayEl = null;
  setTimeout(() => {
    el.remove();
    syncBodyScrollLock();
  }, 200);
  syncBodyScrollLock();
}

/**
 * Ajusta padding do formulário quando o teclado mobile reduz o visualViewport.
 * @param {HTMLElement} overlay
 * @returns {() => void}
 */
function bindFormKeyboardInsets(overlay) {
  const vv = window.visualViewport;
  if (!vv || !overlay) return () => {};

  const update = () => {
    const inset = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    overlay.style.setProperty('--keyboard-inset', `${Math.round(inset)}px`);
  };

  const onFocusIn = (e) => {
    const t = e.target;
    if (!(t instanceof HTMLElement)) return;
    if (!t.matches('input, textarea, select')) return;
    window.setTimeout(() => {
      try {
        t.scrollIntoView({ block: 'center', behavior: 'smooth' });
      } catch {
        t.scrollIntoView(true);
      }
    }, 140);
  };

  vv.addEventListener('resize', update);
  vv.addEventListener('scroll', update);
  overlay.addEventListener('focusin', onFocusIn);
  update();

  return () => {
    vv.removeEventListener('resize', update);
    vv.removeEventListener('scroll', update);
    overlay.removeEventListener('focusin', onFocusIn);
    overlay.style.removeProperty('--keyboard-inset');
  };
}

function beginFormOpen() {
  if (
    formOpenInFlight ||
    document.getElementById('form-overlay')?.classList.contains('show') ||
    document.getElementById('form-loading-overlay')
  ) {
    return false;
  }
  formOpenInFlight = true;
  syncBodyScrollLock();
  return true;
}

function endFormOpen() {
  formOpenInFlight = false;
  syncBodyScrollLock();
}

async function preloadServicoReportContext(servicoId) {
  const tasks = [ensureRelatoriosForServicos([servicoId])];
  if (!getServico(servicoId)) {
    tasks.push(ensureServicosLoadedSafe());
  }
  if (!isProductionCatalogReady()) {
    tasks.push(ensureProductionCatalog());
  }
  await Promise.all(tasks);
}

let signaturePads = {};
let signaturePadsReady = false;
/** @type {{ flush: Function, destroy: Function, markDirty: Function } | null} */
let formAutosave = null;

/** ID do trabalho em correção (relatório já submetido, ainda pendente de RH). */
let trabalhoIdEmEdicao = null;
/** ID do relatório Supabase em correção. */
let relatorioIdEmEdicao = null;

/** @type {{ file: File|null, previewUrl: string|null, remoteUrl: string|null, base64: string|null, cleared: boolean }} */
let fotoAntesState = { file: null, previewUrl: null, remoteUrl: null, base64: null, cleared: false };
/** @type {{ file: File|null, previewUrl: string|null, remoteUrl: string|null, base64: string|null, cleared: boolean }} */
let fotoDepoisState = { file: null, previewUrl: null, remoteUrl: null, base64: null, cleared: false };

function resetFotoState(job, existingReport) {
  const data = existingReport?.data || {};
  const antesStored =
    data.fotoAntesBase64 || data.fotoAntesUrl || job?.fotoAntes || null;
  const depoisStored =
    data.fotoDepoisBase64 || data.fotoDepoisUrl || job?.fotoDepois || null;
  const antesBase64 = data.fotoAntesBase64 || (String(antesStored || '').startsWith('data:') ? antesStored : null);
  const depoisBase64 = data.fotoDepoisBase64 || (String(depoisStored || '').startsWith('data:') ? depoisStored : null);
  fotoAntesState = {
    file: null,
    previewUrl: null,
    remoteUrl: antesBase64 || antesStored,
    base64: antesBase64,
    cleared: false,
  };
  fotoDepoisState = {
    file: null,
    previewUrl: null,
    remoteUrl: depoisBase64 || depoisStored,
    base64: depoisBase64,
    cleared: false,
  };
}

function clearEdicaoState() {
  trabalhoIdEmEdicao = null;
  relatorioIdEmEdicao = null;
}

function isEdicaoPendenteAtiva(jobId) {
  return Boolean(trabalhoIdEmEdicao && jobId && trabalhoIdEmEdicao === jobId);
}

function fotoDisplayUrl(state) {
  if (state.cleared) return null;
  return state.previewUrl || state.base64 || state.remoteUrl || null;
}

function fotoPersistPayload(state) {
  if (state.cleared) {
    return { url: null, base64: null, file: null };
  }
  const base64 =
    state.base64 || (String(state.remoteUrl || '').startsWith('data:') ? state.remoteUrl : null);
  const http =
    state.remoteUrl && /^https?:\/\//i.test(String(state.remoteUrl)) ? state.remoteUrl : null;
  return {
    url: http || base64 || null,
    base64,
    file: state.file instanceof Blob ? state.file : null,
  };
}

/**
 * @param {string} jobId
 * @param {{ editPending?: boolean, viewOnly?: boolean, resumeAfterLock?: boolean }} [options]
 */
export async function openJobForm(jobId, options = {}) {
  const viewOnly = options.viewOnly === true;
  const resumeAfterLock = options.resumeAfterLock === true;
  if (!jobId) {
    showToast('Trabalho inválido.', 'error');
    return;
  }
  if (!beginFormOpen()) return;

  showFormLoadingOverlay();
  try {
    const jobHint = getJob(jobId) || resolveJobForForm(jobId);
    if (!jobHint) {
      try {
        await ensureJobsLoaded();
      } catch (err) {
        console.warn('[Form] Pré-carga Supabase antes do relatório:', err);
      }
    }
    if (!jobHint?.clientId || !getClient(jobHint.clientId)) {
      try {
        if (!isProductionCatalogReady()) await ensureProductionCatalog();
      } catch (err) {
        console.warn('[Form] Catálogo de clientes:', err);
      }
    }

    const diagnostic = diagnoseJobFormOpen(jobId);
    const job = diagnostic.job || resolveJobForForm(jobId);
    if (!job || !diagnostic.ok) {
      const message = formatJobOpenDiagnosticMessage(diagnostic);
      if (diagnosticNeedsSync(diagnostic)) {
        hideFormLoadingOverlay();
        const retry = window.confirm(
          `${message}\n\nDeseja sincronizar os dados agora e tentar outra vez?`,
        );
        if (retry) {
          try {
            await triggerTechDataSync();
            hideFormLoadingOverlay();
            endFormOpen();
            return openJobForm(jobId, options);
          } catch (syncErr) {
            captureError(syncErr, { action: 'openJobForm.sync', jobId });
            showToast('Sincronização falhou. Verifique a ligação à internet.', 'error', 7000);
            return;
          }
        }
      }
      hideFormLoadingOverlay();
      showToast(message, 'error', 7000);
      return;
    }

    let client = getClient(job.clientId);
    if (!client && job.clientId) {
      try {
        await ensureProductionCatalog();
      } catch (err) {
        console.warn('[Form] Recarregar catálogo de clientes:', err);
      }
      client = getClient(job.clientId);
    }
    if (!client) {
      client = {
        id: job.clientId || '',
        name: 'Cliente',
        Nome: 'Cliente',
      };
    }

    const service = getServiceType(job.serviceType);
    if (!service) {
      hideFormLoadingOverlay();
      showToast('Tipo de relatório não reconhecido neste dispositivo.', 'error', 7000);
      return;
    }

    const session = getSession();
    const tech =
      getTechnician(session?.technicianId) || getPrimaryTechnicianForJob(job);
    const serverReport = getReportForJob(jobId);
    const editPendingOpt =
      options.editPending === true ||
      (options.editPending !== false && serverReport?.status === 'pending_review');

    const conflictChoice = await resolveReportOpenConflict(jobId, serverReport, {
      editPending: editPendingOpt,
      viewOnly,
      resumeAfterLock,
    });
    if (conflictChoice === 'cancel') {
      hideFormLoadingOverlay();
      return;
    }

    let existingReport;
    if (conflictChoice === 'server') {
      await applyServerConflictChoice(jobId);
      existingReport = serverReport || null;
    } else if (conflictChoice === 'local') {
      const { getLocalReportDraft } = await import('./report-local-storage.js');
      const local = await getLocalReportDraft(jobId);
      existingReport = local
        ? { ...serverReport, ...local, status: local.status || serverReport?.status || 'draft' }
        : serverReport || null;
    } else {
      existingReport = await resolveReportForJob(jobId, serverReport, {
        editPending: editPendingOpt,
      });
    }

    if (existingReport?.status === 'approved' && !viewOnly) {
      hideFormLoadingOverlay();
      showToast('Este relatório já foi aprovado pelo RH e não pode ser editado.', 'warning', 5000);
      return;
    }

    if (viewOnly) {
      if (existingReport?.status !== 'approved') {
        hideFormLoadingOverlay();
        showToast('Este relatório ainda não está concluído.', 'warning', 4500);
        return;
      }
    }

    const editPending =
      options.editPending === true ||
      (options.editPending !== false && existingReport?.status === 'pending_review');

    clearEdicaoState();
    if (editPending && existingReport?.status === 'pending_review') {
      trabalhoIdEmEdicao = jobId;
      relatorioIdEmEdicao = existingReport.id || null;
    }

    resetFotoState(job, existingReport);

    let equipamentos = [];
    if (!viewOnly && job.clientId) {
      try {
        const { fetchClienteEquipamentos } = await import('./cliente-equipamentos-db.js');
        equipamentos = await fetchClienteEquipamentos(job.clientId);
      } catch (err) {
        console.warn('[Form] Equipamentos do cliente:', err);
      }
    }

    const overlay = document.createElement('div');
    overlay.id = 'form-overlay';
    overlay.className = 'form-overlay form-overlay--tech';
    overlay.innerHTML = await buildFormHTML(job, client, tech, service, existingReport, {
      viewOnly,
      equipamentos,
    });
    hideFormLoadingOverlay();
    document.body.appendChild(overlay);
    syncBodyScrollLock();
    overlay.__keyboardCleanup = bindFormKeyboardInsets(overlay);

    requestAnimationFrame(() => overlay.classList.add('show'));
    if (viewOnly) overlay.classList.add('form-overlay--readonly');

    if (!viewOnly) {
      markOpenReportForm({
        kind: 'job',
        jobId,
        editPending: editPending === true,
      });
      void acquireFormScreenWakeLock();
    }

    bindFormEvents(overlay, job, client, tech, service, existingReport, { viewOnly });

    await bindFormFieldInteractions(overlay);

    if (!viewOnly && equipamentos.length) {
      bindEquipamentoFieldComboboxes(overlay, equipamentos, service);
    }

    if (resumeAfterLock) {
      showToast('Formulário reaberto após o bloqueio do tablet. O rascunho foi recuperado.', 'info', 5000);
    } else if (trabalhoIdEmEdicao) {
      showToast('Pode editar o relatório enquanto aguarda aprovação do RH.', 'info', 4000);
    } else if (existingReport?.status === 'draft' || existingReport?._localSavedAt) {
      showToast('Rascunho recuperado automaticamente da memória do tablet.', 'info', 4000);
    }
  } catch (err) {
    hideFormLoadingOverlay();
    captureError(err, { action: 'openJobForm', jobId });
    showToast('Não foi possível abrir este relatório.', 'error', 7000);
    const stuck = document.getElementById('form-overlay');
    stuck?.__keyboardCleanup?.();
    stuck?.remove();
    void releaseFormScreenWakeLock();
  } finally {
    endFormOpen();
  }
}

/**
 * Abre formulário de relatório dentro de um serviço (visita multi-relatório).
 * @param {string} servicoId
 * @param {{ serviceType: string, reportId?: string, viewOnly?: boolean, editPending?: boolean, createNew?: boolean, resumeAfterLock?: boolean }} options
 */
export async function openServicoReportForm(servicoId, options = {}) {
  const { serviceType, reportId, viewOnly = false, createNew = false, resumeAfterLock = false } =
    options;
  if (!servicoId || !serviceType) {
    showToast('Serviço ou tipo de relatório em falta.', 'error');
    return;
  }
  if (!beginFormOpen()) return;

  showFormLoadingOverlay();
  try {
    try {
      await preloadServicoReportContext(servicoId);
    } catch (err) {
      console.warn('[Form] Pré-carga antes do relatório de serviço:', err);
    }

    const servico = getServico(servicoId);
    if (!servico) {
      hideFormLoadingOverlay();
      showToast('Serviço não encontrado. Sincronize os dados e tente novamente.', 'error', 7000);
      return;
    }

    const service = getServiceType(serviceType);
    if (!service) {
      hideFormLoadingOverlay();
      showToast('Tipo de relatório não reconhecido neste dispositivo.', 'error', 7000);
      return;
    }

    const job = {
      id: servico.id,
      servicoId: servico.id,
      clientId: servico.clientId,
      date: servico.date,
      time: servico.time || '',
      technicianId: servico.technicianIds,
      serviceType,
      forkliftSerial: '',
      status: 'scheduled',
      rejectionNote: null,
    };

    let client = getClient(job.clientId);
    if (!client && job.clientId) {
      try {
        await ensureProductionCatalog();
      } catch (err) {
        console.warn('[Form] Recarregar catálogo de clientes:', err);
      }
      client = getClient(job.clientId);
    }
    if (!client) {
      client = { id: job.clientId || '', name: 'Cliente', Nome: 'Cliente' };
    }

    const session = getSession();
    const tech =
      getTechnician(session?.technicianId) || getPrimaryTechnicianForJob(job);

    const serverReport = reportId
      ? getReport(reportId)
      : createNew
        ? null
        : getReportByServicoAndType(servicoId, serviceType);

    const editPendingOpt =
      options.editPending !== false && serverReport?.status === 'pending_review';

    const servicoVisitMode = !viewOnly;

    /* Sempre UUID estável — ids tipo rep-draft-{servico} geravam INSERTs duplicados no servidor. */
    const incomingId = reportId || serverReport?.id || null;
    let resolvedReportId = incomingId;
    if (!viewOnly) {
      const { isUuid } = await import('./relatorios-db.js');
      if (!resolvedReportId || !isUuid(String(resolvedReportId))) {
        resolvedReportId = createServicoReportId();
      }
    }

    /* Chave de rascunho local pode ser o id antigo; o id gravado passa a ser o UUID. */
    const draftKey = incomingId || resolvedReportId || `svc:${servicoId}:${serviceType}`;
    const conflictChoice = await resolveReportOpenConflict(draftKey, serverReport, {
      editPending: editPendingOpt,
      viewOnly,
      resumeAfterLock,
    });
    if (conflictChoice === 'cancel') {
      hideFormLoadingOverlay();
      return;
    }

    let existingReport;
    if (createNew) {
      existingReport = {
        id: resolvedReportId,
        servicoId,
        jobId: '',
        serviceType,
        clientId: servico.clientId,
        technicianId: tech?.id || servico.technicianIds,
        status: 'draft',
        data: { values: {}, signatures: {} },
      };
    } else if (conflictChoice === 'server') {
      await applyServerConflictChoice(draftKey);
      existingReport = serverReport || null;
    } else if (conflictChoice === 'local') {
      const { getLocalReportDraft } = await import('./report-local-storage.js');
      const local = await getLocalReportDraft(draftKey);
      existingReport = local
        ? { ...serverReport, ...local, status: local.status || serverReport?.status || 'draft' }
        : serverReport || null;
    } else {
      existingReport = await resolveReportForServico(servicoId, serviceType, serverReport, {
        editPending: editPendingOpt,
      });
    }

    if (existingReport && resolvedReportId) {
      existingReport = {
        ...existingReport,
        id: resolvedReportId,
        servicoId: existingReport.servicoId || servicoId,
      };
    }

    if (existingReport?.status === 'approved' && !viewOnly) {
      hideFormLoadingOverlay();
      showToast('Este relatório já foi aprovado pelo RH e não pode ser editado.', 'warning', 5000);
      return;
    }

    if (viewOnly) {
      if (existingReport?.status !== 'approved') {
        hideFormLoadingOverlay();
        showToast('Este relatório ainda não está concluído.', 'warning', 4500);
        return;
      }
    }

    const editPending =
      options.editPending === true ||
      (options.editPending !== false && existingReport?.status === 'pending_review');

    clearEdicaoState();
    if (editPending && existingReport?.status === 'pending_review') {
      trabalhoIdEmEdicao = servicoId;
      relatorioIdEmEdicao = existingReport.id || null;
    }

    resetFotoState(job, existingReport);

    let equipamentos = [];
    if (!viewOnly && job.clientId) {
      try {
        const { fetchClienteEquipamentos } = await import('./cliente-equipamentos-db.js');
        equipamentos = await fetchClienteEquipamentos(job.clientId);
      } catch (err) {
        console.warn('[Form] Equipamentos do cliente:', err);
      }
    }

    const overlay = document.createElement('div');
    overlay.id = 'form-overlay';
    overlay.className = 'form-overlay form-overlay--tech';
    overlay.innerHTML = await buildFormHTML(job, client, tech, service, existingReport, {
      viewOnly,
      equipamentos,
      servicoVisitMode,
    });
    hideFormLoadingOverlay();
    document.body.appendChild(overlay);
    syncBodyScrollLock();
    overlay.__keyboardCleanup = bindFormKeyboardInsets(overlay);

    requestAnimationFrame(() => overlay.classList.add('show'));
    if (viewOnly) overlay.classList.add('form-overlay--readonly');

    if (!viewOnly) {
      markOpenReportForm({
        kind: 'servico',
        servicoId,
        serviceType,
        reportId: existingReport?.id || resolvedReportId || undefined,
        editPending: editPending === true,
      });
      void acquireFormScreenWakeLock();
    }

    bindFormEvents(overlay, job, client, tech, service, existingReport, {
      viewOnly,
      servicoVisitMode,
    });
    await bindFormFieldInteractions(overlay);

    if (!viewOnly && equipamentos.length) {
      bindEquipamentoFieldComboboxes(overlay, equipamentos, service);
    }

    if (resumeAfterLock) {
      showToast('Formulário reaberto após o bloqueio do tablet. O rascunho foi recuperado.', 'info', 5000);
    } else if (trabalhoIdEmEdicao) {
      showToast('Pode editar o relatório enquanto aguarda aprovação do RH.', 'info', 4000);
    } else if (existingReport?.status === 'draft' || existingReport?._localSavedAt) {
      showToast('Rascunho recuperado automaticamente da memória do tablet.', 'info', 4000);
    }
  } catch (err) {
    hideFormLoadingOverlay();
    captureError(err, { action: 'openServicoReportForm', servicoId, serviceType });
    showToast('Não foi possível abrir este relatório.', 'error', 7000);
    const stuck = document.getElementById('form-overlay');
    stuck?.__keyboardCleanup?.();
    stuck?.remove();
    void releaseFormScreenWakeLock();
  } finally {
    endFormOpen();
  }
}

function getFormValues(existingReport) {
  const data = existingReport?.data || {};
  return data.values || legacyToValues(data);
}

/** Compatibilidade com relatórios antigos em localStorage */
function legacyToValues(data) {
  const values = {};
  Object.assign(values, data.textFields || {});
  Object.assign(values, data.dropdowns || {});
  Object.entries(data.checklists || {}).forEach(([id, v]) => {
    values[id] = v === true ? 'Sim' : v === false ? 'Não' : v;
  });
  return values;
}

function renderLockedClientHiddenFields(client, values) {
  const nome = values.cliente || client?.Nome || client?.name || '';
  return `
    <input type="hidden" data-field-id="cliente" data-field-kind="text" value="${escapeHtml(nome)}">
    <input type="hidden" data-field-id="cliente_id" data-field-kind="text" value="${escapeHtml(nome)}">
  `;
}

function renderFotoPreviewHtml(url, label) {
  if (!url) {
    return `<div class="foto-antes-depois-placeholder" aria-hidden="true"><span>📷</span><span>${escapeHtml(label)}</span></div>`;
  }
  return `<img src="${escapeHtml(url)}" alt="${escapeHtml(label)}" class="foto-antes-depois-img" loading="lazy">`;
}

async function buildFormHTML(job, client, tech, service, existingReport, options = {}) {
  await preloadFormFieldModules(service);
  const viewOnly = options.viewOnly === true;
  const servicoVisitMode = options.servicoVisitMode === true;
  const saved = getFormValues(existingReport);
  const formContext = {
    tech,
    client,
    job,
    service,
    selectedClientId: client?.id || job?.clientId || '',
    lockClient: true,
  };
  const prefill = buildFormPrefill(service, job, null, formContext);
  let values = mergeFormValues(saved, prefill, service);
  if (service?.id === 'manutencao_baterias_grandes') {
    const { migrateLegacyBatteryRows, GRANDES_BATTERY_FIELD_ID } =
      await import('./views/relatorio-grandes.js');
    values[GRANDES_BATTERY_FIELD_ID] = migrateLegacyBatteryRows(values);
  }
  if (service?.id === 'manutencao_preventiva_empilhadores') {
    const {
      migrateLegacyEmpilhadoresMaquinas,
      EMPILHADORES_MAQUINAS_FIELD_ID,
      flattenEmpilhadoresValues,
    } = await import('./views/relatorio-empilhadores-maquinas.js');
    values[EMPILHADORES_MAQUINAS_FIELD_ID] = migrateLegacyEmpilhadoresMaquinas(values);
    values = flattenEmpilhadoresValues(values, 0);
  }
  const equipamentos = options.equipamentos || [];
  const equipmentPrefill = buildEquipmentFormPrefill(service, job, equipamentos, values);
  values = mergeFormValues(values, equipmentPrefill, service);
  const official = isOfficialTemplate(service);
  const clientHeader = renderJobClientHeader(client);
  const lockedClientFields = renderLockedClientHiddenFields(client, values);
  const formTitle = getServiceFormTitle(service);
  const tabsNav = service ? renderReportFormTabsNav(service) : '';
  const fieldsGeral = service ? renderReportFields(service, values, formContext, { tab: 'geral' }) : '';
  const fieldsFinalizacao = service ? renderReportFields(service, values, formContext, { tab: 'finalizacao' }) : '';
  const deslocacaoIntroHtml = official ? renderDeslocacaoIntroBlock(values, formContext) : '';

  const rejectionNote = job.rejectionNote || existingReport?.rejectionNote || '';
  const isRejected =
    job.status === 'rejected' ||
    existingReport?.status === 'rejected';

  const rejectionBanner = isRejected && rejectionNote ? `
    <div class="rejection-banner rejection-banner--prominent">
      ${msIconHtml('warning', 'rejection-icon')}
      <div>
        <strong>Relatório rejeitado pelo RH — corrija e volte a submeter</strong>
        <p class="rejection-banner-note">${escapeHtml(rejectionNote)}</p>
      </div>
    </div>
  ` : isRejected ? `
    <div class="rejection-banner rejection-banner--prominent">
      ${msIconHtml('warning', 'rejection-icon')}
      <div>
        <strong>Relatório rejeitado pelo RH</strong>
        <p class="rejection-banner-note">Corrija os dados e volte a submeter. Contacte o escritório se precisar de detalhe.</p>
      </div>
    </div>
  ` : '';

  const editPendingBanner = trabalhoIdEmEdicao ? `
    <div class="edit-pending-banner">
      ${msIconHtml('pencil', 'edit-pending-banner-icon')}
      <div>
        <strong>Edição de relatório pendente</strong>
        <p>As alterações substituem a submissão anterior. As fotos existentes mantêm-se se não tirar novas.${
          servicoVisitMode
            ? ' As assinaturas mantêm-se da visita — use <strong>Concluir visita</strong> se precisar de as alterar.'
            : ''
        }</p>
      </div>
    </div>
  ` : '';

  const readonlyBanner = viewOnly ? `
    <div class="form-readonly-banner" role="status">
      ${msIconHtml('eye', 'form-readonly-banner__icon')}
      <div>
        <strong>Modo visualização</strong>
        <p>Relatório concluído — apenas leitura. Use «Pré-visualizar Relatório» para ver o PDF.</p>
      </div>
    </div>
  ` : '';

  const antesUrl = fotoDisplayUrl(fotoAntesState);
  const depoisUrl = fotoDisplayUrl(fotoDepoisState);

  const isMovimentoForm = isMovimentoMaterialClienteService(service);
  const fotoHint = isMovimentoForm
    ? 'Fotografe o material ou equipamento na recolha/entrega. Pode anexar uma ou duas fotos, ou nenhuma.'
    : 'Pode anexar só Antes, só Depois, as duas ou nenhuma.';

  const fotoSection = `
    <section class="form-section form-section--final form-section-card">
      <h3 class="section-title">Fotos do Trabalho <span class="text-muted section-title-hint">(opcional)</span></h3>
      <p class="text-muted foto-antes-depois-hint">${fotoHint}</p>
      <div class="foto-antes-depois-grid">
        <div class="foto-antes-depois-card">
          <span class="foto-antes-depois-label">Foto Antes</span>
          <div class="foto-antes-depois-preview" id="foto-antes-preview">${renderFotoPreviewHtml(antesUrl, 'Antes')}</div>
          <input type="file" id="foto-antes-input" class="foto-antes-depois-input" accept="image/*" capture="environment" hidden>
          <label for="foto-antes-input" class="btn-foto">📷 Tirar Foto</label>
          <button type="button" class="btn-ghost btn-sm foto-antes-depois-clear" data-clear-foto="antes" ${antesUrl ? '' : 'hidden'}>Remover</button>
        </div>
        <div class="foto-antes-depois-card">
          <span class="foto-antes-depois-label">Foto Depois</span>
          <div class="foto-antes-depois-preview" id="foto-depois-preview">${renderFotoPreviewHtml(depoisUrl, 'Depois')}</div>
          <input type="file" id="foto-depois-input" class="foto-antes-depois-input" accept="image/*" capture="environment" hidden>
          <label for="foto-depois-input" class="btn-foto">📷 Tirar Foto</label>
          <button type="button" class="btn-ghost btn-sm foto-antes-depois-clear" data-clear-foto="depois" ${depoisUrl ? '' : 'hidden'}>Remover</button>
        </div>
      </div>
    </section>
    ${
      servicoVisitMode
        ? `<section class="form-section form-section--final form-section-card">
      <div class="servico-visit-signatures-hint" role="status">
        <strong>Assinaturas no fim da visita</strong>
        <p class="text-muted" style="margin:0.35rem 0 0">Conclua cada relatório aqui e use <strong>Assinar e concluir visita</strong> no ecrã da visita. As assinaturas guardam-se automaticamente enquanto desenha.</p>
      </div>
    </section>`
        : `<section class="form-section form-section--final form-section-card">
      <h3 class="section-title">Assinaturas Digitais <span class="text-muted section-title-hint">(opcional)</span></h3>
      <p class="text-muted foto-antes-depois-hint">Pode concluir o relatório com ou sem assinaturas do técnico e do cliente.</p>
      <div class="signatures-grid">
        ${createSignatureBlock('Assinatura do Técnico', 'technician')}
        ${createSignatureBlock('Assinatura do Cliente', 'client')}
      </div>
    </section>`
    }`;

  const isDl50Form = service?.id === 'inspecao_dl50_2005';
  const isCarregadorForm = service?.id === 'reparacao_carregador';
  const isCorretivaForm = service?.id === 'manutencao_corretiva_maquinas';
  const isGrandesForm = service?.id === 'manutencao_baterias_grandes';
  const isRavBateriaForm = isBatteryService(service);
  const isFolhaAvariasForm = service?.id === 'folha_intervencao_avarias';
  const isEmpilhadoresForm = service?.id === 'manutencao_preventiva_empilhadores';
  const finalizacaoPanelBody = `
              <section class="form-section report-fields-section">
                <div class="report-fields">${fieldsFinalizacao}</div>
              </section>
              ${fotoSection}`;
  const finalizacaoShellClass = isDl50Form
    ? 'dl50-closing-shell'
    : isCarregadorForm
      ? 'carregador-closing-shell'
      : isCorretivaForm
        ? 'corretiva-closing-shell'
        : isGrandesForm
          ? 'grandes-closing-shell'
          : isRavBateriaForm
            ? 'rav-closing-shell'
            : isFolhaAvariasForm
              ? 'folha-closing-shell'
              : isMovimentoForm
                ? 'folha-closing-shell'
                : '';

  return `
    <div class="form-workspace form-workspace--report${isCarregadorForm ? ' form-workspace--carregador' : ''}${isCorretivaForm ? ' form-workspace--corretiva' : ''}${isGrandesForm ? ' form-workspace--grandes' : ''}${isRavBateriaForm ? ' form-workspace--rav-bateria' : ''}${isFolhaAvariasForm ? ' form-workspace--folha-avarias' : ''}${isEmpilhadoresForm ? ' form-workspace--empilhadores' : ''}${isMovimentoForm ? ' form-workspace--movimento' : ''}">
      ${isEmpilhadoresForm ? '<input type="hidden" data-empilhadores-maquinas-store data-field-id="maquinas" value="">' : ''}
      <div class="form-panel form-panel--premium glass-card">
        <div class="form-panel-header form-panel-header--minimal">
          <button type="button" class="btn-ghost" id="close-form">&larr; Voltar</button>
          <div class="form-tech-status-bar">
            <div class="form-offline-chip form-offline-chip--online" id="form-offline-chip" aria-live="polite">Online</div>
            <div class="form-progress" id="form-progress-wrap">
              <span class="form-progress__label" id="form-progress-label">Dados · 1/3</span>
              <div class="form-progress__track" aria-hidden="true"><div class="form-progress__fill" id="form-progress-fill"></div></div>
            </div>
          </div>
          <span id="form-autosave-status" class="form-autosave-status" hidden aria-live="polite"></span>
        </div>

        ${tabsNav}

        <div class="form-panel-body">
          ${rejectionBanner}
          ${editPendingBanner}
          ${readonlyBanner}

          <div class="report-tab-panels">
            <div class="report-tab-panel is-active" data-report-panel="geral" id="report-panel-geral" role="tabpanel" aria-labelledby="report-tab-geral">
              <div class="form-section-card form-section-card--intro">
                ${clientHeader}
                ${lockedClientFields}
                <h2 class="form-report-title">${serviceIconHtml(service, 'form-report-title__icon')} ${escapeHtml(formTitle)}</h2>
                <div class="form-fixed-header glass-card-inner ${official ? 'form-fixed-header--compact' : ''}">
                  ${official ? '<p class="form-intro-block-label">Dados da Intervenção</p>' : ''}
                  <div class="header-grid ${official ? 'header-grid--intervention' : ''}">
                    <div class="header-field"><span class="hf-label">Data do Serviço</span><span class="hf-value">${formatDateLong(job.date)}</span></div>
                    <div class="header-field"><span class="hf-label">Técnico</span><span class="hf-value">${escapeHtml(tech.name)}</span></div>
                    ${deslocacaoIntroHtml ? `<div class="form-intro-deslocacao">${deslocacaoIntroHtml}</div>` : ''}
                  </div>
                </div>
              </div>
              <section class="form-section report-fields-section">
                ${official ? '' : '<h3 class="section-title">Dados do Relatório</h3>'}
                <div class="report-fields">${fieldsGeral}</div>
              </section>
            </div>

            <div class="report-tab-panel" data-report-panel="checklist" id="report-panel-checklist" role="tabpanel" aria-labelledby="report-tab-checklist" hidden>
              <section class="form-section report-fields-section report-fields-section--checklist">
                <div class="report-fields" data-lazy-checklist="true"></div>
              </section>
            </div>

            <div class="report-tab-panel" data-report-panel="finalizacao" id="report-panel-finalizacao" role="tabpanel" aria-labelledby="report-tab-finalizacao" hidden>
              ${finalizacaoShellClass ? `<div class="${finalizacaoShellClass}">${finalizacaoPanelBody}</div>` : finalizacaoPanelBody}
            </div>
          </div>
        </div>

        <div class="form-panel-footer form-panel-footer--stacked form-panel-footer--sticky">
          ${viewOnly ? `
          <div class="form-panel-footer-row">
            <button type="button" class="btn-primary btn-touch" id="btn-view-pdf-full">Ver PDF</button>
          </div>` : `
          <button type="button" class="btn-outline btn-touch btn-preview" id="btn-preview-pdf">
            ${msIconHtml('eye', 'btn-preview-icon')}
            Pré-visualizar PDF
          </button>
          <div class="form-panel-footer-row form-panel-footer-row--primary">
            <button type="button" class="btn-secondary btn-touch" id="btn-save-draft">${
              servicoVisitMode ? 'Guardar' : 'Guardar'
            }</button>
            <button type="button" class="btn-primary btn-touch" id="btn-submit-report">Concluir</button>
          </div>
          <p class="form-footer-hint text-muted">${
            servicoVisitMode
              ? 'Guardar = continua depois. Concluir = marca este relatório pronto; assine a visita no ecrã da visita.'
              : 'Guardar = fica em aberto neste tablet. Concluir = envia para aprovação do RH.'
          }</p>`}
        </div>
      </div>
    </div>
  `;
}

function resolveFormSignatures(existingReport) {
  return resolveReportSignatures(signaturePads, existingReport?.data?.signatures || {});
}

function accumulateVisitDates(values, existingReport) {
  const today = new Date().toISOString().split('T')[0];
  let dates = [];

  const prev =
    values[VISIT_DATES_FIELD_ID] ??
    existingReport?.data?.values?.[VISIT_DATES_FIELD_ID] ??
    existingReport?.data?.[VISIT_DATES_FIELD_ID];

  if (Array.isArray(prev)) dates = [...prev];
  else if (typeof prev === 'string' && prev.trim()) {
    dates = prev.split(/[,;|]/).map((s) => s.trim()).filter(Boolean);
  }

  if (!dates.includes(today)) dates.push(today);

  const visitas = Number(values[VISITAS_FIELD_ID] ?? values.visitas ?? 1);
  if (Number.isFinite(visitas) && visitas >= 1 && dates.length > visitas) {
    dates = dates.slice(-visitas);
  }

  values[VISIT_DATES_FIELD_ID] = dates;
  return values;
}

/**
 * @param {object} [options]
 * @param {boolean} [options.skipSignatures] — auto-save enquanto escreve (evita toDataURL pesado)
 */
function buildReportFromForm(overlay, job, existingReport, signaturePads, reportId, options = {}) {
  const values = collectReportValues(overlay);
  Object.assign(values, normalizeVisitasForService(job.serviceType, values));
  accumulateVisitDates(values, existingReport);
  const editingPending = isEdicaoPendenteAtiva(job.servicoId || job.id);
  const servicoId = job.servicoId || existingReport?.servicoId || '';
  const skipSignatures = options.skipSignatures === true;
  const signatures = servicoId
    ? existingReport?.data?.signatures || {}
    : skipSignatures
      ? existingReport?.data?.signatures || {}
      : resolveFormSignatures(existingReport);
  return {
    id: relatorioIdEmEdicao || reportId || existingReport?.id || null,
    jobId: servicoId ? existingReport?.jobId || '' : job.id,
    servicoId: servicoId || job.id,
    technicianId:
      getSession()?.technicianId ||
      getPrimaryTechnicianForJob(job)?.id ||
      job.technicianId,
    clientId: job.clientId,
    forkliftSerial: job.forkliftSerial,
    serviceType: job.serviceType,
    status: editingPending ? 'pending_review' : existingReport?.status || 'draft',
    submittedAt: existingReport?.submittedAt || new Date().toISOString(),
    data: {
      values,
      signatures,
      /* Preservar conclusão do técnico — o auto-save não pode limpar este flag. */
      ...(existingReport?.data?.technicianCompleted === true
        ? { technicianCompleted: true }
        : {}),
      ...(() => {
        const antes = fotoPersistPayload(fotoAntesState);
        const depois = fotoPersistPayload(fotoDepoisState);
        return {
          fotoAntesUrl: antes.url,
          fotoAntesBase64: antes.base64,
          fotoAntesFile: antes.file || null,
          fotoDepoisUrl: depois.url,
          fotoDepoisBase64: depois.base64,
          fotoDepoisFile: depois.file || null,
        };
      })(),
    },
    rejectionNote: null,
  };
}

function updateFormProgress(overlay, service, activeTabId) {
  const tabs = analyzeReportFormTabs(service);
  const order = ['geral', 'checklist', 'finalizacao'].filter((id) => tabs[id]);
  const idx = Math.max(0, order.indexOf(activeTabId));
  const total = order.length || 1;
  const labels = { geral: 'Dados', checklist: 'Checklist', finalizacao: 'Finalização' };
  const label = overlay.querySelector('#form-progress-label');
  const fill = overlay.querySelector('#form-progress-fill');
  if (label) {
    label.textContent = `${labels[activeTabId] || 'Secção'} · ${idx + 1}/${total}`;
  }
  if (fill) fill.style.width = `${((idx + 1) / total) * 100}%`;
}

function updateFormOfflineChip(overlay) {
  const chip = overlay.querySelector('#form-offline-chip');
  if (!chip) return;
  const offline = !canReachServer() || isOffline();
  chip.hidden = false;
  chip.classList.toggle('form-offline-chip--online', !offline);
  chip.classList.toggle('form-offline-chip--offline', offline);
  chip.textContent = offline
    ? 'Offline — guardado neste tablet (envia com rede)'
    : 'Online — pode Guardar ou Concluir';
}

function bindFormOfflineStatus(overlay) {
  updateFormOfflineChip(overlay);
  const refresh = () => updateFormOfflineChip(overlay);
  window.addEventListener('online', refresh);
  window.addEventListener('offline', refresh);
  overlay.__offlineCleanup = () => {
    window.removeEventListener('online', refresh);
    window.removeEventListener('offline', refresh);
  };
}

function updateFotoPreview(overlay, which) {
  const state = which === 'antes' ? fotoAntesState : fotoDepoisState;
  const preview = overlay.querySelector(`#foto-${which}-preview`);
  const clearBtn = overlay.querySelector(`[data-clear-foto="${which}"]`);
  const url = fotoDisplayUrl(state);
  if (preview) {
    preview.innerHTML = renderFotoPreviewHtml(url, which === 'antes' ? 'Antes' : 'Depois');
  }
  if (clearBtn) clearBtn.hidden = !url;
}

function bindFotoInputs(overlay) {
  const bindOne = (which) => {
    const input = overlay.querySelector(`#foto-${which}-input`);
    const state = which === 'antes' ? fotoAntesState : fotoDepoisState;

    input?.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      if (!file.type.startsWith('image/')) {
        showToast('Selecione um ficheiro de imagem.', 'error');
        input.value = '';
        return;
      }

      formAutosave?.beginPhotoProcessing?.();

      if (state.previewUrl?.startsWith('blob:')) {
        URL.revokeObjectURL(state.previewUrl);
      }
      state.cleared = false;

      try {
        const compressed = await compressImageFile(file, { filename: which });
        state.file = compressed.file;
        state.base64 = compressed.dataUrl;
        state.previewUrl = URL.createObjectURL(compressed.file);
        updateFotoPreview(overlay, which);
        showToast(`Foto ${which === 'antes' ? 'Antes' : 'Depois'} guardada`, 'success', 2500);
      } catch (err) {
        console.error('[Form] Foto compressão:', err);
        try {
          const fallback = await readFileAsDataUrl(file);
          state.file = file;
          state.base64 = fallback;
          state.previewUrl = URL.createObjectURL(file);
          updateFotoPreview(overlay, which);
          showToast(`Foto ${which === 'antes' ? 'Antes' : 'Depois'} guardada`, 'success', 2500);
        } catch (fallbackErr) {
          console.error('[Form] Foto base64:', fallbackErr);
          state.file = null;
          state.base64 = null;
          state.previewUrl = null;
          showToast('Não foi possível processar a imagem.', 'error');
        }
      } finally {
        formAutosave?.endPhotoProcessingAndSave?.();
      }
    });
  };

  bindOne('antes');
  bindOne('depois');

  overlay.querySelectorAll('[data-clear-foto]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const which = btn.dataset.clearFoto;
      const state = which === 'antes' ? fotoAntesState : fotoDepoisState;
      if (state.previewUrl?.startsWith('blob:')) {
        URL.revokeObjectURL(state.previewUrl);
      }
      state.file = null;
      state.previewUrl = null;
      state.base64 = null;
      state.cleared = true;
      const input = overlay.querySelector(`#foto-${which}-input`);
      if (input) input.value = '';
      updateFotoPreview(overlay, which);
      void formAutosave?.flush?.();
    });
  });
}

async function persistOptionalJobFotos(jobId, overlay = null, { abortOnError = false } = {}) {
  const hasFotoWork =
    fotoAntesState.file ||
    fotoDepoisState.file ||
    fotoAntesState.cleared ||
    fotoDepoisState.cleared;
  if (!hasFotoWork) {
    return {
      fotoAntes: fotoAntesState.cleared ? null : fotoAntesState.remoteUrl || null,
      fotoDepois: fotoDepoisState.cleared ? null : fotoDepoisState.remoteUrl || null,
    };
  }
  try {
    const result = await persistJobFotos(jobId);
    if (overlay) {
      updateFotoPreview(overlay, 'antes');
      updateFotoPreview(overlay, 'depois');
    }
    return result;
  } catch (err) {
    console.error('[Form] Upload fotos (opcional):', err);
    showToast(
      abortOnError
        ? 'Não foi possível guardar as fotos. O relatório não foi enviado — tente outra vez.'
        : 'Não foi possível guardar as fotos — pode concluir o relatório na mesma.',
      abortOnError ? 'error' : 'warning',
      7000,
    );
    if (abortOnError) {
      err.alreadyToasted = true;
      throw err;
    }
    return {
      fotoAntes: fotoAntesState.remoteUrl || null,
      fotoDepois: fotoDepoisState.remoteUrl || null,
    };
  }
}

/** Fotos da visita (serviço) — ficam no relatório, não na tabela trabalhos. */
async function persistServicoVisitFotos(report, overlay = null) {
  let data = await attachOfflineFotosToReportData(report.data || {}, {
    antesFile: fotoAntesState.file,
    depoisFile: fotoDepoisState.file,
    fotoAntesUrl: fotoDisplayUrl(fotoAntesState),
    fotoDepoisUrl: fotoDisplayUrl(fotoDepoisState),
    clearAntes: fotoAntesState.cleared,
    clearDepois: fotoDepoisState.cleared,
  });
  if (canReachServer()) {
    const withFotos = await uploadPendingFotosFromReport({ ...report, data });
    data = withFotos.data;
  }
  if (overlay) {
    updateFotoPreview(overlay, 'antes');
    updateFotoPreview(overlay, 'depois');
  }
  return data;
}

async function persistJobFotos(jobId) {
  const result = await syncJobFotosAntesDepois(jobId, {
    antesFile: fotoAntesState.file,
    depoisFile: fotoDepoisState.file,
    fotoAntesUrl: fotoAntesState.remoteUrl,
    fotoDepoisUrl: fotoDepoisState.remoteUrl,
    clearAntes: fotoAntesState.cleared,
    clearDepois: fotoDepoisState.cleared,
  });

  if (result.fotoAntes) {
    fotoAntesState.remoteUrl = result.fotoAntes;
    fotoAntesState.file = null;
    fotoAntesState.cleared = false;
  } else if (fotoAntesState.cleared) {
    fotoAntesState.remoteUrl = null;
  }

  if (result.fotoDepois) {
    fotoDepoisState.remoteUrl = result.fotoDepois;
    fotoDepoisState.file = null;
    fotoDepoisState.cleared = false;
  } else if (fotoDepoisState.cleared) {
    fotoDepoisState.remoteUrl = null;
  }

  return result;
}

let signaturesRestoredFromReport = false;

function restoreSignaturesFromReport(existingReport) {
  if (signaturesRestoredFromReport) return;
  const sig = existingReport?.data?.signatures;
  if (!sig?.technicianData && !sig?.clientData) return;
  refreshSignaturePads(signaturePads);
  signaturePads.technician?.loadFromDataURL(sig.technicianData);
  signaturePads.client?.loadFromDataURL(sig.clientData);
  signaturesRestoredFromReport = true;
}

function ensureSignaturePadsInitialized() {
  if (signaturePadsReady && signaturePads.technician) return;
  signaturePads = initSignaturePads(['technician', 'client'], () => {
    formAutosave?.markDirty();
  });
  signaturePadsReady = true;
  refreshSignaturePads(signaturePads);
  restoreSignaturesFromReport(existingReportRef);
}

async function rerenderEmpilhadoresChecklist(overlay, machineIndex) {
  const lazyContext = overlay.__lazyFormState;
  const panel = overlay.querySelector('[data-lazy-checklist="true"]');
  if (!panel || !lazyContext?.service) return;

  const {
    flushEmpilhadoresChecklistToStore,
    migrateLegacyEmpilhadoresMaquinas,
    EMPILHADORES_MAQUINAS_FIELD_ID,
  } = await import('./views/relatorio-empilhadores-maquinas.js');

  flushEmpilhadoresChecklistToStore(overlay);
  const values = {
    ...lazyContext.values,
    ...collectReportValues(overlay),
  };
  values[EMPILHADORES_MAQUINAS_FIELD_ID] = migrateLegacyEmpilhadoresMaquinas(values);
  lazyContext.values = values;
  lazyContext.formContext = { ...lazyContext.formContext, activeMaquinaIndex: machineIndex };

  panel.innerHTML = renderReportFields(
    lazyContext.service,
    values,
    lazyContext.formContext,
    { tab: 'checklist' },
  );
  void bindFormFieldInteractions(overlay);
  await bindEmpilhadoresMaquinasInteractions(overlay);
}

async function handleEmpilhadoresRowChange(overlay) {
  formAutosave?.markDirty();
  const panel = overlay.querySelector('[data-lazy-checklist="true"]');
  if (panel?.dataset.lazyLoaded !== 'true') return;
  const { collectEmpilhadoresMaquinas, getActiveMaquinaIndex } =
    await import('./views/relatorio-empilhadores-maquinas.js');
  const maquinas = collectEmpilhadoresMaquinas(overlay);
  const idx = Math.min(getActiveMaquinaIndex(overlay), Math.max(0, maquinas.length - 1));
  await rerenderEmpilhadoresChecklist(overlay, idx);
}

async function bindEmpilhadoresMaquinasInteractions(overlay) {
  const { initEmpilhadoresMaquinasForm } = await import('./views/relatorio-empilhadores-maquinas.js');
  initEmpilhadoresMaquinasForm(overlay, {
    onRowChange: () => {
      void handleEmpilhadoresRowChange(overlay);
    },
    onMaquinaSelect: (index) => {
      void rerenderEmpilhadoresChecklist(overlay, index);
    },
  });
}

function onReportTabActivated(tabId, overlay) {
  void onReportTabActivatedAsync(tabId, overlay);
}

async function onReportTabActivatedAsync(tabId, overlay) {
  if (tabId === 'checklist' && overlay) {
    const lazyContext = overlay.__lazyFormState;
    const panel = overlay.querySelector('[data-lazy-checklist="true"]');
    if (panel && lazyContext) {
      const values = { ...lazyContext.values };
      if (lazyContext.service?.id === 'manutencao_preventiva_empilhadores') {
        const {
          seedEmpilhadoresStoreFromValues,
          flushEmpilhadoresChecklistToStore,
          collectEmpilhadoresMaquinas,
          getActiveMaquinaIndex,
          EMPILHADORES_MAQUINAS_FIELD_ID,
        } = await import('./views/relatorio-empilhadores-maquinas.js');
        seedEmpilhadoresStoreFromValues(overlay, values);
        flushEmpilhadoresChecklistToStore(overlay);
        values[EMPILHADORES_MAQUINAS_FIELD_ID] = collectEmpilhadoresMaquinas(overlay);
        lazyContext.values = values;
        const maquinas = values[EMPILHADORES_MAQUINAS_FIELD_ID] || [];
        const activeIdx = Math.min(
          getActiveMaquinaIndex(overlay),
          Math.max(0, maquinas.length - 1),
        );
        lazyContext.formContext = { ...lazyContext.formContext, activeMaquinaIndex: activeIdx };
        panel.innerHTML = renderReportFields(
          lazyContext.service,
          values,
          lazyContext.formContext,
          { tab: 'checklist' },
        );
        void bindFormFieldInteractions(overlay);
        await bindEmpilhadoresMaquinasInteractions(overlay);
        panel.dataset.lazyLoaded = 'true';
        resetReportFormScroll(overlay);
        return;
      }
      if (!panel.dataset.lazyLoaded) {
        panel.dataset.lazyLoaded = 'true';
        panel.innerHTML = renderReportFields(
          lazyContext.service,
          values,
          lazyContext.formContext,
          { tab: 'checklist' },
        );
        void bindFormFieldInteractions(overlay);
        resetReportFormScroll(overlay);
      }
    }
  }
  if (tabId === 'finalizacao' && overlay?.dataset?.servicoVisitMode !== '1') {
    ensureSignaturePadsInitialized();
    resetReportFormScroll(overlay);
  }
}

let existingReportRef = null;

function applyFormReadOnly(overlay) {
  overlay.querySelectorAll('input:not([type="hidden"]), textarea, select').forEach((el) => {
    el.disabled = true;
    if ('readOnly' in el) el.readOnly = true;
  });
  overlay.querySelectorAll('input[type="file"]').forEach((el) => {
    el.disabled = true;
  });
  overlay.querySelectorAll('.signature-canvas').forEach((canvas) => {
    canvas.style.pointerEvents = 'none';
  });
}

function bindFormEvents(overlay, job, client, tech, service, existingReport, options = {}) {
  const viewOnly = options.viewOnly === true;
  const servicoVisitMode = options.servicoVisitMode === true;
  if (servicoVisitMode) {
    overlay.dataset.servicoVisitMode = '1';
    overlay.dataset.servicoReturnId = job.servicoId || job.id || '';
  }
  const draftReportId = existingReport?.id || null;
  existingReportRef = existingReport;
  signaturesRestoredFromReport = false;
  signaturePadsReady = false;
  signaturePads = {};

  overlay.querySelector('#close-form').addEventListener('click', async () => {
    try {
      await formAutosave?.flush?.();
    } catch (err) {
      console.warn('[Form] Auto-save ao fechar:', err);
    }
    closeForm(overlay);
  });

  const savedValues = getFormValues(existingReport);
  const formContext = {
    tech,
    client,
    job,
    service,
    selectedClientId: client?.id || job?.clientId || '',
    lockClient: true,
  };
  overlay.__lazyFormState = {
    service,
    values: mergeFormValues(savedValues, buildFormPrefill(service, job, null, formContext), service),
    formContext,
  };
  if (service?.id === 'manutencao_preventiva_empilhadores') {
    void import('./views/relatorio-empilhadores-maquinas.js').then(
      ({ migrateLegacyEmpilhadoresMaquinas, EMPILHADORES_MAQUINAS_FIELD_ID, flattenEmpilhadoresValues }) => {
        const migrated = migrateLegacyEmpilhadoresMaquinas(overlay.__lazyFormState.values);
        overlay.__lazyFormState.values = flattenEmpilhadoresValues(
          { ...overlay.__lazyFormState.values, [EMPILHADORES_MAQUINAS_FIELD_ID]: migrated },
          0,
        );
      },
    );
  }

  bindReportFormTabs(overlay, {
    onTabActivate: (tabId) => {
      onReportTabActivated(tabId, overlay);
      updateFormProgress(overlay, service, tabId);
    },
  });

  updateFormProgress(overlay, service, 'geral');
  bindFormOfflineStatus(overlay);

  if (!viewOnly) {
    bindFotoInputs(overlay);
  }

  if (viewOnly) {
    applyFormReadOnly(overlay);
  } else {
    formAutosave = initReportFormAutosave({
      overlay,
      job,
      existingReport,
      buildReport: (opts = {}) =>
        buildReportFromForm(overlay, job, existingReport, signaturePads, draftReportId, opts),
    });
  }

  if (!viewOnly && service?.id === 'manutencao_baterias_grandes') {
    void import('./views/relatorio-grandes.js').then(
      ({ init: initGrandesBatteryTable, refreshGrandesMachineSelectsInOverlay }) => {
        initGrandesBatteryTable(overlay, {
          onRowChange: () => {
            formAutosave?.markDirty();
            refreshGrandesMachineSelectsInOverlay(overlay);
          },
        });
        refreshGrandesMachineSelectsInOverlay(overlay);
      },
    );
  }

  if (!viewOnly && service?.id === 'manutencao_preventiva_empilhadores') {
    void import('./views/relatorio-empilhadores-maquinas.js').then(
      async ({ seedEmpilhadoresStoreFromValues }) => {
        await bindEmpilhadoresMaquinasInteractions(overlay);
        seedEmpilhadoresStoreFromValues(overlay, overlay.__lazyFormState?.values || {});
      },
    );
  }

  if (!viewOnly) overlay.querySelector('#btn-save-draft')?.addEventListener('click', async () => {
    await formAutosave?.flush?.();
    const draftBtn = overlay.querySelector('#btn-save-draft');
    if (draftBtn) draftBtn.disabled = true;
    try {
      let report = buildReportFromForm(overlay, job, existingReport, signaturePads, draftReportId);
      report.status = 'draft';
      if (servicoVisitMode) {
        report.data = { ...(report.data || {}), technicianCompleted: false };
      }
      if (trabalhoIdEmEdicao) {
        clearEdicaoState();
      }

      if (!canReachServer()) {
        report.data = await attachOfflineFotosToReportData(report.data, {
          antesFile: fotoAntesState.file,
          depoisFile: fotoDepoisState.file,
          fotoAntesUrl: fotoDisplayUrl(fotoAntesState),
          fotoDepoisUrl: fotoDisplayUrl(fotoDepoisState),
          clearAntes: fotoAntesState.cleared,
          clearDepois: fotoDepoisState.cleared,
        });
        await saveReportDraft(report, { silent: servicoVisitMode });
        formAutosave?.destroy();
        formAutosave = null;
        closeForm(overlay);
        window.dispatchEvent(new CustomEvent('jobs-updated'));
        window.dispatchEvent(new CustomEvent('db-updated'));
        return;
      }

      if (servicoVisitMode) {
        report.data = await persistServicoVisitFotos(report, overlay);
      } else {
        const fotoResult = await persistOptionalJobFotos(job.id, overlay);
        report.data.fotoAntesUrl = fotoResult.fotoAntes || report.data.fotoAntesUrl || null;
        report.data.fotoDepoisUrl = fotoResult.fotoDepois || report.data.fotoDepoisUrl || null;
        await ensureFotoUrlsOnTrabalho(job.id, report.data.fotoAntesUrl, report.data.fotoDepoisUrl);
      }
      await saveReportDraft(report, { silent: servicoVisitMode });
      formAutosave?.destroy();
      formAutosave = null;
      closeForm(overlay);
      window.dispatchEvent(new CustomEvent('jobs-updated'));
      window.dispatchEvent(new CustomEvent('db-updated'));
    } catch (err) {
      console.error('[Form] Gravar rascunho:', err);
      showToast(err?.message || 'Não foi possível guardar o rascunho.', 'error', 7000);
    } finally {
      if (draftBtn) draftBtn.disabled = false;
    }
  });

  const openPdfPreview = async (btn) => {
    if (btn) btn.disabled = true;
    let previewModule;
    try {
      if (service?.id === 'manutencao_preventiva_empilhadores') {
        const { flushEmpilhadoresChecklistToStore } =
          await import('./views/relatorio-empilhadores-maquinas.js');
        flushEmpilhadoresChecklistToStore(overlay);
      }
      const report =
        viewOnly && existingReport
          ? existingReport
          : buildReportFromForm(overlay, job, existingReport, signaturePads, draftReportId);
      previewModule = await import('./pdf-preview.js');
      await previewModule.previewReportPDF(report);
    } catch (err) {
      console.error(err);
      showToast('Não foi possível gerar o PDF.', 'error', 6000);
    } finally {
      previewModule?.showPdfPreviewLoading?.(false);
      if (btn) btn.disabled = false;
    }
  };

  overlay.querySelector('#btn-preview-pdf')?.addEventListener('click', () => {
    void openPdfPreview(overlay.querySelector('#btn-preview-pdf'));
  });
  overlay.querySelector('#btn-view-pdf-full')?.addEventListener('click', () => {
    void openPdfPreview(overlay.querySelector('#btn-view-pdf-full'));
  });

  if (!viewOnly) overlay.querySelector('#btn-submit-report')?.addEventListener('click', async () => {
    if (!servicoVisitMode) {
      ensureSignaturePadsInitialized();
      if (padHasSignature(signaturePads?.technician)) {
        commitSignatureSnapshot(signaturePads.technician);
      }
      if (padHasSignature(signaturePads?.client)) {
        commitSignatureSnapshot(signaturePads.client);
      }
    }

    await formAutosave?.flush?.();

    const submitBtn = overlay.querySelector('#btn-submit-report');
    if (submitBtn) submitBtn.disabled = true;

    try {
      let report = buildReportFromForm(overlay, job, existingReport, signaturePads, draftReportId);
      if (relatorioIdEmEdicao) report.id = relatorioIdEmEdicao;
      else if (existingReport?.id) report.id = existingReport.id;

      if (servicoVisitMode) {
        const warnings = collectSubmitWarnings({
          report,
          service,
          signaturePads: {},
          hasFotoAntes: Boolean(fotoDisplayUrl(fotoAntesState)),
          hasFotoDepois: Boolean(fotoDisplayUrl(fotoDepoisState)),
          skipSignatureWarnings: true,
        });
        if (!confirmSubmitWarnings(warnings)) {
          if (submitBtn) submitBtn.disabled = false;
          return;
        }

        /* Parar auto-save já — senão uma gravação em curso apaga technicianCompleted. */
        formAutosave?.destroy();
        formAutosave = null;

        if (!canReachServer()) {
          report.data = {
            ...(await attachOfflineFotosToReportData(report.data, {
              antesFile: fotoAntesState.file,
              depoisFile: fotoDepoisState.file,
              fotoAntesUrl: fotoDisplayUrl(fotoAntesState),
              fotoDepoisUrl: fotoDisplayUrl(fotoDepoisState),
              clearAntes: fotoAntesState.cleared,
              clearDepois: fotoDepoisState.cleared,
            })),
            technicianCompleted: true,
          };
          await saveReportDraft(report, { silent: true });
          closeForm(overlay);
          window.dispatchEvent(new CustomEvent('db-updated'));
          return;
        }

        report.data = {
          ...(await persistServicoVisitFotos(report, overlay)),
          technicianCompleted: true,
        };
        await saveReportDraft(report, { silent: true });
        closeForm(overlay);
        window.dispatchEvent(new CustomEvent('db-updated'));
        return;
      }

      const warnings = collectSubmitWarnings({
        report,
        service,
        signaturePads,
        hasFotoAntes: Boolean(fotoDisplayUrl(fotoAntesState)),
        hasFotoDepois: Boolean(fotoDisplayUrl(fotoDepoisState)),
      });
      if (!confirmSubmitWarnings(warnings)) {
        if (submitBtn) submitBtn.disabled = false;
        return;
      }

      formAutosave?.destroy();
      formAutosave = null;

      const isCorrection = isEdicaoPendenteAtiva(job.id);
      const online = canReachServer();

      if (!online) {
        report.data = await attachOfflineFotosToReportData(report.data, {
          antesFile: fotoAntesState.file,
          depoisFile: fotoDepoisState.file,
          fotoAntesUrl: fotoDisplayUrl(fotoAntesState),
          fotoDepoisUrl: fotoDisplayUrl(fotoDepoisState),
          clearAntes: fotoAntesState.cleared,
          clearDepois: fotoDepoisState.cleared,
        });
        const result = await submitReport(report, { isCorrection });
        if (result?.queued) {
          clearEdicaoState();
          closeForm(overlay);
          window.dispatchEvent(new CustomEvent('jobs-updated'));
          window.dispatchEvent(new CustomEvent('db-updated'));
          window.dispatchEvent(new CustomEvent('trabalhos-pendentes-changed'));
        }
        return;
      }

      const fotoResult = await persistOptionalJobFotos(job.id, overlay, { abortOnError: true });
      report.data.fotoAntesUrl =
        fotoResult.fotoAntes || report.data.fotoAntesUrl || fotoAntesState.remoteUrl || null;
      report.data.fotoDepoisUrl =
        fotoResult.fotoDepois || report.data.fotoDepoisUrl || fotoDepoisState.remoteUrl || null;
      await ensureFotoUrlsOnTrabalho(job.id, report.data.fotoAntesUrl, report.data.fotoDepoisUrl);

      const result = await submitReport(report, { isCorrection });
      if (result && !result.queued) {
        clearEdicaoState();
        closeForm(overlay);
        window.dispatchEvent(new CustomEvent('jobs-updated'));
        window.dispatchEvent(new CustomEvent('db-updated'));
      } else if (result?.queued) {
        clearEdicaoState();
        closeForm(overlay);
        window.dispatchEvent(new CustomEvent('jobs-updated'));
        window.dispatchEvent(new CustomEvent('db-updated'));
        window.dispatchEvent(new CustomEvent('trabalhos-pendentes-changed'));
      }
    } catch (err) {
      console.error('[Form] Submeter relatório:', err);
      if (!err?.alreadyToasted) {
        showToast(err?.message || 'Não foi possível enviar o relatório.', 'error', 7000);
      }
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });
}

/**
 * Reabre o formulário que estava aberto quando o tablet bloqueou / a página recarregou.
 * @returns {Promise<boolean>} true se tentou reabrir
 */
export async function tryResumeOpenReportForm() {
  if (document.getElementById('form-overlay')?.classList.contains('show')) {
    return false;
  }
  if (formOpenInFlight) return false;
  const intent = peekOpenReportFormIntent();
  if (!intent) return false;

  try {
    if (intent.kind === 'job' && intent.jobId) {
      await openJobForm(intent.jobId, {
        editPending: intent.editPending === true,
        resumeAfterLock: true,
      });
      return Boolean(document.getElementById('form-overlay')?.classList.contains('show'));
    }
    if (intent.kind === 'servico' && intent.servicoId && intent.serviceType) {
      await openServicoReportForm(intent.servicoId, {
        serviceType: intent.serviceType,
        reportId: intent.reportId,
        editPending: intent.editPending === true,
        resumeAfterLock: true,
      });
      return Boolean(document.getElementById('form-overlay')?.classList.contains('show'));
    }
  } catch (err) {
    console.warn('[Form] Reabrir após bloqueio do tablet:', err);
    /* Mantém o marcador para nova tentativa (ex.: rede fraca). */
  }
  return false;
}

function closeForm(overlay) {
  const servicoReturnId = overlay?.dataset?.servicoReturnId || '';
  overlay?.__offlineCleanup?.();
  overlay?.__keyboardCleanup?.();
  clearEdicaoState();
  clearOpenReportForm();
  void releaseFormScreenWakeLock();
  existingReportRef = null;
  signaturesRestoredFromReport = false;
  signaturePadsReady = false;
  signaturePads = {};
  formAutosave?.destroy();
  formAutosave = null;
  if (fotoAntesState.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(fotoAntesState.previewUrl);
  if (fotoDepoisState.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(fotoDepoisState.previewUrl);
  overlay.classList.remove('show');
  setTimeout(() => {
    overlay.remove();
    syncBodyScrollLock();
  }, 300);
  syncBodyScrollLock();
  if (servicoReturnId) {
    setTimeout(() => {
      import('./tech-servico-panel.js')
        .then(({ openTechServicoDetail }) => openTechServicoDetail(servicoReturnId))
        .catch((err) => console.warn('[Form] Voltar à visita:', err));
    }, 320);
  }
}
