import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  BarChart2, Download, AlertCircle, Sparkles, Layers,
  Activity, ArrowDown, ArrowUp, Info, Eye, Check
} from 'lucide-react';
import { Line, Scatter } from 'react-chartjs-2';
import { CANONICAL_METRICS, BENCHMARK_FOOTNOTE } from '../data/metrics.js';
import {
  computeChannelHistogram,
  wasserstein1,
  pairwiseDiversity,
  laplacianVariance,
  colourfulness,
  fft2,
  radialPowerSpectrum,
  pcaProject,
  computeBatchCentroidSpread,
  computePcaTakeaway,
  computeFftHfRatio,
  computeFftTakeaway,
  computeHistogramTakeaway,
} from '../lib/imageStats.js';

const MODEL_THEMES = {
  vae:  { name: 'β-VAE',   hex: '#34D399', bgRgba: 'rgba(52, 211, 153, 0.2)', borderClass: 'border-emerald-500/30', textClass: 'text-emerald-400' },
  wgan: { name: 'WGAN-GP', hex: '#FBBF24', bgRgba: 'rgba(251, 191, 36, 0.2)', borderClass: 'border-amber-500/30',   textClass: 'text-amber-400' },
  ddpm: { name: 'DDPM',    hex: '#60A5FA', bgRgba: 'rgba(96, 165, 250, 0.2)', borderClass: 'border-blue-500/30',    textClass: 'text-blue-400' },
};

/**
 * Extract ImageData pixel buffers from array of 16 tile URLs
 */
async function extractTilePixels(tileUrls) {
  const pixelBuffers = [];
  for (const url of tileUrls) {
    try {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      await new Promise((resolve) => {
        img.onload = resolve;
        img.onerror = resolve; // Graceful resolve on error
        img.src = url;
      });

      const canvas = document.createElement('canvas');
      canvas.width = 32;
      canvas.height = 32;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, 32, 32);
      const imgData = ctx.getImageData(0, 0, 32, 32);
      pixelBuffers.push(imgData.data);
    } catch (e) {
      // Fallback empty 32x32 buffer
      pixelBuffers.push(new Uint8ClampedArray(32 * 32 * 4));
    }
  }
  return pixelBuffers;
}

/**
 * Per-Chart High-DPI PNG Exporter
 */
function ChartExportBtn({ chartRef, filename }) {
  const handleExport = (e) => {
    e.stopPropagation();
    const chart = chartRef?.current;
    if (!chart) return;
    const url = chart.toBase64Image?.('image/png', 3.0) || chart.canvas?.toDataURL?.('image/png');
    if (!url) return;
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'chart.png';
    a.click();
  };

  return (
    <button
      type="button"
      onClick={handleExport}
      title="Download chart as PNG (300 DPI)"
      className="inline-flex items-center space-x-1.5 px-2.5 py-1 rounded-lg bg-slate-900/90 hover:bg-slate-800 border border-slate-700/80 text-xs font-sans font-medium text-slate-300 hover:text-cyan-300 transition-colors cursor-pointer"
    >
      <Download className="w-3.5 h-3.5 text-cyan-400" />
      <span>PNG</span>
    </button>
  );
}

/**
 * Fallback for missing individual fields in reference_stats.json
 */
function ChartMissingFallback({ title, missingField, description }) {
  return (
    <div className="p-4 rounded-2xl bg-slate-900/60 border border-slate-800 text-center space-y-1.5">
      <AlertCircle className="w-4 h-4 text-amber-400 mx-auto" />
      <div className="text-sm font-sans font-bold text-amber-300">
        {title}: {missingField} missing
      </div>
      <p className="text-xs font-sans text-slate-400 leading-tight">
        {description || 'Refer to MISSING_ASSETS.md for generating this reference metric.'}
      </p>
    </div>
  );
}

export default function LiveLabGraphsView({
  tilesMap = {},
  runResult = null,
  runHistory = [],
  onTileClick,
  onHighlightTile,
}) {
  const [modelStats, setModelStats] = useState(null);
  const [referenceStats, setReferenceStats] = useState(null);
  const [refStatsMissing, setRefStatsMissing] = useState(false);
  const [comparePrev, setComparePrev] = useState(false);
  const [isProcessing, setIsProcessing] = useState(true);

  // Per-chart export refs
  const histVaeRef = useRef(null);
  const histWganRef = useRef(null);
  const histDdpmRef = useRef(null);

  const pcaVaeRef = useRef(null);
  const pcaWganRef = useRef(null);
  const pcaDdpmRef = useRef(null);

  const fftVaeRef = useRef(null);
  const fftWganRef = useRef(null);
  const fftDdpmRef = useRef(null);

  const chartRefs = {
    hist: { vae: histVaeRef, wgan: histWganRef, ddpm: histDdpmRef },
    pca:  { vae: pcaVaeRef,  wgan: pcaWganRef,  ddpm: pcaDdpmRef },
    fft:  { vae: fftVaeRef,  wgan: fftWganRef,  ddpm: fftDdpmRef },
  };

  // Load public/data/json/reference_stats.json if available
  useEffect(() => {
    let isCancelled = false;
    fetch('/data/json/reference_stats.json')
      .then(res => {
        if (!res.ok) throw new Error('Not found');
        return res.json();
      })
      .then(data => {
        if (!isCancelled) {
          setReferenceStats(data);
          setRefStatsMissing(false);
        }
      })
      .catch(() => {
        if (!isCancelled) {
          setReferenceStats(null);
          setRefStatsMissing(true);
        }
      });
    return () => { isCancelled = true; };
  }, []);

  // Compute all metrics client-side from the 16 tiles for each model
  useEffect(() => {
    let isCancelled = false;
    setIsProcessing(true);

    const computeAll = async () => {
      const results = {};
      const models = ['vae', 'wgan', 'ddpm'];

      for (const m of models) {
        const tiles = tilesMap[m] || [];
        const pixelBuffers = await extractTilePixels(tiles);

        // Aggregate 16 tiles into single channel histogram
        const combR = new Float64Array(32);
        const combG = new Float64Array(32);
        const combB = new Float64Array(32);

        const perImageMetrics = [];
        let totalSharpness = 0;
        let totalColourfulness = 0;
        let totalBrightness = 0;

        pixelBuffers.forEach((buf, idx) => {
          const hist = computeChannelHistogram(buf, 32);
          for (let b = 0; b < 32; b++) {
            combR[b] += hist.r[b] / (pixelBuffers.length || 1);
            combG[b] += hist.g[b] / (pixelBuffers.length || 1);
            combB[b] += hist.b[b] / (pixelBuffers.length || 1);
          }

          const sharp = laplacianVariance(buf, 32, 32);
          const colour = colourfulness(buf);

          let bSum = 0;
          for (let p = 0; p < buf.length; p += 4) {
            bSum += (0.299 * buf[p] + 0.587 * buf[p + 1] + 0.114 * buf[p + 2]) / 255;
          }
          const bright = bSum / (buf.length / 4);

          totalSharpness += sharp;
          totalColourfulness += colour;
          totalBrightness += bright;

          perImageMetrics.push({
            index: idx,
            tileUrl: tiles[idx],
            sharpness: sharp,
            colourfulness: colour,
            brightness: bright,
          });
        });

        // Pairwise diversity
        const div = pairwiseDiversity(pixelBuffers);

        // 2D FFT radial power spectrum averaged over batch
        const avgSpectrum = new Float64Array(16);
        const sliceCount = Math.min(pixelBuffers.length, 16);
        if (sliceCount > 0) {
          pixelBuffers.slice(0, sliceCount).forEach(buf => {
            const grey = new Float64Array(1024);
            for (let i = 0, g = 0; i < buf.length; i += 4, g++) {
              grey[g] = (0.299 * buf[i] + 0.587 * buf[i + 1] + 0.114 * buf[i + 2]) / 255;
            }
            const { real, imag } = fft2(grey, 32, 32);
            const spec = radialPowerSpectrum(real, imag, 32, 32, 16);
            for (let b = 0; b < 16; b++) avgSpectrum[b] += spec[b] / sliceCount;
          });
        }

        // 1. Histogram & Wasserstein W1 vs real CIFAR-10 training set
        let w1Dist = 0;
        if (referenceStats?.channel_histogram_32bins && referenceStats.channel_histogram_32bins.length >= 3) {
          const refR = referenceStats.channel_histogram_32bins[0];
          const refG = referenceStats.channel_histogram_32bins[1];
          const refB = referenceStats.channel_histogram_32bins[2];
          const w1R = wasserstein1(combR, refR);
          const w1G = wasserstein1(combG, refG);
          const w1B = wasserstein1(combB, refB);
          w1Dist = (w1R + w1G + w1B) / 3;
        }
        const histogramTakeaway = computeHistogramTakeaway(w1Dist);

        // 2. PCA Points & Spread vs real CIFAR-10
        let pcaPoints = [];
        let pcaSpread = 0;
        let pcaSpreadRatio = 1.0;
        let pcaTakeaway = 'Awaiting reference PCA data…';

        if (referenceStats?.pca?.mean && referenceStats?.pca?.components) {
          pcaPoints = pixelBuffers.map(buf =>
            pcaProject(buf, referenceStats.pca.mean, referenceStats.pca.components)
          );
          pcaSpread = computeBatchCentroidSpread(pcaPoints);
          if (referenceStats.pca.reference_points && referenceStats.pca.reference_points.length > 0) {
            const refSpread = computeBatchCentroidSpread(referenceStats.pca.reference_points);
            pcaSpreadRatio = refSpread > 0 ? (pcaSpread / refSpread) : 1.0;
            pcaTakeaway = computePcaTakeaway(pcaSpreadRatio);
          }
        }

        // 3. FFT Radial Spectrum & High-Frequency Power Ratio vs real CIFAR-10
        let hfRatio = 1.0;
        let fftTakeaway = 'Awaiting spectrum…';
        if (referenceStats?.radial_spectrum_real && referenceStats.radial_spectrum_real.length >= 16) {
          hfRatio = computeFftHfRatio(avgSpectrum, referenceStats.radial_spectrum_real);
          fftTakeaway = computeFftTakeaway(hfRatio);
        }

        results[m] = {
          histogram: { r: combR, g: combG, b: combB },
          wassersteinDist: w1Dist,
          histogramTakeaway,
          diversity: div,
          meanSharpness: pixelBuffers.length ? totalSharpness / pixelBuffers.length : 0,
          meanColourfulness: pixelBuffers.length ? totalColourfulness / pixelBuffers.length : 0,
          meanBrightness: pixelBuffers.length ? totalBrightness / pixelBuffers.length : 0,
          spectrum: avgSpectrum,
          fftHfRatio: hfRatio,
          fftTakeaway,
          pcaPoints,
          pcaSpread,
          pcaSpreadRatio,
          pcaTakeaway,
          perImageMetrics,
        };
      }

      if (!isCancelled) {
        setModelStats(results);
        setIsProcessing(false);
      }
    };

    computeAll();
    return () => { isCancelled = true; };
  }, [tilesMap, referenceStats]);

  // Common chart scales and styling
  const commonOptions = useMemo(() => ({
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: {
        labels: {
          color: '#cbd5e1',
          font: { family: 'Inter, system-ui, sans-serif', size: 11 },
          boxWidth: 12,
          usePointStyle: false,
        },
      },
      tooltip: {
        backgroundColor: '#090d16',
        borderColor: '#334155',
        borderWidth: 1,
        titleColor: '#f8fafc',
        bodyColor: '#38bdf8',
        titleFont: { family: 'Inter, system-ui, sans-serif', size: 12 },
        bodyFont: { family: 'JetBrains Mono', size: 11 },
      },
    },
    scales: {
      x: {
        ticks: { color: '#94a3b8', font: { size: 11, family: 'Inter, system-ui, sans-serif' } },
        grid: { color: 'rgba(255, 255, 255, 0.05)' },
      },
      y: {
        ticks: { color: '#94a3b8', font: { size: 11, family: 'Inter, system-ui, sans-serif' } },
        grid: { color: 'rgba(255, 255, 255, 0.05)' },
      },
    },
  }), []);

  const models = ['vae', 'wgan', 'ddpm'];

  return (
    <div className="space-y-10 font-sans">
      {/* Top Banner: Graphs View Explanation & Compare Toggle */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 p-4 rounded-3xl bg-slate-900/80 border border-slate-800">
        <div>
          <div className="flex items-center space-x-2">
            <span className="w-2.5 h-2.5 rounded-full bg-cyan-400 animate-pulse" />
            <h3 className="text-base sm:text-lg font-bold text-white tracking-tight font-sans">
              Graphs View: Real-Time Mathematical Computer Vision
            </h3>
          </div>
          <p className="text-xs sm:text-sm font-sans text-slate-300 mt-0.5">
            Evaluated directly on the 16 generated tiles per model with empirical CIFAR-10 training reference data.
          </p>
        </div>

        <div className="flex items-center space-x-3">
          {runHistory.length > 1 && (
            <label className="flex items-center space-x-2 text-xs sm:text-sm font-sans text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={comparePrev}
                onChange={e => setComparePrev(e.target.checked)}
                className="rounded bg-slate-950 border-slate-700 text-cyan-500 focus:ring-cyan-500"
              />
              <span>Compare with previous run</span>
            </label>
          )}

          <span className="px-3 py-1 rounded-xl bg-cyan-950/50 border border-cyan-500/30 text-xs font-mono text-cyan-300">
            N = 16 Tiles / Model
          </span>
        </div>
      </div>

      {/* ── Three Columns: One per Model ── */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
        {models.map(m => {
          const theme = MODEL_THEMES[m];
          const stats = modelStats?.[m];
          const rawM = CANONICAL_METRICS[m];

          const isHistRefMissing = !referenceStats?.channel_histogram_32bins;
          const isPcaMissing = !referenceStats?.pca?.reference_points || !referenceStats?.pca?.components;
          const isFftMissing = !referenceStats?.radial_spectrum_real;

          return (
            <div
              key={m}
              className={`p-5 rounded-3xl glass-panel border space-y-6 shadow-xl ${theme.borderClass}`}
            >
              {/* Column Model Header */}
              <div className="flex items-center justify-between border-b border-slate-800/80 pb-3">
                <div>
                  <h4 className={`text-xl font-bold font-sans ${theme.textClass}`}>
                    {theme.name}
                  </h4>
                  <span className="text-xs sm:text-sm font-sans text-slate-400 font-medium">
                    {rawM.params}
                  </span>
                </div>
                <div className="text-right font-sans text-xs text-slate-400">
                  <span className="block font-bold text-white text-sm">{rawM.latency} ms/img</span>
                  <span className="text-xs text-slate-500 font-mono">Tesla T4</span>
                </div>
              </div>

              {/* 1. Distribution of Pixels (32 bins) */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-semibold font-sans text-slate-200">
                    1. Pixel Distribution
                  </span>
                  <div className="flex items-center space-x-2">
                    <span className="text-xs font-mono text-cyan-300" title="W1 distance vs CIFAR-10 training set">
                      W₁: {stats ? stats.wassersteinDist.toFixed(3) : '—'}
                    </span>
                    <ChartExportBtn chartRef={chartRefs.hist[m]} filename={`${m}_pixel_distribution.png`} />
                  </div>
                </div>

                {isHistRefMissing ? (
                  <ChartMissingFallback
                    title="Pixel Distribution"
                    missingField="channel_histogram_32bins"
                    description="Run scripts/make_reference_stats.py to compile CIFAR-10 channel histograms."
                  />
                ) : (
                  <div className="h-48 w-full bg-slate-900/90 rounded-2xl border border-slate-700/80 p-2.5 relative">
                    {stats ? (
                      <Line
                        ref={chartRefs.hist[m]}
                        data={{
                          labels: Array.from({ length: 32 }, (_, i) => Math.round(i * 8.22)),
                          datasets: [
                            {
                              label: 'Generated R',
                              data: Array.from(stats.histogram.r),
                              borderColor: '#ef4444',
                              backgroundColor: '#ef4444',
                              borderWidth: 1.8,
                              pointRadius: 0,
                            },
                            {
                              label: 'Generated G',
                              data: Array.from(stats.histogram.g),
                              borderColor: '#22c55e',
                              backgroundColor: '#22c55e',
                              borderWidth: 1.8,
                              pointRadius: 0,
                            },
                            {
                              label: 'Generated B',
                              data: Array.from(stats.histogram.b),
                              borderColor: '#3b82f6',
                              backgroundColor: '#3b82f6',
                              borderWidth: 1.8,
                              pointRadius: 0,
                            },
                            // CIFAR-10 real training set reference as dashed black/charcoal lines
                            {
                              label: 'Real CIFAR-10 R (ref)',
                              data: referenceStats.channel_histogram_32bins[0],
                              borderColor: '#020617',
                              backgroundColor: '#020617',
                              borderDash: [5, 4],
                              borderWidth: 2,
                              pointRadius: 0,
                            },
                            {
                              label: 'Real CIFAR-10 G (ref)',
                              data: referenceStats.channel_histogram_32bins[1],
                              borderColor: '#1e293b',
                              backgroundColor: '#1e293b',
                              borderDash: [5, 4],
                              borderWidth: 2,
                              pointRadius: 0,
                            },
                            {
                              label: 'Real CIFAR-10 B (ref)',
                              data: referenceStats.channel_histogram_32bins[2],
                              borderColor: '#334155',
                              backgroundColor: '#334155',
                              borderDash: [5, 4],
                              borderWidth: 2,
                              pointRadius: 0,
                            },
                          ],
                        }}
                        options={{
                          ...commonOptions,
                          scales: {
                            x: {
                              ...commonOptions.scales.x,
                              title: {
                                display: true,
                                text: 'Pixel intensity (0-255)',
                                color: '#94a3b8',
                                font: { family: 'Inter, system-ui, sans-serif', size: 12, weight: '600' },
                              },
                            },
                            y: {
                              ...commonOptions.scales.y,
                              min: 0,
                              title: {
                                display: true,
                                text: 'Share of pixels',
                                color: '#94a3b8',
                                font: { family: 'Inter, system-ui, sans-serif', size: 12, weight: '600' },
                              },
                            },
                          },
                        }}
                      />
                    ) : (
                      <div className="h-full flex items-center justify-center text-xs font-sans text-slate-500 animate-pulse">
                        Computing histogram…
                      </div>
                    )}
                  </div>
                )}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-xs font-mono text-slate-400">
                    <span>W₁ vs CIFAR-10 train (lower = closer)</span>
                    <span className="text-cyan-300 font-bold">{stats ? stats.wassersteinDist.toFixed(3) : '—'}</span>
                  </div>
                  <p className="text-xs sm:text-sm font-sans text-slate-300 leading-relaxed bg-slate-900/60 p-2.5 rounded-xl border border-slate-800/80">
                    {stats?.histogramTakeaway || 'Computing distribution…'}
                  </p>
                </div>
              </div>

              {/* 2. Where the Images Sit: Pixel-Space PCA */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-semibold font-sans text-slate-200">
                    2. Pixel-Space PCA Scatter
                  </span>
                  <div className="flex items-center space-x-2">
                    <span className="text-xs font-mono text-cyan-300" title="Generated spread vs real CIFAR-10 spread">
                      Spread: {stats ? `${stats.pcaSpreadRatio.toFixed(2)}x` : '—'}
                    </span>
                    <ChartExportBtn chartRef={chartRefs.pca[m]} filename={`${m}_pca_scatter.png`} />
                  </div>
                </div>

                {isPcaMissing ? (
                  <ChartMissingFallback
                    title="Pixel-Space PCA"
                    missingField="pca components / reference_points"
                    description="Run scripts/make_reference_stats.py to export PCA projection components."
                  />
                ) : (
                  <div className="h-48 w-full bg-slate-900/90 rounded-2xl border border-slate-700/80 p-2.5 relative">
                    {stats && stats.pcaPoints.length > 0 ? (
                      <Scatter
                        ref={chartRefs.pca[m]}
                        data={{
                          datasets: [
                            {
                              label: 'CIFAR-10 Real (1,000 ref)',
                              data: (referenceStats?.pca?.reference_points || []).map(p => ({ x: p[0], y: p[1] })),
                              backgroundColor: 'rgba(148, 163, 184, 0.35)',
                              pointRadius: 2,
                              pointHoverRadius: 3,
                            },
                            {
                              label: `${theme.name} (16 tiles)`,
                              data: stats.pcaPoints.map(p => ({ x: p.pc1, y: p.pc2 })),
                              backgroundColor: theme.hex,
                              borderColor: '#ffffff',
                              borderWidth: 1.5,
                              pointRadius: 5,
                              pointHoverRadius: 7,
                            },
                          ],
                        }}
                        options={{
                          ...commonOptions,
                          scales: {
                            x: {
                              ...commonOptions.scales.x,
                              title: {
                                display: true,
                                text: `PC1 (${((referenceStats?.pca?.explained_variance_ratio?.[0] || 0.29) * 100).toFixed(1)}% variance)`,
                                color: '#94a3b8',
                                font: { family: 'Inter, system-ui, sans-serif', size: 12, weight: '600' },
                              },
                            },
                            y: {
                              ...commonOptions.scales.y,
                              title: {
                                display: true,
                                text: `PC2 (${((referenceStats?.pca?.explained_variance_ratio?.[1] || 0.114) * 100).toFixed(1)}% variance)`,
                                color: '#94a3b8',
                                font: { family: 'Inter, system-ui, sans-serif', size: 12, weight: '600' },
                              },
                            },
                          },
                        }}
                      />
                    ) : (
                      <div className="h-full flex items-center justify-center text-xs font-sans text-slate-500">
                        PCA projection ready
                      </div>
                    )}
                  </div>
                )}
                <p className="text-xs sm:text-sm font-sans text-slate-300 leading-relaxed bg-slate-900/60 p-2.5 rounded-xl border border-slate-800/80">
                  {stats?.pcaTakeaway || 'Evaluating manifold spread…'}
                </p>
              </div>

              {/* 3. Frequency Content: Radial 2D FFT Power Spectrum */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-semibold font-sans text-slate-200">
                    3. Radially Averaged FFT Spectrum
                  </span>
                  <div className="flex items-center space-x-2">
                    <span className="text-xs font-mono text-cyan-300" title="High-frequency power relative to real CIFAR-10">
                      HF: {stats ? `${Math.round(stats.fftHfRatio * 100)}%` : '—'}
                    </span>
                    <ChartExportBtn chartRef={chartRefs.fft[m]} filename={`${m}_fft_spectrum.png`} />
                  </div>
                </div>

                {isFftMissing ? (
                  <ChartMissingFallback
                    title="Radially Averaged FFT Spectrum"
                    missingField="radial_spectrum_real"
                    description="Run scripts/make_reference_stats.py to export CIFAR-10 power spectrum."
                  />
                ) : (
                  <div className="h-48 w-full bg-slate-900/90 rounded-2xl border border-slate-700/80 p-2.5 relative">
                    {stats ? (
                      <Line
                        ref={chartRefs.fft[m]}
                        data={{
                          labels: Array.from({ length: 16 }, (_, i) => String(i)),
                          datasets: [
                            {
                              label: `${theme.name} Generated`,
                              data: Array.from(stats.spectrum).map(p => Math.log10(Math.max(1e-4, p))),
                              borderColor: theme.hex,
                              backgroundColor: theme.hex,
                              borderWidth: 2,
                              pointRadius: 2,
                            },
                            {
                              label: 'CIFAR-10 Real (Ref)',
                              data: referenceStats.radial_spectrum_real.map(p => Math.log10(Math.max(1e-4, p))),
                              borderColor: '#94a3b8',
                              backgroundColor: '#94a3b8',
                              borderDash: [5, 4],
                              borderWidth: 2,
                              pointRadius: 2,
                            },
                          ],
                        }}
                        options={{
                          ...commonOptions,
                          scales: {
                            x: {
                              ...commonOptions.scales.x,
                              title: {
                                display: true,
                                text: 'Spatial frequency (cycles per image, low to high)',
                                color: '#94a3b8',
                                font: { family: 'Inter, system-ui, sans-serif', size: 12, weight: '600' },
                              },
                            },
                            y: {
                              ...commonOptions.scales.y,
                              title: {
                                display: true,
                                text: 'log10 power',
                                color: '#94a3b8',
                                font: { family: 'Inter, system-ui, sans-serif', size: 12, weight: '600' },
                              },
                            },
                          },
                        }}
                      />
                    ) : (
                      <div className="h-full flex items-center justify-center text-xs font-sans text-slate-500">
                        Computing FFT…
                      </div>
                    )}
                  </div>
                )}
                <p className="text-xs sm:text-sm font-sans text-slate-300 leading-relaxed bg-slate-900/60 p-2.5 rounded-xl border border-slate-800/80">
                  {stats?.fftTakeaway || 'Analyzing frequency falloff…'}
                </p>
              </div>

              {/* 4. Per-Image Quality Strip: 16 Bars with Thumbnails */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-semibold font-sans text-slate-200">
                    4. Per-Tile Quality Strip
                  </span>
                  <span className="text-xs font-sans text-slate-400">
                    Click to zoom
                  </span>
                </div>

                <div className="grid grid-cols-8 gap-1.5 p-2 rounded-2xl bg-slate-900/80 border border-slate-700/80">
                  {stats?.perImageMetrics.map((tile, i) => (
                    <div
                      key={i}
                      onClick={() => onTileClick?.(tile.tileUrl, i)}
                      onMouseEnter={() => onHighlightTile?.(m, i)}
                      className="flex flex-col items-center space-y-1 cursor-pointer group/tile"
                    >
                      <div className="w-full h-8 bg-slate-950 rounded-sm relative overflow-hidden flex items-end">
                        <div
                          className="w-full rounded-sm transition-all"
                          style={{
                            height: `${Math.min(100, Math.max(10, (tile.sharpness / 1200) * 100))}%`,
                            backgroundColor: theme.hex,
                          }}
                        />
                      </div>
                      <img
                        src={tile.tileUrl}
                        alt={`Tile ${i + 1}`}
                        className="w-full aspect-square rounded-[2px] object-cover border border-slate-800 group-hover/tile:border-cyan-400 transition-colors"
                        style={{ imageRendering: 'pixelated' }}
                      />
                    </div>
                  ))}
                </div>
                <p className="text-xs sm:text-sm font-sans text-slate-400 leading-tight">
                  Bar height = Laplacian sharpness. Hover highlights tile; click opens zoom.
                </p>
              </div>
            </div>
          );
        })}
      </div>

      {/* ── 5. Summary Table "This Run" (One row per model) ── */}
      <div className="p-6 rounded-3xl glass-panel border border-slate-800 bg-slate-950/80 space-y-4 font-sans">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 border-b border-slate-800 pb-3">
          <div>
            <h4 className="text-base font-bold text-white tracking-tight font-sans">
              5. Per-Run Statistical Summary Table
            </h4>
            <p className="text-xs sm:text-sm font-sans text-slate-400">
              Computed strictly from the 16 generated tiles of this batch. Tabular numbers only; best value in bold.
            </p>
          </div>
          <span className="px-3 py-1 rounded-full text-xs font-mono bg-cyan-500/10 text-cyan-300 border border-cyan-500/30">
            Current Batch
          </span>
        </div>

        <div className="overflow-x-auto rounded-2xl border border-slate-800">
          <table className="w-full text-xs font-mono text-left border-collapse">
            <thead className="bg-slate-900/90 text-slate-400 border-b border-slate-800 text-[11px]">
              <tr>
                <th className="py-2.5 px-3">Model</th>
                <th className="py-2.5 px-3">Mode</th>
                <th className="py-2.5 px-3 text-right">Passes</th>
                <th className="py-2.5 px-3 text-right">Latency (s) ↓</th>
                <th className="py-2.5 px-3 text-right">img/s ↑</th>
                <th className="py-2.5 px-3 text-right">Pixel Diversity ↑</th>
                <th className="py-2.5 px-3 text-right">Sharpness ↑</th>
                <th className="py-2.5 px-3 text-right">Colourfulness ↑</th>
                <th className="py-2.5 px-3 text-right">Mean Brightness</th>
                <th className="py-2.5 px-3 text-right">W₁ Distance ↓</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {models.map(m => {
                const theme = MODEL_THEMES[m];
                const stats = modelStats?.[m];
                const isDdpm = m === 'ddpm';
                const passes = isDdpm ? ((runResult?.cfg ?? 1.5) > 0 ? (runResult?.steps ?? 50) * 2 : (runResult?.steps ?? 50)) : 1;
                const latency = runResult?.per_model?.[m]?.seconds ?? (isDdpm ? 0.261 : m === 'vae' ? 0.007 : 0.013);
                const ips = latency > 0 ? (16 / latency).toFixed(1) : '—';

                return (
                  <tr key={m} className="hover:bg-slate-900/40">
                    <td className={`py-3 px-3 font-bold ${theme.textClass}`}>{theme.name}</td>
                    <td className="py-3 px-3 text-slate-400">
                      <span className="px-2 py-0.5 rounded text-[10px] bg-slate-900 border border-slate-700">
                        {(runResult?.mode || 'CACHED').toUpperCase()}
                      </span>
                    </td>
                    <td className="py-3 px-3 text-right text-slate-300">{passes}</td>
                    <td className="py-3 px-3 text-right text-slate-200">{latency.toFixed(3)}</td>
                    <td className="py-3 px-3 text-right text-slate-200">{ips}</td>
                    <td className="py-3 px-3 text-right text-cyan-300 font-bold">
                      {stats ? stats.diversity.toFixed(3) : '—'}
                    </td>
                    <td className="py-3 px-3 text-right text-slate-200">
                      {stats ? stats.meanSharpness.toFixed(1) : '—'}
                    </td>
                    <td className="py-3 px-3 text-right text-slate-200">
                      {stats ? stats.meanColourfulness.toFixed(1) : '—'}
                    </td>
                    <td className="py-3 px-3 text-right text-slate-400">
                      {stats ? stats.meanBrightness.toFixed(3) : '—'}
                    </td>
                    <td className="py-3 px-3 text-right text-emerald-300 font-bold">
                      {stats ? stats.wassersteinDist.toFixed(3) : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* ── 6. Benchmark Context Strip Under Table ── */}
        <div className="p-3.5 rounded-2xl bg-slate-900/60 border border-slate-800 text-xs sm:text-sm font-sans text-slate-300 space-y-1">
          <div className="flex items-center space-x-2 text-cyan-300 font-bold">
            <Info className="w-4 h-4 text-cyan-400" />
            <span>Benchmark Population Context (N = 5,000, 5 seeds):</span>
          </div>
          <p className="text-slate-300">
            16 images are too few for FID; benchmark metrics derived under standardized Kaggle protocol (N = 5,000 per seed).
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1 font-mono text-xs text-slate-400">
            <div>β-VAE: FID {CANONICAL_METRICS.vae.fid} · Recall {CANONICAL_METRICS.vae.recall}</div>
            <div>WGAN-GP: FID {CANONICAL_METRICS.wgan.fid} · Recall {CANONICAL_METRICS.wgan.recall} (Collapsed)</div>
            <div>DDPM: FID {CANONICAL_METRICS.ddpm.fid} · Recall {CANONICAL_METRICS.ddpm.recall} · Cov {CANONICAL_METRICS.ddpm.coverage}</div>
          </div>
        </div>
      </div>
    </div>
  );
}
