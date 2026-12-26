import { View } from "react-native";

import type { DailyTotals } from "@t3tools/shared/usageMerge";

import { cn } from "../../lib/cn";
import { buildChartDays, type UsageChartMetric } from "./usageChartData";
import { useProviderColors } from "./usageProviders";

export interface UsageDailyChartProps {
  readonly days: readonly string[];
  readonly daily: readonly DailyTotals[];
  readonly metric: UsageChartMetric;
  readonly height: number;
}

export function UsageDailyChart({ days, daily, metric, height }: UsageDailyChartProps) {
  const colors = useProviderColors();
  const chartDays = buildChartDays(days, daily, metric);
  const max = chartDays.reduce((peak, day) => Math.max(peak, day.total), 0);
  // A year of 1dp gaps is wider than a phone, which would leave the bars no width.
  const dense = chartDays.length > 90;

  return (
    <View style={{ height }} className={cn("flex-row items-end", !dense && "gap-px")}>
      {/* Use column-reverse: provider values are bottom-first and Hermes lacks toReversed. */}
      {chartDays.map((day) => (
        <View
          key={day.day}
          style={{ height: max === 0 ? 0 : (day.total / max) * height }}
          className={cn("flex-1 flex-col-reverse", !dense && "overflow-hidden rounded-t-sm")}
        >
          {day.values.map(
            (entry) =>
              entry.value > 0 && (
                <View
                  key={entry.provider}
                  style={{
                    height: max === 0 ? 0 : (entry.value / max) * height,
                    backgroundColor: colors[entry.provider],
                  }}
                />
              ),
          )}
        </View>
      ))}
    </View>
  );
}
