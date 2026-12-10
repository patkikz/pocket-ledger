import { state, formatMoney, apiFetch, switchView } from './state.js';
import { loadActivityPage } from './activity.js';

let lastInsightsData = null;
let lastLoadedKey = '';
let selectedCategoryId = null;
let selectedCycleIndex = null;
let trendMode = 'bars'; // 'bars' | 'net'
let isInsightsLoading = false;

function escapeText(value) {
  const span = document.createElement('span');
  span.textContent = value == null ? '' : String(value);
  return span.innerHTML;
}

function renderInsightsSkeleton() {
  const summaryRow = document.getElementById('insightsSummaryRow');
  const paceCard = document.getElementById('insightsPaceCard');
  const donutCard = document.getElementById('insightsDonutCard');
  const trendCard = document.getElementById('insightsTrendCard');
  const topExpCard = document.getElementById('insightsTopExpensesCard');
  const walletsCard = document.getElementById('insightsWalletsCard');
  if (summaryRow) {
    summaryRow.innerHTML = Array.from({ length: 3 })
      .map(() => `<div class="insights-stat-pill"><div class="skeleton-bar" style="width:92px;height:14px;"></div></div>`)
      .join('');
  }
  if (paceCard) {
    paceCard.innerHTML = `<div class="skeleton-bar" style="width:45%;height:14px;margin-bottom:0.55rem;"></div>
      <div class="skeleton-bar" style="width:100%;height:10px;border-radius:999px;"></div>`;
  }
  [donutCard, trendCard, topExpCard, walletsCard].forEach((c) => {
    if (!c) return;
    c.innerHTML = `<div class="skeleton-bar" style="width:48%;height:14px;margin-bottom:0.85rem;"></div>
      <div class="skeleton-bar" style="width:100%;height:124px;border-radius:12px;"></div>`;
  });
}

function renderSummaryRow(summary) {
  const el = document.getElementById('insightsSummaryRow');
  if (!el) return;
  const rateText = summary.savingsRatePct !== null && summary.savingsRatePct !== undefined
    ? `${summary.savingsRatePct}%`
    : '—';
  const rateClass = summary.savingsRatePct !== null && summary.savingsRatePct >= 0 ? 'text-emerald' : 'text-rose';
  const topName = summary.topCategory ? escapeText(summary.topCategory.name) : 'None';
  const topAmt = summary.topCategory ? ` (${formatMoney(summary.topCategory.netSpentMinor)})` : '';

  el.innerHTML = `
    <div class="insights-stat-pill">
      <span class="insights-stat-label">Avg / cycle</span>
      <strong>${formatMoney(summary.avgSpentMinor)}</strong>
    </div>
    <div class="insights-stat-pill">
      <span class="insights-stat-label">Savings rate</span>
      <strong class="${rateClass}">${rateText}</strong>
    </div>
    <div class="insights-stat-pill">
      <span class="insights-stat-label">Top spend</span>
      <strong>${topName}${topAmt}</strong>
    </div>
  `;
}

function renderDonutCard(data) {
  const card = document.getElementById('insightsDonutCard');
  if (!card) return;
  const breakdown = data.categoryBreakdown || [];
  const totalSpent = data.summary?.totalSpentMinor || 0;

  if (breakdown.length === 0) {
    card.innerHTML = `<h3 class="insights-card-title">Category Breakdown</h3>
      <p class="tx-sub" style="padding:1.25rem 0;">No expenses logged in this cycle yet.</p>`;
    return;
  }

  const radius = 50;
  const circumference = 2 * Math.PI * radius;
  const sumPositive = breakdown.reduce((s, c) => s + c.netSpentMinor, 0);
  let offsetAcc = 0;

  const segmentsSvg = breakdown.map((c) => {
    const segLen = sumPositive > 0 ? (c.netSpentMinor / sumPositive) * circumference : 0;
    const isDimmed = selectedCategoryId && selectedCategoryId !== c.id;
    const strokeWidth = selectedCategoryId === c.id ? 20 : 16;
    const seg = `<circle
      cx="70" cy="70" r="${radius}"
      fill="none"
      stroke="${escapeText(c.color || '#6366f1')}"
      stroke-width="${strokeWidth}"
      stroke-dasharray="${segLen.toFixed(2)} ${(circumference - segLen).toFixed(2)}"
      stroke-dashoffset="${(-offsetAcc).toFixed(2)}"
      opacity="${isDimmed ? '0.28' : '1'}"
      data-insight-slice="${c.id}"
      style="cursor:pointer;transition:opacity 0.18s ease, stroke-width 0.18s ease;"
    />`;
    offsetAcc += segLen;
    return seg;
  }).join('');

  const activeCat = selectedCategoryId
    ? breakdown.find((c) => c.id === selectedCategoryId) || null
    : null;
  const centerTop = activeCat ? escapeText(activeCat.name) : 'Total spent';
  const centerVal = activeCat ? formatMoney(activeCat.netSpentMinor) : formatMoney(totalSpent);
  const centerSub = activeCat ? `${activeCat.sharePct}% of spend` : `${breakdown.length} categories`;

  const legendHtml = breakdown
    .map((c) => {
      const isSelected = selectedCategoryId === c.id;
      const hasPrev = (c.previousNetSpentMinor || 0) > 0;
      const delta = c.deltaMinor || 0;
      let deltaHtml = '';
      if (hasPrev && delta !== 0) {
        const sign = delta > 0 ? '↑' : '↓';
        const cls = delta > 0 ? 'is-up' : 'is-down';
        deltaHtml = `<span class="insights-legend-delta ${cls}">${sign} ${formatMoney(Math.abs(delta))} vs last</span>`;
      } else if (!hasPrev && c.netSpentMinor > 0) {
        deltaHtml = `<span class="insights-legend-delta">New this cycle</span>`;
      }
      return `<button type="button" class="insights-legend-row${isSelected ? ' selected' : ''}" data-insight-cat="${c.id}">
        <span class="insights-legend-left">
          <span class="insights-legend-dot" style="background:${escapeText(c.color || '#6366f1')};"></span>
          <span class="insights-legend-text">
            <span class="insights-legend-name">${escapeText(c.name)}</span>
            ${deltaHtml}
          </span>
        </span>
        <span class="insights-legend-right">
          <span>${formatMoney(c.netSpentMinor)}</span>
          <span class="insights-legend-pct">${c.sharePct}%</span>
        </span>
      </button>`;
    })
    .join('');

  const drillHtml = activeCat
    ? `<div class="insights-drill-row">
        <button type="button" class="text-link insights-drill-btn" data-drill-cat="${escapeText(activeCat.name)}">
          View ${escapeText(activeCat.name)} in Activity →
        </button>
      </div>`
    : '';

  card.innerHTML = `
    <h3 class="insights-card-title">Category Breakdown</h3>
    <div class="insights-donut-wrap">
      <div class="insights-donut-svg-box">
        <svg viewBox="0 0 140 140" class="insights-donut-svg" role="img" aria-label="Category spending breakdown">
          <g transform="rotate(-90 70 70)">
            ${segmentsSvg}
          </g>
        </svg>
        <div class="insights-donut-center">
          <span class="insights-center-label">${centerTop}</span>
          <strong class="insights-center-value">${centerVal}</strong>
          <span class="insights-center-sub">${centerSub}</span>
        </div>
      </div>
      <div class="insights-legend">${legendHtml}</div>
    </div>
    ${drillHtml}
  `;
}

function renderTrendCard(data) {
  const card = document.getElementById('insightsTrendCard');
  if (!card) return;
  const cycles = data.cycles || [];
  const avgSpent = data.summary?.avgSpentMinor || 0;
  const activeIdx = selectedCycleIndex !== null && selectedCycleIndex >= 0 && selectedCycleIndex < cycles.length
    ? selectedCycleIndex
    : cycles.length - 1;

  const svgWidth = Math.max(320, cycles.length * 54);
  const chartTop = 14;
  const chartHeight = 112;
  const chartBottom = chartTop + chartHeight;
  const padX = 12;
  const slotWidth = cycles.length > 0 ? (svgWidth - padX * 2) / cycles.length : svgWidth;
  const svgMinWidthStyle = cycles.length > 6 ? ` style="min-width:${svgWidth}px;"` : '';

  let chartBodySvg = '';
  let baselineSvg = '';
  let legendKeyHtml = '';

  if (trendMode === 'net') {
    const maxAbsNet = Math.max(1, ...cycles.map((c) => Math.abs(c.netMinor || 0)));
    const zeroY = chartTop + Math.round(chartHeight / 2);
    const halfH = Math.round(chartHeight / 2) - 4;
    const netBarW = Math.max(12, Math.min(24, slotWidth - 14));

    baselineSvg = `<line x1="${padX}" y1="${zeroY}" x2="${svgWidth - padX}" y2="${zeroY}" stroke="var(--border-strong)" stroke-width="1" />`;
    legendKeyHtml = `
      <span><i class="insights-key-dot" style="background:var(--accent-emerald);"></i>Surplus</span>
      <span><i class="insights-key-dot" style="background:var(--accent-rose);"></i>Deficit</span>
    `;

    chartBodySvg = cycles
      .map((c, idx) => {
        const cx = padX + idx * slotWidth + slotWidth / 2;
        const net = c.netMinor || 0;
        const h = net === 0 ? 2 : Math.max(4, Math.round((Math.abs(net) / maxAbsNet) * halfH));
        const y = net >= 0 ? zeroY - h : zeroY;
        const color = net >= 0 ? 'var(--accent-emerald)' : 'var(--accent-rose)';
        const isSelected = idx === activeIdx;
        const isLast = idx === cycles.length - 1;
        return `
          <g data-insight-cycle="${idx}" style="cursor:pointer;">
            <rect x="${(padX + idx * slotWidth).toFixed(1)}" y="${chartTop}" width="${slotWidth.toFixed(1)}" height="${chartHeight + 22}" rx="6" fill="${isSelected ? 'var(--bg-elevated)' : 'transparent'}" opacity="${isSelected ? '0.65' : '0'}" />
            <rect x="${(cx - netBarW / 2).toFixed(1)}" y="${y}" width="${netBarW.toFixed(1)}" height="${h}" rx="3" fill="${color}" opacity="${isSelected ? '1' : '0.72'}">
              <title>${escapeText(c.label)} Net: ${formatMoney(net)}</title>
            </rect>
            <text x="${cx.toFixed(1)}" y="${chartBottom + 16}" text-anchor="middle" class="insights-axis-label${isLast || isSelected ? ' is-current' : ''}">${escapeText(c.label)}</text>
          </g>
        `;
      })
      .join('');
  } else {
    const maxVal = Math.max(
      1,
      avgSpent,
      ...cycles.flatMap((c) => [c.incomeMinor, Math.max(0, c.spentMinor)])
    );
    const barWidth = Math.max(8, Math.min(16, (slotWidth - 10) / 2));
    const avgY = avgSpent > 0 ? (chartBottom - Math.round((avgSpent / maxVal) * chartHeight)) : null;

    baselineSvg = `<line x1="${padX}" y1="${chartBottom}" x2="${svgWidth - padX}" y2="${chartBottom}" stroke="var(--border-strong)" stroke-width="1" />`
      + (avgY !== null ? `<line x1="${padX}" y1="${avgY}" x2="${svgWidth - padX}" y2="${avgY}" stroke="var(--text-muted)" stroke-width="1" stroke-dasharray="4 3" opacity="0.65" />` : '');
    legendKeyHtml = `
      <span><i class="insights-key-dot" style="background:var(--accent-emerald);"></i>Income</span>
      <span><i class="insights-key-dot" style="background:var(--accent-primary);"></i>Spent</span>
    `;

    chartBodySvg = cycles
      .map((c, idx) => {
        const cx = padX + idx * slotWidth + slotWidth / 2;
        const incH = Math.max(c.incomeMinor > 0 ? 3 : 0, Math.round((c.incomeMinor / maxVal) * chartHeight));
        const spPos = Math.max(0, c.spentMinor);
        const spH = Math.max(spPos > 0 ? 3 : 0, Math.round((spPos / maxVal) * chartHeight));
        const incX = cx - barWidth - 1.5;
        const spX = cx + 1.5;
        const isSelected = idx === activeIdx;
        const isLast = idx === cycles.length - 1;
        const spColor = spPos > c.incomeMinor && c.incomeMinor > 0 ? 'var(--accent-rose)' : 'var(--accent-primary)';
        return `
          <g data-insight-cycle="${idx}" style="cursor:pointer;">
            <rect x="${(padX + idx * slotWidth).toFixed(1)}" y="${chartTop}" width="${slotWidth.toFixed(1)}" height="${chartHeight + 22}" rx="6" fill="${isSelected ? 'var(--bg-elevated)' : 'transparent'}" opacity="${isSelected ? '0.65' : '0'}" />
            <rect x="${incX.toFixed(1)}" y="${(chartBottom - incH).toFixed(1)}" width="${barWidth.toFixed(1)}" height="${incH}" rx="3" fill="var(--accent-emerald)" opacity="${isSelected ? '1' : '0.72'}">
              <title>${escapeText(c.label)} Income: ${formatMoney(c.incomeMinor)}</title>
            </rect>
            <rect x="${spX.toFixed(1)}" y="${(chartBottom - spH).toFixed(1)}" width="${barWidth.toFixed(1)}" height="${spH}" rx="3" fill="${spColor}" opacity="${isSelected ? '1' : '0.76'}">
              <title>${escapeText(c.label)} Spent: ${formatMoney(c.spentMinor)}</title>
            </rect>
            <text x="${cx.toFixed(1)}" y="${chartBottom + 16}" text-anchor="middle" class="insights-axis-label${isLast || isSelected ? ' is-current' : ''}">${escapeText(c.label)}</text>
          </g>
        `;
      })
      .join('');
  }

  const activeCycle = cycles[activeIdx] || null;
  const detailHtml = activeCycle
    ? (() => {
        const net = activeCycle.netMinor || 0;
        const netSign = net > 0 ? '+' : net < 0 ? '-' : '';
        const netCls = net >= 0 ? 'text-emerald' : 'text-rose';
        const rateStr = activeCycle.savingsRatePct !== null && activeCycle.savingsRatePct !== undefined
          ? ` (${activeCycle.savingsRatePct}%)`
          : '';
        return `
          <div class="insights-cycle-detail" aria-live="polite">
            <span class="insights-cycle-detail-label">${escapeText(activeCycle.label)}</span>
            <span class="insights-cycle-detail-metrics">
              <span>In <strong>${formatMoney(activeCycle.incomeMinor)}</strong></span>
              <span>Out <strong>${formatMoney(activeCycle.spentMinor)}</strong></span>
              <span class="${netCls}">Net <strong>${netSign}${formatMoney(Math.abs(net))}${rateStr}</strong></span>
            </span>
          </div>
        `;
      })()
    : '';

  card.innerHTML = `
    <div class="insights-trend-head">
      <div class="insights-trend-title-row">
        <h3 class="insights-card-title">Last ${cycles.length} Cycles</h3>
        <div class="insights-mode-toggle" role="group" aria-label="Trend chart mode">
          <button type="button" class="insights-mode-btn${trendMode === 'bars' ? ' active' : ''}" data-trend-mode="bars">Bars</button>
          <button type="button" class="insights-mode-btn${trendMode === 'net' ? ' active' : ''}" data-trend-mode="net">Net</button>
        </div>
      </div>
      <div class="insights-bar-key">${legendKeyHtml}</div>
    </div>
    <div class="insights-bars-wrap">
      <svg viewBox="0 0 ${svgWidth} ${chartBottom + 24}" class="insights-bars-svg"${svgMinWidthStyle} role="img" aria-label="Income versus spending across recent cycles">
        ${baselineSvg}
        ${chartBodySvg}
      </svg>
    </div>
    ${detailHtml}
  `;

  const barsWrap = card.querySelector('.insights-bars-wrap');
  if (barsWrap && barsWrap.scrollWidth > barsWrap.clientWidth && selectedCycleIndex === null) {
    barsWrap.scrollLeft = barsWrap.scrollWidth;
  }
}

function renderPaceCard(data) {
  const card = document.getElementById('insightsPaceCard');
  if (!card) return;
  const pace = data.pace;
  if (!pace) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  const income = data.summary?.totalIncomeMinor || 0;
  const isOverPace = income > 0 && pace.projectedSpentMinor > income;
  const projClass = isOverPace ? 'text-rose' : 'text-emerald';
  const daysLeftText = pace.remainingDays === 0
    ? 'Final day of cycle'
    : `${pace.remainingDays} day${pace.remainingDays === 1 ? '' : 's'} left`;

  card.innerHTML = `
    <div class="insights-pace-head">
      <div>
        <h3 class="insights-card-title">Cycle Pace &amp; Projection</h3>
        <p class="insights-pace-sub">Day ${pace.elapsedDays} of ${pace.totalDays} · ${daysLeftText}</p>
      </div>
      <div class="insights-pace-metrics">
        <span class="insights-pace-stat">
          <span class="insights-stat-label">Daily burn</span>
          <strong>${formatMoney(pace.dailyBurnMinor)}/day</strong>
        </span>
        <span class="insights-pace-stat">
          <span class="insights-stat-label">Projected</span>
          <strong class="${projClass}">${formatMoney(pace.projectedSpentMinor)}</strong>
        </span>
      </div>
    </div>
    <div class="insights-pace-track" role="progressbar" aria-valuenow="${pace.progressPct}" aria-valuemin="0" aria-valuemax="100" aria-label="Cycle days elapsed">
      <div class="insights-pace-fill" style="width:${pace.progressPct}%;"></div>
    </div>
  `;
}

function renderTopExpensesCard(data) {
  const card = document.getElementById('insightsTopExpensesCard');
  if (!card) return;
  const items = data.topExpenses || [];
  if (items.length === 0) {
    card.innerHTML = `<h3 class="insights-card-title">Biggest Expenses</h3>
      <p class="tx-sub" style="padding:1rem 0;">No expenses logged in this cycle yet.</p>`;
    return;
  }

  const rowsHtml = items
    .map((tx) => {
      const label = tx.note ? escapeText(tx.note) : escapeText(tx.categoryName);
      const subParts = [tx.categoryName, tx.occurredOn];
      if (tx.accountName) subParts.push(tx.accountName);
      return `
        <div class="insights-list-row">
          <div class="insights-list-left">
            <span class="insights-legend-dot" style="background:${escapeText(tx.categoryColor || '#6366f1')};"></span>
            <div class="insights-list-text">
              <span class="insights-list-title">${label}</span>
              <span class="insights-list-sub">${escapeText(subParts.join(' · '))}</span>
            </div>
          </div>
          <strong class="insights-list-amount">${formatMoney(tx.amountMinor)}</strong>
        </div>
      `;
    })
    .join('');

  card.innerHTML = `
    <h3 class="insights-card-title">Biggest Expenses</h3>
    <div class="insights-list">${rowsHtml}</div>
  `;
}

function renderWalletsCard(data) {
  const card = document.getElementById('insightsWalletsCard');
  if (!card) return;
  const wallets = data.walletBreakdown || [];
  if (wallets.length === 0) {
    card.innerHTML = `<h3 class="insights-card-title">Spend by Wallet</h3>
      <p class="tx-sub" style="padding:1rem 0;">No wallet spending recorded in this cycle yet.</p>`;
    return;
  }

  const rowsHtml = wallets
    .map((w) => `
      <div class="insights-wallet-row">
        <div class="insights-wallet-head">
          <span class="insights-wallet-name">${escapeText(w.name)}</span>
          <span class="insights-wallet-val">
            <strong>${formatMoney(w.netSpentMinor)}</strong>
            <span class="insights-legend-pct">${w.sharePct}%</span>
          </span>
        </div>
        <div class="insights-wallet-track">
          <div class="insights-wallet-fill" style="width:${Math.max(3, w.sharePct)}%;"></div>
        </div>
      </div>
    `)
    .join('');

  card.innerHTML = `
    <h3 class="insights-card-title">Spend by Wallet</h3>
    <div class="insights-wallet-list">${rowsHtml}</div>
  `;
}

function renderInsights(data) {
  lastInsightsData = data;
  renderSummaryRow(data.summary || {});
  renderPaceCard(data);
  renderDonutCard(data);
  renderTrendCard(data);
  renderTopExpensesCard(data);
  renderWalletsCard(data);
}

export async function loadInsightsWithSkeleton({ force = false } = {}) {
  if (!state.user || isInsightsLoading) return;
  const cycles = state.insightsCycles || 6;
  const key = `${state.activeScope}:${state.referenceDate}:${cycles}`;
  if (!force && lastLoadedKey === key && lastInsightsData) {
    renderInsights(lastInsightsData);
    return;
  }

  isInsightsLoading = true;
  renderInsightsSkeleton();
  try {
    const res = await apiFetch(
      `/api/insights?date=${encodeURIComponent(state.referenceDate)}&cycles=${cycles}`,
      { cache: 'no-store' }
    );
    if (!res.ok) return;
    const data = await res.json();
    lastLoadedKey = key;
    if (selectedCategoryId && !(data.categoryBreakdown || []).some((c) => c.id === selectedCategoryId)) {
      selectedCategoryId = null;
    }
    selectedCycleIndex = null;
    renderInsights(data);
  } catch {
    // non-fatal
  } finally {
    isInsightsLoading = false;
  }
}

export function refreshInsightsIfActive({ force = false } = {}) {
  if (state.activeView !== 'insights' || !state.user) return;
  loadInsightsWithSkeleton({ force });
}

export function invalidateInsightsCache() {
  lastLoadedKey = '';
}

export function initInsightsHandlers() {
  document.getElementById('insightsRangePills')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-insight-cycles]');
    if (!btn) return;
    const nextCycles = Number(btn.dataset.insightCycles) || 6;
    if (nextCycles === state.insightsCycles) return;
    state.insightsCycles = nextCycles;
    document.querySelectorAll('#insightsRangePills [data-insight-cycles]').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.insightCycles) === nextCycles);
    });
    loadInsightsWithSkeleton({ force: true });
  });

  document.getElementById('insightsDonutCard')?.addEventListener('click', (e) => {
    const drillBtn = e.target.closest('[data-drill-cat]');
    if (drillBtn) {
      const catName = drillBtn.dataset.drillCat || '';
      state.searchQuery = catName;
      const searchInput = document.getElementById('activitySearchInput');
      if (searchInput) searchInput.value = catName;
      state.activity.loadedOnce = false;
      switchView('history');
      if (state.user && !state.activity.isLoading) {
        loadActivityPage({ reset: true });
      }
      return;
    }
    const target = e.target.closest('[data-insight-cat], [data-insight-slice]');
    if (!target || !lastInsightsData) return;
    const clickedId = target.dataset.insightCat || target.dataset.insightSlice;
    selectedCategoryId = selectedCategoryId === clickedId ? null : clickedId;
    renderDonutCard(lastInsightsData);
  });

  document.getElementById('insightsTrendCard')?.addEventListener('click', (e) => {
    if (!lastInsightsData) return;
    const modeBtn = e.target.closest('[data-trend-mode]');
    if (modeBtn) {
      const nextMode = modeBtn.dataset.trendMode === 'net' ? 'net' : 'bars';
      if (nextMode !== trendMode) {
        trendMode = nextMode;
        renderTrendCard(lastInsightsData);
      }
      return;
    }
    const cycleGroup = e.target.closest('[data-insight-cycle]');
    if (cycleGroup) {
      const idx = Number(cycleGroup.dataset.insightCycle);
      if (Number.isInteger(idx)) {
        selectedCycleIndex = idx;
        renderTrendCard(lastInsightsData);
      }
    }
  });
}
