"use client";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { OUTPUT_FORMAT_OPTIONS } from "@/app/lib/outputFormat";

interface OutputFormatSelectProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
}

/**
 * Output format picker shown only for video downloads assigned to a MEGA
 * worker. "Original" keeps today's behaviour (no conversion).
 */
export function OutputFormatSelect({
  value,
  onChange,
  disabled = false,
  className,
}: OutputFormatSelectProps) {
  const selected = OUTPUT_FORMAT_OPTIONS.find((option) => option.value === value);
  const detail = selected?.detail;

  return (
    <div className="space-y-1.5">
      <label className="text-sm font-medium text-foreground">Playback format</label>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger className={className ?? "w-full bg-background text-foreground"}>
          <SelectValue placeholder="Select format" />
        </SelectTrigger>
        <SelectContent>
          {OUTPUT_FORMAT_OPTIONS.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {detail && <p className="text-xs text-muted-foreground">{detail}</p>}
      <p className="text-xs text-muted-foreground">
        Converted on the worker before uploading to MEGA. H.264/AAC MP4 plays in
        the browser and Cloud Watch.
      </p>
    </div>
  );
}
