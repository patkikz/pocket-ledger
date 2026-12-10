import { state, formatMoney, apiFetch } from './state.js';

let lastInsightsData = null;
let lastLoadedKey = '';
let selectedCategoryId = null;
let isInsightsLoading = false;

function escapeText(value) {
  const span = document.createElement('span');
  span.textContent = value == null ? '' : String(value);
  return span.innerHTML;
}

function renderInsightsSkeleton() {
  const summaryRow = document.getElementById('insightsSummaryRow');
  const donutCard = document.getElementById('insightsDonutCard');
  const trendCard = document.getElementById('insightsTrendCard');
  if (summaryRow) {
    summaryRow.innerHTML = Array.from({ length: 3 })
      .map(() => `<div class="insights-stat-pill"><div class="skeleton-bar" style="width:92px;height:14px;"></div></div>`)
      .join('');
  }
  if (donutCard) {
    donutCard.innerHTML = `<div class="skeleton-bar" style="width:45%;height:14px;margin-bottom:0.85rem;"></div>
      <div class="skeleton-bar" style="width:100%;height:132px;border-radius:12px;"></div>`;
  }
  if (trendCard) {
    trendCard.innerHTML = `<div class="skeleton-bar" style="width:55%;height:14px;margin-bottom:0.85rem;"></div>
      <div class="skeleton-bar" style="width:100%;height:132px;border-radius:12px;"></div>`;
  }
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
      return `<button type="button" class="insights-legend-row${isSelected ? ' selected' : ''}" data-insight-cat="${c.id}">
        <span class="insights-legend-left">
          <span class="insights-legend-dot" style="background:${escapeText(c.color || '#6366f1')};"></span>
          <span class="insights-legend-name">${escapeText(c.name)}</span>
        </span>
        <span class="insights-legend-right">
          <span>${formatMoney(c.netSpentMinor)}</span>
          <span class="insights-legend-pct">${c.sharePct}%</span>
        </span>
      </button>`;
    })
    .join('');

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
  `;
}

function renderTrendCard(data) {
  const card = document.getElementById('insightsTrendCard');
  if (!card) return;
  const cycles = data.cycles || [];
  const avgSpent = data.summary?.avgSpentMinor || 0;
  const maxVal = Math.max(
    1,
    avgSpent,
    ...cycles.flatMap((c) => [c.incomeMinor, Math.max(0, c.spentMinor)])
  );

  const svgWidth = Math.max(320, cycles.length * 54);
  const chartTop = 14;
  const chartHeight = 112;
  const chartBottom = chartTop + chartHeight;
  const padX = 12;
  const slotWidth = cycles.length > 0 ? (svgWidth - padX * 2) / cycles.length : svgWidth;
  const barWidth = Math.max(8, Math.min(16, (slotWidth - 10) / 2));
  const svgMinWidthStyle = cycles.length > 6 ? ` style="min-width:${svgWidth}px;"` : '';

  const barsSvg = cycles
    .map((c, idx) => {
      const cx = padX + idx * slotWidth + slotWidth / 2;
      const incH = Math.max(c.incomeMinor > 0 ? 3 : 0, Math.round((c.incomeMinor / maxVal) * chartHeight));
      const spPos = Math.max(0, c.spentMinor);
      const spH = Math.max(spPos > 0 ? 3 : 0, Math.round((spPos / maxVal) * chartHeight));
      const incX = cx - barWidth - 1.5;
      const spX = cx + 1.5;
      const isLast = idx === cycles.length - 1;
      const spColor = spPos > c.incomeMinor && c.incomeMinor > 0 ? 'var(--accent-rose)' : 'var(--accent-primary)';
      return `
        <g>
          <rect x="${incX.toFixed(1)}" y="${(chartBottom - incH).toFixed(1)}" width="${barWidth.toFixed(1)}" height="${incH}" rx="3" fill="var(--accent-emerald)" opacity="${isLast ? '1' : '0.78'}">
            <title>${escapeText(c.label)} Income: ${formatMoney(c.incomeMinor)}</title>
          </rect>
          <rect x="${spX.toFixed(1)}" y="${(chartBottom - spH).toFixed(1)}" width="${barWidth.toFixed(1)}" height="${spH}" rx="3" fill="${spColor}" opacity="${isLast ? '1' : '0.82'}">
            <title>${escapeText(c.label)} Spent: ${formatMoney(c.spentMinor)}</title>
          </rect>
          <text x="${cx.toFixed(1)}" y="${chartBottom + 16}" text-anchor="middle" class="insights-axis-label${isLast ? ' is-current' : ''}">${escapeText(c.label)}</text>
        </g>
      `;
    })
    .join('');

  const avgY = avgSpent > 0 ? (chartBottom - Math.round((avgSpent / maxVal) * chartHeight)) : null;
  const avgLineSvg = avgY !== null
    ? `<line x1="${padX}" y1="${avgY}" x2="${svgWidth - padX}" y2="${avgY}" stroke="var(--text-muted)" stroke-width="1" stroke-dasharray="4 3" opacity="0.65" />`
    : '';

  card.innerHTML = `
    <div class="insights-trend-head">
      <h3 class="insights-card-title">Last ${cycles.length} Cycles</h3>
      <div class="insights-bar-key">
        <span><i class="insights-key-dot" style="background:var(--accent-emerald);"></i>Income</span>
        <span><i class="insights-key-dot" style="background:var(--accent-primary);"></i>Spent</span>
      </div>
    </div>
    <div class="insights-bars-wrap">
      <svg viewBox="0 0 ${svgWidth} ${chartBottom + 24}" class="insights-bars-svg"${svgMinWidthStyle} role="img" aria-label="Income versus spending across recent cycles">
        <line x1="${padX}" y1="${chartBottom}" x2="${svgWidth - padX}" y2="${chartBottom}" stroke="var(--border-strong)" stroke-width="1" />
        ${avgLineSvg}
        ${barsSvg}
      </svg>
    </div>
  `;

  const barsWrap = card.querySelector('.insights-bars-wrap');
  if (barsWrap && barsWrap.scrollWidth > barsWrap.clientWidth) {
    barsWrap.scrollLeft = barsWrap.scrollWidth;
  }
}

function renderInsights(data) {
  lastInsightsData = data;
  renderSummaryRow(data.summary || {});
  renderDonutCard(data);
  renderTrendCard(data);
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
    const target = e.target.closest('[data-insight-cat], [data-insight-slice]');
    if (!target || !lastInsightsData) return;
    const clickedId = target.dataset.insightCat || target.dataset.insightSlice;
    selectedCategoryId = selectedCategoryId === clickedId ? null : clickedId;
    renderDonutCard(lastInsightsData);
  });
}
