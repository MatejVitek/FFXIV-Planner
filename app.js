/**
 * Checklist & Route Viewer - Client App with Secret GitHub Gist Two-Way Sync
 */

const STORAGE_LAST_PLAN_KEY = 'checklist_viewer_last_plan_id';
const STORAGE_BUNDLE_CACHE_KEY = 'checklist_viewer_bundle_cache';
const STORAGE_GIST_ID_KEY = 'checklist_viewer_gist_id';
const STORAGE_GIST_TOKEN_KEY = 'checklist_viewer_gist_token';
const GIST_FILENAME = 'checklist-sync-store.json';

let bundleData = { index: { latestPlanId: null, plans: [] }, plans: {} };
let currentPlan = null;
let pushTimeout = null;
let pendingDeletePlanId = null;
let pendingResetPlanId = null;

function getSubItemText(item) {
  return typeof item === 'string' ? item : String(item?.text ?? '');
}

function getSubItemChildren(item) {
  if (typeof item === 'object' && item !== null && Array.isArray(item.subItems) && item.subItems.length > 0) {
    return item.subItems;
  }
  return null;
}

function collectSubItemsText(items) {
  if (!Array.isArray(items)) return '';
  return items
    .map((it) => {
      const children = getSubItemChildren(it);
      return children ? `${getSubItemText(it)} ${collectSubItemsText(children)}` : getSubItemText(it);
    })
    .join(' ');
}

function isSubItemDone(parent, idx) {
  const item = parent.subItems[idx];
  const children = getSubItemChildren(item);
  if (children) {
    return children.every((_, cIdx) => isSubItemDone(item, cIdx));
  }
  if (typeof item === 'object' && item !== null && typeof item.completed === 'boolean') {
    return item.completed;
  }
  if (Array.isArray(parent.subItemsCompleted) && typeof parent.subItemsCompleted[idx] === 'boolean') {
    return parent.subItemsCompleted[idx];
  }
  return Boolean(parent.completed);
}

function ensureSubItemsState(parent) {
  const subs = Array.isArray(parent.subItems) ? parent.subItems : [];
  if (subs.length === 0) return [];
  const hasObjects = subs.some((it) => typeof it === 'object' && it !== null);
  const states = subs.map((it, idx) => {
    const children = getSubItemChildren(it);
    if (children) {
      const childStates = ensureSubItemsState(it);
      const allChildrenDone = childStates.every(Boolean);
      it.completed = allChildrenDone;
      return allChildrenDone;
    }
    if (typeof it === 'object' && it !== null) {
      if (typeof it.completed !== 'boolean') {
        it.completed =
          Array.isArray(parent.subItemsCompleted) && typeof parent.subItemsCompleted[idx] === 'boolean'
            ? parent.subItemsCompleted[idx]
            : Boolean(parent.completed);
      }
      return it.completed;
    }
    if (Array.isArray(parent.subItemsCompleted) && typeof parent.subItemsCompleted[idx] === 'boolean') {
      return parent.subItemsCompleted[idx];
    }
    return Boolean(parent.completed);
  });
  if (!hasObjects || Array.isArray(parent.subItemsCompleted)) {
    parent.subItemsCompleted = states;
  }
  return states;
}

function countLeafProgress(parent) {
  const subs = Array.isArray(parent.subItems) ? parent.subItems : [];
  let done = 0;
  let total = 0;
  for (let i = 0; i < subs.length; i++) {
    const children = getSubItemChildren(subs[i]);
    if (children) {
      const subProg = countLeafProgress(subs[i]);
      done += subProg.done;
      total += subProg.total;
    } else {
      total += 1;
      if (isSubItemDone(parent, i)) done += 1;
    }
  }
  return { done, total };
}

function setAllSubItemsCompleted(parent, state) {
  const val = Boolean(state);
  const subs = Array.isArray(parent.subItems) ? parent.subItems : [];
  if (subs.length === 0) return;
  const hasObjects = subs.some((it) => typeof it === 'object' && it !== null);
  for (const it of subs) {
    if (typeof it === 'object' && it !== null) {
      it.completed = val;
      if (getSubItemChildren(it)) {
        setAllSubItemsCompleted(it, val);
      }
    }
  }
  if (!hasObjects || Array.isArray(parent.subItemsCompleted)) {
    parent.subItemsCompleted = subs.map(() => val);
  }
}

function setSubItemState(parent, idx, state) {
  const val = Boolean(state);
  const item = parent.subItems[idx];
  if (typeof item === 'object' && item !== null) {
    item.completed = val;
    if (getSubItemChildren(item)) {
      setAllSubItemsCompleted(item, val);
    }
  }
  if (Array.isArray(parent.subItemsCompleted) || typeof item === 'string') {
    const states = ensureSubItemsState(parent);
    states[idx] = val;
    parent.subItemsCompleted = states;
  }
}

function recomputeParentCompletion(step) {
  const subs = Array.isArray(step.subItems) ? step.subItems : [];
  if (subs.length === 0) return;
  const topStates = subs.map((it, idx) => {
    const children = getSubItemChildren(it);
    if (children) {
      const allChildrenDone = children.every((_, cIdx) => isSubItemDone(it, cIdx));
      it.completed = allChildrenDone;
      return allChildrenDone;
    }
    return isSubItemDone(step, idx);
  });
  if (Array.isArray(step.subItemsCompleted)) {
    step.subItemsCompleted = topStates;
  }
  const allDone = topStates.every(Boolean);
  step.completed = allDone;
  if (!allDone) step.autoCompletedByInventory = false;
}

function formatSubItemHtml(rawText) {
  return escapeHtml(rawText)
    .replace(/\[FATE\]/g, '<span class="sub-tag sub-tag-fate">FATE</span>')
    .replace(/\[Leve\]/g, '<span class="sub-tag sub-tag-leve">Leve</span>')
    .replace(/\[Mobs? ×(\d+)\]/g, '<span class="sub-tag sub-tag-mob">Mob ×$1</span>')
    .replace(/\[Turn-in\]/g, '<span class="sub-tag sub-tag-turnin">Turn-in</span>')
    .replace(/\[(Ponze|Mother|Labor|Malice|Stage\s*\d+)([^\]]*)\]/g, '<span class="sub-tag sub-tag-zodiac">$1$2</span>');
}

function norm(s) {
  return String(s || '').trim().toLowerCase();
}

function getCredentials() {
  return {
    gistId: localStorage.getItem(STORAGE_GIST_ID_KEY) || '',
    token: localStorage.getItem(STORAGE_GIST_TOKEN_KEY) || ''
  };
}

function setCredentials(gistId, token) {
  if (gistId && token) {
    localStorage.setItem(STORAGE_GIST_ID_KEY, gistId.trim());
    localStorage.setItem(STORAGE_GIST_TOKEN_KEY, token.trim());
  } else {
    localStorage.removeItem(STORAGE_GIST_ID_KEY);
    localStorage.removeItem(STORAGE_GIST_TOKEN_KEY);
  }
}

function checkUrlPairingHash() {
  if (!window.location.hash || window.location.hash.length < 2) return false;
  const params = new URLSearchParams(window.location.hash.slice(1));
  const gist = params.get('gist');
  const token = params.get('token');
  if (gist && token) {
    setCredentials(gist, token);
    history.replaceState(null, '', window.location.pathname + window.location.search);
    return true;
  }
  return false;
}

function setSyncBadge(online, text) {
  const el = document.getElementById('sync-status');
  if (!el) return;
  el.textContent = text || (online ? 'Cloud Synced' : 'Offline Cache');
  el.classList.toggle('offline', !online);
}

function isPlanFullyCompleted(plan) {
  if (!plan) return false;
  const steps = plan.steps || [];
  if (steps.length === 0) return false;
  return steps.every((s) => s.completed);
}

function rebuildBundleIndexClient() {
  const allPlans = Object.values(bundleData.plans || {}).map((p) => {
    const totalSteps = Array.isArray(p.steps) ? p.steps.length : 0;
    const completedSteps = Array.isArray(p.steps) ? p.steps.filter((s) => s.completed).length : 0;
    const totalItems = Array.isArray(p.items) ? p.items.length : 0;
    return {
      id: p.id,
      title: p.title || p.id,
      summary: p.summary || '',
      tags: p.tags || [],
      archived: Boolean(p.archived),
      createdAt: p.createdAt || p.updatedAt,
      updatedAt: p.updatedAt,
      totalSteps,
      completedSteps,
      totalItems
    };
  });

  allPlans.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  const activePlans = allPlans.filter((p) => !p.archived);

  bundleData.index = {
    latestPlanId: activePlans[0]?.id || allPlans[0]?.id || null,
    updatedAt: new Date().toISOString(),
    plans: allPlans
  };
}

function recalculatePlanClient(plan) {
  const itemMap = new Map();
  for (const item of plan.items || []) {
    item.needed = Math.max(0, Number(item.needed ?? item.baseNeeded ?? 0));
    item.owned = Math.max(0, Number(item.owned ?? 0));
    itemMap.set(norm(item.name), item);
  }
  for (const item of plan.items || []) {
    if (!item.parentItem) {
      item.remaining = Math.max(0, item.needed - item.owned);
    }
  }
  for (let depth = 0; depth < 4; depth++) {
    for (const item of plan.items || []) {
      if (item.parentItem) {
        const parent = itemMap.get(norm(item.parentItem));
        if (parent && item.parentRatio) {
          const parentYield = Math.max(1, Number(parent.yieldPerCraft || 1));
          const craftsNeeded = Math.ceil(parent.remaining / parentYield);
          item.needed = craftsNeeded * Number(item.parentRatio) + Number(item.directNeeded || 0);
        }
        item.remaining = Math.max(0, item.needed - item.owned);
      }
    }
  }
  for (const step of plan.steps || []) {
    if (step.itemRef) {
      const linked = itemMap.get(norm(step.itemRef));
      if (linked) {
        step.currentQuantity = linked.remaining;
        if (step.actionTemplate) {
          step.action = step.actionTemplate
            .replace(/\{remaining\}/g, String(linked.remaining))
            .replace(/\{qty\}/g, String(linked.remaining))
            .replace(/\{needed\}/g, String(linked.needed))
            .replace(/\{owned\}/g, String(linked.owned));
        }
        if (linked.remaining === 0 && linked.needed > 0) {
          step.autoCompletedByInventory = true;
          step.completed = true;
          setAllSubItemsCompleted(step, true);
        } else if (step.autoCompletedByInventory && linked.remaining > 0) {
          step.autoCompletedByInventory = false;
          step.completed = false;
          setAllSubItemsCompleted(step, false);
        }
      }
    }
  }
  plan.updatedAt = new Date().toISOString();
  rebuildBundleIndexClient();
  return plan;
}

function mutateCurrentPlanWithCompletionCheck(mutatorFn) {
  if (!currentPlan) return;
  const wasCompleted = isPlanFullyCompleted(currentPlan);
  mutatorFn(currentPlan);
  recalculatePlanClient(currentPlan);
  const nowCompleted = isPlanFullyCompleted(currentPlan);

  renderCurrentPlan();
  renderDrawerPlanList();
  schedulePushToGist();

  if (!wasCompleted && nowCompleted && !currentPlan.archived) {
    showCompletionModal();
  }
}

function archivePlanById(planId, archiveState) {
  const plan = bundleData.plans?.[planId];
  if (!plan) return;
  plan.archived = Boolean(archiveState);
  plan.updatedAt = new Date().toISOString();
  rebuildBundleIndexClient();
  schedulePushToGist();

  if (currentPlan && currentPlan.id === planId) {
    renderCurrentPlan();
  }
  renderDrawerPlanList();
}

function resetPlanById(planId) {
  const plan = bundleData.plans?.[planId];
  if (!plan) return;
  plan.archived = false;
  for (const pr of plan.prerequisites || []) {
    pr.completed = false;
    setAllSubItemsCompleted(pr, false);
  }
  for (const st of plan.steps || []) {
    st.completed = false;
    st.autoCompletedByInventory = false;
    setAllSubItemsCompleted(st, false);
  }
  for (const item of plan.items || []) {
    item.owned = 0;
  }
  recalculatePlanClient(plan);
  schedulePushToGist();

  if (currentPlan && currentPlan.id === planId) {
    renderCurrentPlan();
  }
  renderDrawerPlanList();
}

function deletePlanById(planId) {
  if (!planId) return;
  delete bundleData.plans[planId];
  rebuildBundleIndexClient();
  schedulePushToGist();

  if (currentPlan && currentPlan.id === planId) {
    currentPlan = null;
    localStorage.removeItem(STORAGE_LAST_PLAN_KEY);
    const nextId = selectInitialPlanId();
    openPlan(nextId);
  } else {
    renderDrawerPlanList();
  }
}

async function fetchFromGist() {
  const { gistId, token } = getCredentials();
  if (!gistId || !token) return false;

  setSyncBadge(true, 'Syncing...');
  try {
    const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
      cache: 'no-store',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28'
      }
    });
    if (!res.ok) throw new Error('Gist HTTP ' + res.status);
    const gist = await res.json();
    const fileObj = gist.files?.[GIST_FILENAME] || Object.values(gist.files || {})[0];
    if (fileObj && fileObj.content) {
      bundleData = JSON.parse(fileObj.content);
      rebuildBundleIndexClient();
      localStorage.setItem(STORAGE_BUNDLE_CACHE_KEY, JSON.stringify(bundleData));
      setSyncBadge(true, 'Cloud Synced');
      return true;
    }
  } catch {
    const cached = localStorage.getItem(STORAGE_BUNDLE_CACHE_KEY);
    if (cached) {
      bundleData = JSON.parse(cached);
      rebuildBundleIndexClient();
    }
    setSyncBadge(false, 'Offline Cache');
  }
  return false;
}

function schedulePushToGist() {
  localStorage.setItem(STORAGE_BUNDLE_CACHE_KEY, JSON.stringify(bundleData));
  const { gistId, token } = getCredentials();
  if (!gistId || !token) return;

  setSyncBadge(true, 'Saving...');
  if (pushTimeout) clearTimeout(pushTimeout);
  pushTimeout = setTimeout(async () => {
    try {
      bundleData.syncedAt = new Date().toISOString();
      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
        method: 'PATCH',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          files: {
            [GIST_FILENAME]: {
              content: JSON.stringify(bundleData, null, 2)
            }
          }
        })
      });
      if (!res.ok) throw new Error('Failed Gist PATCH');
      setSyncBadge(true, 'Saved to Cloud');
    } catch {
      setSyncBadge(false, 'Saved Locally');
    }
  }, 350);
}

function parseInventoryTextClient(plan, rawText) {
  for (const item of plan.items || []) {
    const escaped = item.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const patterns = [
      new RegExp(`(\\d+)\\s+items?\\s+found.*?"${escaped}"`, 'i'),
      new RegExp(`"${escaped}".*?(\\d+)\\s+items?\\s+found`, 'i'),
      new RegExp(`${escaped}\\s*[:=x×-]\\s*(\\d+)`, 'i'),
      new RegExp(`(\\d+)\\s*x?\\s*${escaped}`, 'i')
    ];
    for (const regex of patterns) {
      const m = rawText.match(regex);
      if (m && m[1] !== undefined) {
        item.owned = Number(m[1]);
        break;
      }
    }
  }
}

/**
 * Builds /isearch macro blocks ordered with Raw Materials (mob drops, gathered/bought items)
 * FIRST, followed by Basic Crafts (nuggets, ingots, lumbers, glues, threads, waters).
 * Excludes final turn-in products and items already fulfilled (remaining === 0).
 */
function buildAuditMacroBlocks(plan) {
  const allItems = plan.items || [];
  const rawNames = new Set(
    allItems
      .filter((i) => i.category === 'raw' || (!i.yieldPerCraft && i.category !== 'base' && i.category !== 'sub' && i.category !== 'final'))
      .map((i) => norm(i.name))
  );

  const rawMaterials = [];
  const baseCrafts = [];

  for (const item of allItems) {
    if (!item.name || item.remaining === 0) continue;
    if (item.category === 'final' || item.category === 'sub') continue;
    if (rawNames.has(norm(item.name))) {
      rawMaterials.push(item.name);
    } else if (item.category === 'base' || item.parentItem) {
      baseCrafts.push(item.name);
    }
  }

  const ordered = [...rawMaterials, ...baseCrafts];
  const blocks = [];
  for (let i = 0; i < ordered.length; i += 14) {
    const chunk = ordered.slice(i, i + 14);
    blocks.push({
      label: ordered.length > 14 ? `Macro ${Math.floor(i / 14) + 1} (Items ${i + 1}–${i + chunk.length})` : 'Macro',
      text: chunk.map((n) => `/isearch "${n}"`).join('\n')
    });
  }
  return blocks;
}

function selectInitialPlanId() {
  const urlParams = new URLSearchParams(window.location.search);
  const queryPlan = urlParams.get('plan');
  const plansList = bundleData.index?.plans || [];
  const validIds = new Set(plansList.map((p) => p.id));

  if (queryPlan && validIds.has(queryPlan)) return queryPlan;

  const lastOpenedOnDevice = localStorage.getItem(STORAGE_LAST_PLAN_KEY);
  if (lastOpenedOnDevice && validIds.has(lastOpenedOnDevice)) {
    const lastPlan = bundleData.plans?.[lastOpenedOnDevice];
    if (lastPlan && !lastPlan.archived) {
      return lastOpenedOnDevice;
    }
  }
  const firstActive = plansList.find((p) => !p.archived);
  if (firstActive) return firstActive.id;
  return bundleData.index?.latestPlanId || (plansList[0]?.id ?? null);
}

function openPlan(planId) {
  const plan = planId ? bundleData.plans?.[planId] : null;
  if (!plan) {
    currentPlan = null;
    document.getElementById('plan-title').textContent = 'No Active Lists';
    document.getElementById('plan-summary').textContent =
      'Open the Lists menu (☰) to view archived lists, or create a new plan.';
    document.getElementById('badge-archived').classList.add('hidden');
    document.getElementById('plan-manage-actions').classList.add('hidden');
    document.getElementById('btn-isearch-modal').classList.add('hidden');
    document.getElementById('plan-tags').innerHTML = '';
    document.getElementById('currency-chips').innerHTML = '';
    document.getElementById('ft-warnings').classList.add('hidden');
    document.getElementById('prereq-section').classList.add('hidden');
    document.getElementById('steps-list').innerHTML = '<p class="sub-hint">No steps to display.</p>';
    document.getElementById('progress-label').textContent = '0 / 0 Steps Completed';
    document.getElementById('progress-percent').textContent = '0%';
    document.getElementById('progress-fill').style.width = '0%';
    renderDrawerPlanList();
    return;
  }
  currentPlan = plan;
  localStorage.setItem(STORAGE_LAST_PLAN_KEY, plan.id);
  renderCurrentPlan();
  renderDrawerPlanList();
}

function createDrawerPlanCard(item) {
  const div = document.createElement('div');
  div.className = `plan-card-item ${currentPlan && currentPlan.id === item.id ? 'active' : ''}`;
  const dateStr = item.updatedAt ? new Date(item.updatedAt).toLocaleDateString() : '';
  const pct = item.totalSteps > 0 ? Math.round(((item.completedSteps || 0) / item.totalSteps) * 100) : 0;

  div.innerHTML = `
    <div class="plan-card-top">
      <div class="plan-card-title">${escapeHtml(item.title)}</div>
      ${item.archived ? '<span class="badge-archived">ARCHIVED</span>' : ''}
    </div>
    <div class="plan-card-meta">
      ${item.completedSteps || 0}/${item.totalSteps || 0} steps (${pct}%) • ${dateStr}
    </div>
    <div class="plan-card-actions">
      <button class="small-action-btn btn-card-archive">
        ${item.archived ? 'Unarchive' : 'Archive'}
      </button>
      <button class="small-action-btn danger-btn btn-card-delete">Delete</button>
    </div>
  `;

  div.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    openPlan(item.id);
    toggleDrawer(false);
  });

  div.querySelector('.btn-card-archive').addEventListener('click', (e) => {
    e.stopPropagation();
    archivePlanById(item.id, !item.archived);
  });

  div.querySelector('.btn-card-delete').addEventListener('click', (e) => {
    e.stopPropagation();
    promptDeletePlan(item.id, item.title);
  });

  return div;
}

function renderDrawerPlanList() {
  const container = document.getElementById('plan-list-container');
  const q = norm(document.getElementById('plan-search-input')?.value || '');
  const showArchived = document.getElementById('chk-show-archived')?.checked ?? true;
  container.innerHTML = '';

  const matchingPlans = (bundleData.index?.plans || []).filter((p) => {
    if (!q) return true;
    const fullPlan = bundleData.plans?.[p.id];
    const extraSearch = fullPlan ? JSON.stringify(fullPlan) : '';
    const hay = norm(`${p.title} ${p.summary} ${(p.tags || []).join(' ')} ${extraSearch}`);
    return hay.includes(q);
  });

  const activeList = matchingPlans.filter((p) => !p.archived);
  const archivedList = matchingPlans.filter((p) => p.archived);

  if (activeList.length === 0 && (!showArchived || archivedList.length === 0)) {
    const hiddenArchivedHint =
      !showArchived && archivedList.length > 0
        ? ` (${archivedList.length} matching archived list${archivedList.length > 1 ? 's' : ''} hidden — check "Show / Search Archived Lists" above)`
        : '';
    container.innerHTML = `<p class="sub-hint">No matching lists found${hiddenArchivedHint}.</p>`;
    return;
  }

  if (activeList.length > 0) {
    const lbl = document.createElement('div');
    lbl.className = 'drawer-section-label';
    lbl.textContent = `Active Lists (${activeList.length})`;
    container.appendChild(lbl);
    for (const item of activeList) {
      container.appendChild(createDrawerPlanCard(item));
    }
  }

  if (showArchived && archivedList.length > 0) {
    const lbl = document.createElement('div');
    lbl.className = 'drawer-section-label';
    lbl.textContent = `Archived Lists (${archivedList.length})`;
    container.appendChild(lbl);
    for (const item of archivedList) {
      container.appendChild(createDrawerPlanCard(item));
    }
  }
}

function renderCurrentPlan() {
  if (!currentPlan) return;

  document.getElementById('plan-manage-actions').classList.remove('hidden');
  document.getElementById('plan-title').textContent = currentPlan.title || currentPlan.id;
  document.getElementById('plan-summary').textContent = currentPlan.summary || '';

  const archivedBadge = document.getElementById('badge-archived');
  archivedBadge.classList.toggle('hidden', !currentPlan.archived);

  const btnArchive = document.getElementById('btn-archive-plan');
  btnArchive.textContent = currentPlan.archived ? 'Unarchive' : 'Archive';

  const fullyDone = isPlanFullyCompleted(currentPlan);
  const btnCompletePlan = document.getElementById('btn-complete-plan');
  btnCompletePlan.textContent = fullyDone ? '↺ Mark Incomplete' : '✓ Complete List';

  const auditBtn = document.getElementById('btn-isearch-modal');
  if ((currentPlan.items || []).length > 0) {
    auditBtn.classList.remove('hidden');
  } else {
    auditBtn.classList.add('hidden');
  }

  const tagsEl = document.getElementById('plan-tags');
  tagsEl.innerHTML = (currentPlan.tags || [])
    .map((t) => `<span class="tag-chip">${escapeHtml(t)}</span>`)
    .join('');

  const steps = currentPlan.steps || [];
  const doneCount = steps.filter((s) => s.completed).length;
  const pct = steps.length > 0 ? Math.round((doneCount / steps.length) * 100) : 0;
  document.getElementById('progress-label').textContent = `${doneCount} / ${steps.length} Steps Completed`;
  document.getElementById('progress-percent').textContent = `${pct}%`;
  document.getElementById('progress-fill').style.width = `${pct}%`;

  const currEl = document.getElementById('currency-chips');
  const totals = currentPlan.currencyTotals || {};
  currEl.innerHTML = Object.entries(totals)
    .filter(([, val]) => Number(val) > 0)
    .map(([curr, val]) => `<span class="currency-chip">${escapeHtml(curr)}: ${Number(val).toLocaleString()}</span>`)
    .join('');

  const warnEl = document.getElementById('ft-warnings');
  const warnings = currentPlan.freeTrialWarnings || [];
  if (warnings.length > 0) {
    warnEl.classList.remove('hidden');
    warnEl.innerHTML = warnings.map((w) => `<div>⚠️ ${escapeHtml(w)}</div>`).join('');
  } else {
    warnEl.classList.add('hidden');
  }

  // Prerequisites
  const prereqSection = document.getElementById('prereq-section');
  const prereqList = document.getElementById('prereq-list');
  const btnTogglePrereqs = document.getElementById('btn-toggle-all-prereqs');
  const prereqs = currentPlan.prerequisites || [];
  if (prereqs.length === 0) {
    prereqSection.classList.add('hidden');
  } else {
    prereqSection.classList.remove('hidden');
    const allPrereqsDone = prereqs.every((p) => p.completed);
    btnTogglePrereqs.textContent = allPrereqsDone ? '↺ Reset Prep' : '✓ Complete Prep';

    prereqList.innerHTML = '';
    for (const pr of prereqs) {
      const prSubs = Array.isArray(pr.subItems) ? pr.subItems.filter(Boolean) : [];
      if (prSubs.length > 0) {
        ensureSubItemsState(pr);
        const prog = countLeafProgress(pr);
        const allSubDone = prog.done === prog.total && prog.total > 0;
        const isPartial = prog.done > 0 && prog.done < prog.total;
        pr.completed = allSubDone;

        const li = document.createElement('li');
        li.className = `prereq-has-subitems ${pr.completed ? 'completed' : ''}`;

        const header = document.createElement('div');
        header.className = 'prereq-group-header';
        header.innerHTML = `
          <input type="checkbox" class="step-checkbox" ${pr.completed ? 'checked' : ''} />
          <span class="prereq-group-title">${escapeHtml(pr.text)}</span>
          <span class="badge-multi-target">${prog.done > 0 ? `${prog.done}/${prog.total} done` : `${prog.total} items`}</span>
        `;
        const prChk = header.querySelector('.step-checkbox');
        prChk.indeterminate = isPartial;
        const togglePrGroup = (newState) => {
          pr.completed = Boolean(newState);
          setAllSubItemsCompleted(pr, Boolean(newState));
          recalculatePlanClient(currentPlan);
          renderCurrentPlan();
          schedulePushToGist();
        };
        prChk.addEventListener('click', (e) => e.stopPropagation());
        prChk.addEventListener('change', (e) => togglePrGroup(e.target.checked));
        header.addEventListener('click', (e) => {
          if (e.target === prChk) return;
          togglePrGroup(!pr.completed);
        });
        li.appendChild(header);

        const subUl = document.createElement('ul');
        subUl.className = 'step-subitems prereq-subitems';
        prSubs.forEach((subIt, idx) => {
          const subDone = isSubItemDone(pr, idx);
          const subLi = document.createElement('li');
          subLi.className = `subitem-row ${subDone ? 'subitem-completed' : ''}`;
          subLi.innerHTML = `
            <input type="checkbox" class="subitem-checkbox" ${subDone ? 'checked' : ''} />
            <span class="subitem-text">${formatSubItemHtml(getSubItemText(subIt))}</span>
          `;
          const subChk = subLi.querySelector('.subitem-checkbox');
          const toggleSub = (newState) => {
            setSubItemState(pr, idx, newState);
            const updatedProg = countLeafProgress(pr);
            pr.completed = updatedProg.done === updatedProg.total && updatedProg.total > 0;
            recalculatePlanClient(currentPlan);
            renderCurrentPlan();
            schedulePushToGist();
          };
          subChk.addEventListener('click', (e) => e.stopPropagation());
          subChk.addEventListener('change', (e) => toggleSub(e.target.checked));
          subLi.addEventListener('click', (e) => {
            if (e.target === subChk) return;
            toggleSub(!subDone);
          });
          subUl.appendChild(subLi);
        });
        li.appendChild(subUl);
        prereqList.appendChild(li);
      } else {
        const li = document.createElement('li');
        li.className = pr.completed ? 'completed' : '';
        li.innerHTML = `
          <input type="checkbox" class="step-checkbox" ${pr.completed ? 'checked' : ''} />
          <span>${escapeHtml(pr.text)}</span>
        `;
        li.addEventListener('click', () => {
          pr.completed = !pr.completed;
          recalculatePlanClient(currentPlan);
          renderCurrentPlan();
          schedulePushToGist();
        });
        prereqList.appendChild(li);
      }
    }
  }

  // Route Steps grouped by Phase with per-phase completion buttons
  const stepsContainer = document.getElementById('steps-list');
  const hideCompleted = document.getElementById('chk-hide-completed')?.checked || false;
  const stepQuery = norm(document.getElementById('step-filter-input')?.value || '');
  stepsContainer.innerHTML = '';

  const phaseStats = new Map();
  for (const s of steps) {
    const pName = s.phase || 'Steps';
    if (!phaseStats.has(pName)) {
      phaseStats.set(pName, { total: 0, done: 0, steps: [] });
    }
    const st = phaseStats.get(pName);
    st.total++;
    if (s.completed) st.done++;
    st.steps.push(s);
  }

  const filteredSteps = steps.filter((s) => {
    if (hideCompleted && s.completed) return false;
    if (!stepQuery) return true;
    const subText = collectSubItemsText(s.subItems);
    const hay = norm(`${s.zone} ${s.coords} ${s.npc} ${s.action} ${subText} ${s.notes || ''} ${s.aetheryte || ''} ${s.phase || ''}`);
    return hay.includes(stepQuery);
  });

  let lastRenderedPhase = null;

  for (const step of filteredSteps) {
    const phaseName = step.phase || 'Steps';
    if (phaseName !== lastRenderedPhase && phaseStats.size > 1) {
      lastRenderedPhase = phaseName;
      const pStat = phaseStats.get(phaseName);
      const allPhaseDone = pStat && pStat.done === pStat.total;

      const phaseBar = document.createElement('div');
      phaseBar.className = 'phase-group-header';
      phaseBar.innerHTML = `
        <span class="phase-group-title">${escapeHtml(phaseName)}</span>
        <div class="phase-group-right">
          <span class="phase-group-count">${pStat.done}/${pStat.total}</span>
          <button class="small-action-btn btn-toggle-phase">
            ${allPhaseDone ? '↺ Reset Phase' : '✓ Complete Phase'}
          </button>
        </div>
      `;
      phaseBar.querySelector('.btn-toggle-phase').addEventListener('click', () => {
        mutateCurrentPlanWithCompletionCheck(() => {
          const targetState = !allPhaseDone;
          for (const st of pStat.steps) {
            st.completed = targetState;
            setAllSubItemsCompleted(st, targetState);
            if (!targetState) st.autoCompletedByInventory = false;
          }
        });
      });
      stepsContainer.appendChild(phaseBar);
    }

    const subItems = Array.isArray(step.subItems) ? step.subItems.filter(Boolean) : [];
    if (subItems.length > 0) ensureSubItemsState(step);
    const leafProg = subItems.length > 0 ? countLeafProgress(step) : { done: 0, total: 0 };
    const hasMulti = leafProg.total > 1;
    const isPartial = leafProg.total > 0 && leafProg.done > 0 && leafProg.done < leafProg.total;
    const div = document.createElement('div');
    div.className = `step-item ${step.completed ? 'completed' : ''} ${hasMulti ? 'has-subitems' : ''}`;
    const coordsText = step.coords ? `(${escapeHtml(step.coords)})` : '';
    const npcText = step.npc ? ` - <span class="step-npc">${escapeHtml(step.npc)}</span>` : '';
    const actionText = step.action ? ` - <span class="step-action">${escapeHtml(step.action)}</span>` : '';
    const badgeText =
      leafProg.done > 0 ? `${leafProg.done}/${leafProg.total} done` : `${leafProg.total} targets`;
    div.innerHTML = `
      <input type="checkbox" class="step-checkbox" ${step.completed ? 'checked' : ''} />
      <div class="step-body">
        <div class="step-route-line">
          <span class="step-zone">[${escapeHtml(step.zone || 'General')}]</span>
          <span class="step-coords">${coordsText}</span>${npcText}${actionText}
          ${hasMulti ? `<span class="badge-multi-target">${badgeText}</span>` : ''}
        </div>
        <div class="step-subitems-slot"></div>
        <div class="step-meta">
          ${step.aetheryte ? `<span class="badge-aetheryte">✦ ${escapeHtml(step.aetheryte)}</span>` : ''}
          ${step.autoCompletedByInventory ? `<span class="badge-auto">✓ Owned in Inventory</span>` : ''}
          ${step.notes ? `<span>• ${escapeHtml(step.notes)}</span>` : ''}
        </div>
      </div>
    `;
    const checkbox = div.querySelector('.step-checkbox');
    checkbox.indeterminate = isPartial;
    checkbox.addEventListener('change', (e) => {
      mutateCurrentPlanWithCompletionCheck(() => {
        step.completed = e.target.checked;
        setAllSubItemsCompleted(step, e.target.checked);
        step.autoCompletedByInventory = false;
      });
    });

    const slot = div.querySelector('.step-subitems-slot');
    if (subItems.length > 0) {
      const ul = document.createElement('ul');
      ul.className = 'step-subitems';

      subItems.forEach((it, idx) => {
        const children = getSubItemChildren(it);
        if (children) {
          const grpProg = countLeafProgress(it);
          const grpDone = grpProg.done === grpProg.total && grpProg.total > 0;
          const grpPartial = grpProg.done > 0 && grpProg.done < grpProg.total;

          const groupLi = document.createElement('li');
          groupLi.className = `subitem-group ${grpDone ? 'subitem-completed' : ''}`;

          const header = document.createElement('div');
          header.className = 'subitem-group-header';
          header.innerHTML = `
            <input type="checkbox" class="subitem-checkbox" ${grpDone ? 'checked' : ''} />
            <span class="subitem-group-title">${formatSubItemHtml(getSubItemText(it))}</span>
            <span class="subitem-group-count">${grpProg.done}/${grpProg.total}</span>
          `;
          const grpChk = header.querySelector('.subitem-checkbox');
          grpChk.indeterminate = grpPartial;

          const toggleGroup = (newState) => {
            mutateCurrentPlanWithCompletionCheck(() => {
              setSubItemState(step, idx, newState);
              recomputeParentCompletion(step);
            });
          };
          grpChk.addEventListener('click', (e) => e.stopPropagation());
          grpChk.addEventListener('change', (e) => toggleGroup(e.target.checked));
          header.addEventListener('click', (e) => {
            if (e.target === grpChk) return;
            toggleGroup(!grpDone);
          });
          groupLi.appendChild(header);

          const nestedUl = document.createElement('ul');
          nestedUl.className = 'step-subitems-nested';
          children.forEach((child, cIdx) => {
            const childDone = isSubItemDone(it, cIdx);
            const childLi = document.createElement('li');
            childLi.className = `subitem-leaf ${childDone ? 'subitem-completed' : ''}`;
            childLi.innerHTML = `
              <input type="checkbox" class="subitem-leaf-checkbox" ${childDone ? 'checked' : ''} />
              <span class="subitem-text">${formatSubItemHtml(getSubItemText(child))}</span>
            `;
            const childChk = childLi.querySelector('.subitem-leaf-checkbox');
            const toggleChild = (newState) => {
              mutateCurrentPlanWithCompletionCheck(() => {
                setSubItemState(it, cIdx, newState);
                recomputeParentCompletion(step);
              });
            };
            childChk.addEventListener('click', (e) => e.stopPropagation());
            childChk.addEventListener('change', (e) => toggleChild(e.target.checked));
            childLi.addEventListener('click', (e) => {
              if (e.target === childChk) return;
              toggleChild(!childDone);
            });
            nestedUl.appendChild(childLi);
          });
          groupLi.appendChild(nestedUl);
          ul.appendChild(groupLi);
        } else {
          const subDone = isSubItemDone(step, idx);
          const li = document.createElement('li');
          li.className = `subitem-row ${subDone ? 'subitem-completed' : ''}`;
          li.innerHTML = `
            <input type="checkbox" class="subitem-checkbox" ${subDone ? 'checked' : ''} />
            <span class="subitem-text">${formatSubItemHtml(getSubItemText(it))}</span>
          `;
          const subChk = li.querySelector('.subitem-checkbox');
          const toggleSub = (newState) => {
            mutateCurrentPlanWithCompletionCheck(() => {
              setSubItemState(step, idx, newState);
              recomputeParentCompletion(step);
            });
          };
          subChk.addEventListener('click', (e) => e.stopPropagation());
          subChk.addEventListener('change', (e) => toggleSub(e.target.checked));
          li.addEventListener('click', (e) => {
            if (e.target === subChk) return;
            toggleSub(!subDone);
          });
          ul.appendChild(li);
        }
      });

      slot.appendChild(ul);
    } else {
      slot.remove();
    }

    stepsContainer.appendChild(div);
  }
}

function showCompletionModal() {
  if (!currentPlan) return;
  document.getElementById('completion-modal-desc').textContent =
    `You have completed all steps in "${currentPlan.title}". Would you like to archive it, delete it, or leave it open?`;
  document.getElementById('completion-modal').classList.remove('hidden');
}

function hideCompletionModal() {
  document.getElementById('completion-modal').classList.add('hidden');
}

function promptResetPlan(planId, planTitle, isArchived) {
  pendingResetPlanId = planId;
  const archiveNote = isArchived ? ' This will also move the list back to Active.' : '';
  document.getElementById('reset-modal-desc').textContent =
    `Reset all prerequisites, steps, subtasks, and owned item counts in "${planTitle || planId}"?${archiveNote}`;
  document.getElementById('btn-confirm-reset').textContent = isArchived ? 'Reset & Move to Active' : 'Reset List';
  document.getElementById('reset-modal').classList.remove('hidden');
}

function hideResetModal() {
  pendingResetPlanId = null;
  document.getElementById('reset-modal').classList.add('hidden');
}

function promptDeletePlan(planId, planTitle) {
  pendingDeletePlanId = planId;
  document.getElementById('delete-modal-desc').textContent =
    `Are you sure you want to permanently delete "${planTitle || planId}"?`;
  document.getElementById('delete-modal').classList.remove('hidden');
}

function hideDeleteModal() {
  pendingDeletePlanId = null;
  document.getElementById('delete-modal').classList.add('hidden');
}

function toggleDrawer(open) {
  const drawer = document.getElementById('plans-drawer');
  drawer.classList.toggle('hidden', !open);
  if (open) renderDrawerPlanList();
}

function toggleSetupView(showSetup) {
  document.getElementById('setup-content').style.display = showSetup ? 'block' : 'none';
  document.getElementById('main-content').style.display = showSetup ? 'none' : 'block';
  const { gistId, token } = getCredentials();
  document.getElementById('input-gist-id').value = gistId;
  document.getElementById('input-gist-token').value = token;
  document.getElementById('btn-disconnect-gist').classList.toggle('hidden', !(gistId && token));
}

function toggleIsearchModal(open) {
  const modal = document.getElementById('isearch-modal');
  modal.classList.toggle('hidden', !open);
  if (open && currentPlan) {
    const container = document.getElementById('isearch-macros-container');
    container.innerHTML = '';
    const blocks = buildAuditMacroBlocks(currentPlan);
    if (blocks.length === 0) {
      container.innerHTML = '<p class="sub-hint">All raw materials and base intermediates are already fulfilled.</p>';
      return;
    }
    for (const block of blocks) {
      const wrap = document.createElement('div');
      wrap.className = 'macro-box-wrap';
      wrap.innerHTML = `
        <pre class="macro-pre">${escapeHtml(block.text)}</pre>
        <button class="primary-btn btn-copy-block">Copy ${escapeHtml(block.label)}</button>
      `;
      const btn = wrap.querySelector('.btn-copy-block');
      btn.addEventListener('click', () => {
        navigator.clipboard?.writeText(block.text);
        btn.textContent = 'Copied!';
        setTimeout(() => {
          btn.textContent = `Copy ${block.label}`;
        }, 1500);
      });
      container.appendChild(wrap);
    }
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function loadAndRender() {
  const { gistId, token } = getCredentials();
  if (!gistId || !token) {
    toggleSetupView(true);
    setSyncBadge(false, 'Not Paired');
    return;
  }
  toggleSetupView(false);
  await fetchFromGist();
  const initialId = selectInitialPlanId();
  openPlan(initialId);
}

async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  checkUrlPairingHash();

  document.getElementById('btn-open-drawer').addEventListener('click', () => toggleDrawer(true));
  document.getElementById('btn-close-drawer').addEventListener('click', () => toggleDrawer(false));
  document.getElementById('drawer-backdrop').addEventListener('click', () => toggleDrawer(false));
  document.getElementById('plan-search-input').addEventListener('input', renderDrawerPlanList);
  document.getElementById('chk-show-archived').addEventListener('change', renderDrawerPlanList);

  document.getElementById('step-filter-input').addEventListener('input', renderCurrentPlan);
  document.getElementById('chk-hide-completed').addEventListener('change', renderCurrentPlan);

  document.getElementById('btn-complete-plan').addEventListener('click', () => {
    if (!currentPlan) return;
    const targetState = !isPlanFullyCompleted(currentPlan);
    mutateCurrentPlanWithCompletionCheck((plan) => {
      for (const pr of plan.prerequisites || []) {
        pr.completed = targetState;
        setAllSubItemsCompleted(pr, targetState);
      }
      for (const st of plan.steps || []) {
        st.completed = targetState;
        setAllSubItemsCompleted(st, targetState);
        if (!targetState) st.autoCompletedByInventory = false;
      }
    });
  });

  document.getElementById('btn-reset-plan').addEventListener('click', () => {
    if (!currentPlan) return;
    promptResetPlan(currentPlan.id, currentPlan.title, Boolean(currentPlan.archived));
  });

  document.getElementById('btn-close-reset').addEventListener('click', hideResetModal);
  document.getElementById('reset-backdrop').addEventListener('click', hideResetModal);
  document.getElementById('btn-cancel-reset').addEventListener('click', hideResetModal);
  document.getElementById('btn-confirm-reset').addEventListener('click', () => {
    if (pendingResetPlanId) {
      const idToReset = pendingResetPlanId;
      hideResetModal();
      resetPlanById(idToReset);
    }
  });

  document.getElementById('btn-archive-plan').addEventListener('click', () => {
    if (!currentPlan) return;
    archivePlanById(currentPlan.id, !currentPlan.archived);
  });

  document.getElementById('btn-delete-plan').addEventListener('click', () => {
    if (!currentPlan) return;
    promptDeletePlan(currentPlan.id, currentPlan.title);
  });

  document.getElementById('btn-toggle-all-prereqs').addEventListener('click', () => {
    if (!currentPlan || !currentPlan.prerequisites) return;
    const allDone = currentPlan.prerequisites.every((p) => p.completed);
    for (const pr of currentPlan.prerequisites) {
      pr.completed = !allDone;
      setAllSubItemsCompleted(pr, !allDone);
    }
    recalculatePlanClient(currentPlan);
    renderCurrentPlan();
    schedulePushToGist();
  });

  document.getElementById('btn-close-completion').addEventListener('click', hideCompletionModal);
  document.getElementById('completion-backdrop').addEventListener('click', hideCompletionModal);
  document.getElementById('btn-modal-keep').addEventListener('click', hideCompletionModal);

  document.getElementById('btn-modal-archive').addEventListener('click', () => {
    if (currentPlan) {
      const archivedId = currentPlan.id;
      archivePlanById(archivedId, true);
      hideCompletionModal();
      const nextActive = (bundleData.index?.plans || []).find((p) => !p.archived && p.id !== archivedId);
      if (nextActive) openPlan(nextActive.id);
    }
  });

  document.getElementById('btn-modal-delete').addEventListener('click', () => {
    if (currentPlan) {
      const delId = currentPlan.id;
      hideCompletionModal();
      deletePlanById(delId);
    }
  });

  document.getElementById('btn-close-delete').addEventListener('click', hideDeleteModal);
  document.getElementById('delete-backdrop').addEventListener('click', hideDeleteModal);
  document.getElementById('btn-cancel-delete').addEventListener('click', hideDeleteModal);
  document.getElementById('btn-confirm-delete').addEventListener('click', () => {
    if (pendingDeletePlanId) {
      const idToDelete = pendingDeletePlanId;
      hideDeleteModal();
      deletePlanById(idToDelete);
    }
  });

  document.getElementById('btn-sync-settings').addEventListener('click', () => {
    const isSetupVisible = document.getElementById('setup-content').style.display === 'block';
    toggleSetupView(!isSetupVisible);
  });

  document.getElementById('sync-status').addEventListener('click', () => loadAndRender());

  document.getElementById('btn-save-gist').addEventListener('click', async () => {
    const gId = document.getElementById('input-gist-id').value.trim();
    const gTok = document.getElementById('input-gist-token').value.trim();
    if (!gId || !gTok) return;
    setCredentials(gId, gTok);
    await loadAndRender();
  });

  document.getElementById('btn-disconnect-gist').addEventListener('click', () => {
    setCredentials('', '');
    localStorage.removeItem(STORAGE_BUNDLE_CACHE_KEY);
    toggleSetupView(true);
    setSyncBadge(false, 'Not Paired');
  });

  document.getElementById('btn-isearch-modal').addEventListener('click', () => toggleIsearchModal(true));
  document.getElementById('btn-close-modal').addEventListener('click', () => toggleIsearchModal(false));
  document.getElementById('modal-backdrop').addEventListener('click', () => toggleIsearchModal(false));

  document.getElementById('btn-apply-isearch').addEventListener('click', () => {
    const raw = document.getElementById('isearch-paste-input').value.trim();
    if (!raw || !currentPlan) return;
    mutateCurrentPlanWithCompletionCheck((plan) => {
      parseInventoryTextClient(plan, raw);
    });
    document.getElementById('isearch-paste-input').value = '';
    toggleIsearchModal(false);
  });

  await loadAndRender();
}

window.addEventListener('DOMContentLoaded', init);
