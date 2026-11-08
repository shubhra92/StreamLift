/**
 * Browser-playback output formats for downloads converted on a MEGA worker.
 *
 * The raw database value is `null` when the file should be uploaded untouched.
 * UI controls use the string `"original"` for that same choice.
 */

export const OUTPUT_FORMAT_OPTIONS = [
  {
    value: "original",
    label: "Original",
    detail: "Upload the file exactly as downloaded",
  },
  {
    value: "mp4-1080",
    label: "MP4 · 1080p",
    detail: "Best compatibility; downscales larger files only",
  },
  {
    value: "mp4-720",
    label: "MP4 · 720p",
    detail: "Smaller file and faster conversion",
  },
  {
    value: "mp4-native",
    label: "MP4 · Original resolution",
    detail: "Keeps 4K; slower and uses more MEGA storage",
  },
] as const;

export type OutputFormatOption = (typeof OUTPUT_FORMAT_OPTIONS)[number];
export type OutputFormatValue = OutputFormatOption["value"];
export type StoredOutputFormat = Exclude<OutputFormatValue, "original">;

const STORED_FORMATS: StoredOutputFormat[] = ["mp4-1080", "mp4-720", "mp4-native"];

/** Normalise a form/DB value into the value stored in `file_downloads`. */
export function normalizeOutputFormat(value?: string | null): StoredOutputFormat | null {
  if (!value || value === "original") return null;
  return STORED_FORMATS.includes(value as StoredOutputFormat)
    ? (value as StoredOutputFormat)
    : null;
}

/** Human-readable label for a stored output format. */
export function outputFormatLabel(value?: string | null): string {
  const normalized = normalizeOutputFormat(value);
  if (!normalized) return "Original";
  return (
    OUTPUT_FORMAT_OPTIONS.find((option) => option.value === normalized)?.label ?? normalized
  );
}

/** True when a stored value asks the worker to produce an MP4. */
export function isConversionOutput(value?: string | null): boolean {
  return normalizeOutputFormat(value) !== null;
}
