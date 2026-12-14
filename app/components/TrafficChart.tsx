import { Modal, Tab, TabList, Tabs, Tile } from "@carbon/react";
import { ComboChart } from "@carbon/charts-react";
import "@carbon/charts/styles.css";
import {
  Alignments,
  ChartTypes,
  ScaleTypes,
  type ComboChartOptions,
} from "@carbon/charts";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { dataSource } from "~/api/datasource";
import { LatencyPlaceholder } from "~/components/ChartPlaceholder";
import { buildChartLocale, formatChartTime } from "~/lib/chart-i18n";
import { formatBytes, formatRate } from "~/lib/format";
import { queryKeys } from "~/lib/query-client";
import { useAppearanceStore } from "~/stores/appearance";
import { useNodesStore } from "~/stores/nodes";
import type { LoadRecord } from "~/types/komari";

type RangeKey = "1h" | "6h" | "12h" | "1d";

interface TrafficChartProps {
  uuid: string;
}

interface TrafficSample {
  date: Date;
  upRate: number;
  downRate: number;
  cumUp: number;
  cumDown: number;
}

interface TrafficChartModel {
  samples: TrafficSample[];
  totalUp: number;
  totalDown: number;
}

interface ComboDatum {
  group: string;
  date: Date;
  rate?: number;
  total?: number;
}

const RANGES: Array<{ key: RangeKey; hours: number }> = [
  { key: "1h", hours: 1 },
  { key: "6h", hours: 6 },
  { key: "12h", hours: 12 },
  { key: "1d", hours: 24 },
];

const COLOR_UPLOAD_RATE = "#24a148";
const COLOR_DOWNLOAD_RATE = "var(--cds-interactive)";
const COLOR_CUM_UPLOAD = "#42be65";
const COLOR_CUM_DOWNLOAD = "#4589ff";

function downsample<T>(items: T[], maxPoints: number): T[] {
  if (items.length <= maxPoints) return items;
  const step = Math.ceil(items.length / maxPoints);
  const out: T[] = [];
  for (let i = 0; i < items.length; i += step) out.push(items[i]);
  const last = items[items.length - 1];
  if (out[out.length - 1] !== last) out.push(last);
  return out;
}

function buildTrafficModel(records: LoadRecord[], hours: number): TrafficChartModel {
  const sorted = records
    .map((record) => ({
      record,
      ts: Date.parse(record.time),
    }))
    .filter((item) => Number.isFinite(item.ts))
    .sort((a, b) => a.ts - b.ts);

  if (sorted.length === 0) {
    return { samples: [], totalUp: 0, totalDown: 0 };
  }

  // Prefer monotonic byte counters when the backend populates them in history records;
  // otherwise fall back to trapezoidal integration of net_out / net_in rates.
  let counterCount = 0;
  let hasCounterDelta = false;
  for (let i = 0; i < sorted.length; i += 1) {
    const r = sorted[i].record;
    if (r.net_total_up > 0 || r.net_total_down > 0) counterCount += 1;
    if (i > 0) {
      const prev = sorted[i - 1].record;
      if (
        r.net_total_up !== prev.net_total_up ||
        r.net_total_down !== prev.net_total_down
      ) {
        hasCounterDelta = true;
      }
    }
  }
  const useCounters = counterCount >= 2 && hasCounterDelta;

  const expectedIntervalSec = hours <= 4 ? 60 : hours > 120 ? 3600 : 900;
  const maxGapSec = Math.max(300, expectedIntervalSec * 3);

  let cumUp = 0;
  let cumDown = 0;
  const rawSamples: TrafficSample[] = [];

  for (let i = 0; i < sorted.length; i += 1) {
    const { record: curr, ts } = sorted[i];
    const upRate = Math.max(0, curr.net_out || 0);
    const downRate = Math.max(0, curr.net_in || 0);

    if (i > 0) {
      const prevItem = sorted[i - 1];
      const prev = prevItem.record;
      const dtSec = (ts - prevItem.ts) / 1000;

      if (dtSec > 0) {
        const rateDeltaUp =
          dtSec <= maxGapSec ? ((Math.max(0, prev.net_out || 0) + upRate) / 2) * dtSec : 0;
        const rateDeltaDown =
          dtSec <= maxGapSec ? ((Math.max(0, prev.net_in || 0) + downRate) / 2) * dtSec : 0;

        if (useCounters) {
          const dUp =
            curr.net_total_up >= prev.net_total_up
              ? curr.net_total_up - prev.net_total_up
              : rateDeltaUp;
          const dDown =
            curr.net_total_down >= prev.net_total_down
              ? curr.net_total_down - prev.net_total_down
              : rateDeltaDown;
          cumUp += Math.max(0, dUp);
          cumDown += Math.max(0, dDown);
        } else {
          cumUp += Math.max(0, rateDeltaUp);
          cumDown += Math.max(0, rateDeltaDown);
        }
      }
    }

    rawSamples.push({
      date: new Date(ts),
      upRate,
      downRate,
      cumUp,
      cumDown,
    });
  }

  return {
    samples: downsample(rawSamples, 150),
    totalUp: cumUp,
    totalDown: cumDown,
  };
}

export function TrafficChart({ uuid }: TrafficChartProps) {
  const { t, i18n } = useTranslation();
  const carbonTheme = useAppearanceStore((s) => s.carbonTheme);
  const theme = carbonTheme === "g100" ? "g100" : "g10";
  const language = i18n.language;
  const chartLocale = useMemo(
    () =>
      buildChartLocale(language, {
        group: t("chart.group"),
        total: t("chart.total"),
      }),
    [language, t],
  );
  const preserve = useNodesStore(
    (s) => s.publicSettings?.record_preserve_time ?? 24,
  );
  const chartHours = useNodesStore((s) => s.chartHours);

  const availableRanges = useMemo(
    () => RANGES.filter((r) => r.hours <= Math.max(preserve, 1)),
    [preserve],
  );

  const initialRange = useMemo((): RangeKey => {
    const h = chartHours;
    const pick = (k: RangeKey) =>
      availableRanges.some((r) => r.key === k) ? k : null;
    if (h <= 1) return pick("1h") ?? availableRanges[0]?.key ?? "1h";
    if (h <= 6) return pick("6h") ?? pick("1h") ?? "1h";
    if (h <= 12) return pick("12h") ?? pick("6h") ?? "1h";
    return pick("1d") ?? pick("12h") ?? pick("6h") ?? "1h";
  }, [chartHours, availableRanges]);

  const [range, setRange] = useState<RangeKey>(initialRange);
  const [dialogOpen, setDialogOpen] = useState(false);
  const dialogLauncherRef = useRef<HTMLElement | null>(null);
  const dialogWasOpenRef = useRef(false);

  useEffect(() => {
    const wasOpen = dialogWasOpenRef.current;
    dialogWasOpenRef.current = dialogOpen;
    if (!wasOpen || dialogOpen) return;
    const frame = window.requestAnimationFrame(() => {
      dialogLauncherRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [dialogOpen]);

  useEffect(() => {
    if (!availableRanges.some((r) => r.key === range)) {
      setRange(availableRanges[0]?.key ?? "1h");
    }
  }, [availableRanges, range]);

  const hours =
    availableRanges.find((r) => r.key === range)?.hours ??
    availableRanges[0]?.hours ??
    1;
  const rangeIndex = Math.max(
    0,
    availableRanges.findIndex((r) => r.key === range),
  );

  const trafficQuery = useQuery({
    queryKey: queryKeys.loadRecords(uuid, hours, "history"),
    queryFn: ({ signal }) => dataSource.getLoadRecords(uuid, hours, signal),
    staleTime: 0,
    gcTime: 60_000,
  });

  const loading = trafficQuery.isPending || trafficQuery.isFetching;

  const model = useMemo(
    () => buildTrafficModel(trafficQuery.data?.records ?? [], hours),
    [trafficQuery.data, hours],
  );

  const uploadRateLabel = t("metrics.uploadRate");
  const downloadRateLabel = t("metrics.downloadRate");
  const cumUploadLabel = t("metrics.cumulativeUpload");
  const cumDownloadLabel = t("metrics.cumulativeDownload");

  const chartData = useMemo<ComboDatum[]>(() => {
    const out: ComboDatum[] = [];
    for (const s of model.samples) {
      out.push({ group: uploadRateLabel, date: s.date, rate: s.upRate });
      out.push({ group: downloadRateLabel, date: s.date, rate: s.downRate });
      out.push({ group: cumUploadLabel, date: s.date, total: s.cumUp });
      out.push({ group: cumDownloadLabel, date: s.date, total: s.cumDown });
    }
    return out;
  }, [
    model.samples,
    uploadRateLabel,
    downloadRateLabel,
    cumUploadLabel,
    cumDownloadLabel,
  ]);

  const options = useMemo<ComboChartOptions>(
    () => ({
      title: "",
      axes: {
        bottom: {
          mapsTo: "date",
          scaleType: ScaleTypes.TIME,
          ticks: {
            number: 10,
            formatter: (tick: number | Date) => formatChartTime(language, tick),
          },
          title: t("chart.time"),
        },
        left: {
          mapsTo: "rate",
          scaleType: ScaleTypes.LINEAR,
          includeZero: true,
          title: t("metrics.rate"),
          correspondingDatasets: [uploadRateLabel, downloadRateLabel],
          ticks: {
            formatter: (tick: number | Date) => formatRate(Number(tick)),
          },
        },
        right: {
          mapsTo: "total",
          scaleType: ScaleTypes.LINEAR,
          includeZero: true,
          title: t("metrics.traffic"),
          correspondingDatasets: [cumUploadLabel, cumDownloadLabel],
          ticks: {
            formatter: (tick: number | Date) => formatBytes(Number(tick)),
          },
        },
      },
      comboChartTypes: [
        {
          type: ChartTypes.AREA,
          correspondingDatasets: [uploadRateLabel, downloadRateLabel],
          options: {
            points: { enabled: false, radius: 0 },
          },
        },
        {
          type: ChartTypes.LINE,
          correspondingDatasets: [cumUploadLabel, cumDownloadLabel],
          options: {
            points: { enabled: false, radius: 0 },
          },
        },
      ],
      curve: "curveNatural",
      height: "320px",
      theme,
      timeScale: { addSpaceOnEdges: 0 },
      toolbar: { enabled: false },
      legend: {
        enabled: true,
        alignment: Alignments.CENTER,
        position: "bottom" as const,
      },
      grid: { x: { enabled: false }, y: { enabled: true } },
      points: { enabled: false, radius: 0 },
      color: {
        scale: {
          [uploadRateLabel]: COLOR_UPLOAD_RATE,
          [downloadRateLabel]: COLOR_DOWNLOAD_RATE,
          [cumUploadLabel]: COLOR_CUM_UPLOAD,
          [cumDownloadLabel]: COLOR_CUM_DOWNLOAD,
        },
      },
      locale: chartLocale,
      tooltip: {
        valueFormatter: (value: unknown, label: string) => {
          if (value instanceof Date) return formatChartTime(language, value);
          if (typeof value === "number" && Number.isFinite(value)) {
            if (
              label === cumUploadLabel ||
              label === cumDownloadLabel ||
              label === t("metrics.traffic")
            ) {
              return formatBytes(value);
            }
            return formatRate(value);
          }
          if (typeof value === "string") return formatChartTime(language, value);
          return String(value ?? "");
        },
      },
    }),
    [
      theme,
      language,
      chartLocale,
      t,
      uploadRateLabel,
      downloadRateLabel,
      cumUploadLabel,
      cumDownloadLabel,
    ],
  );

  const rangeLabels: Record<RangeKey, string> = {
    "1h": t("detail.range1h"),
    "6h": t("detail.range6h"),
    "12h": t("detail.range12h"),
    "1d": t("detail.range1d"),
  };

  const hasData = model.samples.length > 0;
  const headingText = t("detail.trafficChartTitle", {
    range: rangeLabels[range],
  });

  const renderToolbar = () => (
    <div className="traffic-chart-panel__toolbar">
      <div className="traffic-chart-panel__tabs">
        <Tabs
          selectedIndex={rangeIndex}
          onChange={({ selectedIndex: index }) => {
            setRange(availableRanges[index]?.key ?? "1h");
          }}
        >
          <TabList
            aria-label={t("detail.trafficChart")}
            contained
            className="chart-range-tabs"
          >
            {availableRanges.map((r) => (
              <Tab key={r.key}>{rangeLabels[r.key]}</Tab>
            ))}
          </TabList>
        </Tabs>
      </div>
      {hasData ? (
        <div className="traffic-chart-panel__summary numeric">
          <span className="traffic-chart-panel__total is-up">
            ↑ {formatBytes(model.totalUp)}
          </span>
          <span className="traffic-chart-panel__total is-down">
            ↓ {formatBytes(model.totalDown)}
          </span>
        </div>
      ) : null}
    </div>
  );

  return (
    <div id="traffic-chart" className="traffic-chart-panel">
      {renderToolbar()}

      {loading ? (
        <LatencyPlaceholder variant="chart" />
      ) : trafficQuery.isError && !trafficQuery.data ? (
        <p className="empty" role="alert">
          {t("detail.trafficDataError")}
        </p>
      ) : !hasData ? (
        <p className="empty">{t("detail.noTrafficData")}</p>
      ) : (
        <Tile
          className="traffic-chart-main is-interactive"
          role="button"
          tabIndex={0}
          aria-label={t("detail.openTrafficChart")}
          onClick={(event) => {
            dialogLauncherRef.current = event.currentTarget;
            setDialogOpen(true);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              dialogLauncherRef.current = event.currentTarget;
              setDialogOpen(true);
            }
          }}
        >
          <div className="traffic-chart-main__head">
            <span className="traffic-chart-main__title">{headingText}</span>
            <span className="traffic-chart-main__meta numeric">
              ↑ {formatBytes(model.totalUp)} / ↓ {formatBytes(model.totalDown)}
            </span>
          </div>
          <div className="traffic-chart-visual">
            <ComboChart data={chartData} options={options} />
          </div>
        </Tile>
      )}

      {dialogOpen ? (
        <Modal
          open
          passiveModal
          size="lg"
          modalHeading={headingText}
          onRequestClose={() => setDialogOpen(false)}
          className="traffic-chart-dialog"
        >
          <div className="traffic-chart-dialog__controls">{renderToolbar()}</div>
          <div className="traffic-chart-dialog__chart">
            {loading ? (
              <LatencyPlaceholder variant="chart" />
            ) : !hasData ? (
              <div className="ping-chart-main__empty">
                {t("detail.noTrafficData")}
              </div>
            ) : (
              <div className="traffic-chart-visual">
                <ComboChart
                  data={chartData}
                  options={{ ...options, height: "460px" }}
                />
              </div>
            )}
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
