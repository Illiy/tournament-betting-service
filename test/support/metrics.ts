/**
 * Значение серии из текстового формата Prometheus (exposition format).
 * Метки сравниваются точно; без меток — серия без меток.
 */
export function metricValue(
  exposition: string,
  name: string,
  labels: Record<string, string> = {},
): number | undefined {
  const wanted = Object.entries(labels);
  for (const line of exposition.split('\n')) {
    if (line.startsWith('#') || !line.startsWith(name)) {
      continue;
    }
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(.*)\})?\s+(\S+)/.exec(line);
    if (!match || match[1] !== name) {
      continue;
    }
    const seriesLabels = parseLabels(match[3] ?? '');
    const sameLabels =
      Object.keys(seriesLabels).length === wanted.length &&
      wanted.every(([key, value]) => seriesLabels[key] === value);
    if (sameLabels) {
      return Number(match[4]);
    }
  }
  return undefined;
}

function parseLabels(text: string): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const match of text.matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g)) {
    labels[match[1] as string] = (match[2] as string).replace(/\\(.)/g, '$1');
  }
  return labels;
}

/** Читает /metrics с отдельного порта метрик приложения. */
export async function scrapeMetrics(port: number): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/metrics`);
  if (!response.ok) {
    throw new Error(`GET /metrics returned ${response.status}`);
  }
  return response.text();
}
